// Media WebSocket and talk upgrades judged like routes (user-management spec §9.4, T3.9 and T3.10).
//   live      /media/api/ws?src=nvr_<pid>_<streamId>           live.view on the camera, live.hd for a main stream
//   playback  /media/api/ws?src=nvr_<pid>_pb_<ch>_<start>_<tag> playback.view, and the play session is this auth
//                                                              session's (or exports.manage)
//   talk      /api/nvrs/<pid>/talk/<ch>                        talk.use on the camera
// Before the upgrade: a signed-in principal (401), the rights (403), an X-Nvr-Org out of reach (404) and
// limit.concurrentStreams per org (429; a talk socket counts like a video one). After it, a lease: the
// decision's `until` and the session's end close the socket, and every 30 s the principal is judged again; a WebSocket close frame 4401 (signed out) or
// 4403 (access ended) tells the player why. The legacy principal (sign-in off) goes through as today.
// live.lowLatency off on the camera (step 6): the lease marks the socket, and the media proxy then reads
// what the player sends and closes with 4403 on a WebRTC message (media-proxy.js, ws-frames.js).
import { allows, ownerKeyOf, refOf } from './list-filter.js';
import { limitOf } from '../tenancy/limits.js';
import { MEDIA_PUBLIC_PATH } from '../media/go2rtc.js';
import { TALK_PATH_RE } from '../alerts/talk-proxy.js';
import { runInScope } from './request-scope.js';

const WS_PATH = `${MEDIA_PUBLIC_PATH}/api/ws`;
const LIVE_SRC = /^nvr_(?<pid>[a-f0-9]{8})_(?<stream>\d{3,5})$/;
const PLAYBACK_SRC = /^nvr_(?<pid>[a-f0-9]{8})_pb_(?<ch>\d{1,3})_\d{9,11}_[a-f0-9]{6}$/;
const SIGNED_IN = new Set(['user', 'guest', 'apiKey']);
/** How often an open socket's principal is judged again. */
export const RECHECK_MS = 30_000;
/**
 * setTimeout's longest wait (about 24.8 days): a longer one fires at once. Access that ends later than that
 * (a session can last 90 days) needs no timer: the recheck closes the socket within RECHECK_MS of the end.
 */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** How long a close frame may take to go out before the connection is dropped anyway. */
export const CLOSE_GRACE_MS = 2_000;
const MAX_REASON_BYTES = 120;

/** Sockets whose player may not use WebRTC (live.lowLatency does not hold): the media proxy guards them. */
const noWebrtc = new WeakSet();

/** Must the media proxy refuse WebRTC on this socket? @param {object} socket */
export const refusesWebrtc = (socket) => noWebrtc.has(socket);

/** A server-to-client WebSocket close frame (unmasked) with a code and a short reason. */
export function closeFrame(code, reason) {
  const text = Buffer.from(String(reason)).subarray(0, MAX_REASON_BYTES);
  return Buffer.concat([Buffer.from([0x88, 2 + text.length, (code >> 8) & 0xff, code & 0xff]), text]);
}

/**
 * What an upgrade asks for, or null when it is none of these (the proxies refuse it themselves).
 * @param {URL} url
 */
export function targetOf(url) {
  const talk = TALK_PATH_RE.exec(url.pathname);
  if (talk) return { kind: 'talk', recorderId: talk[1], cameraNo: Number(talk[2]) };
  if (url.pathname !== WS_PATH) return null;
  const src = url.searchParams.get('src') ?? '';
  const live = LIVE_SRC.exec(src)?.groups;
  if (live) {
    const stream = Number(live.stream);
    return { kind: 'live', src, recorderId: live.pid, cameraNo: Math.floor(stream / 100), main: stream % 100 === 1 };
  }
  const pb = PLAYBACK_SRC.exec(src)?.groups;
  return pb ? { kind: 'playback', src, recorderId: pb.pid, cameraNo: Number(pb.ch) } : null;
}

/** The permissions a target needs, the first one's decision giving the lease's `until`. */
const permsOf = (target) => {
  if (target.kind === 'talk') return ['talk.use'];
  if (target.kind === 'playback') return ['playback.view'];
  return target.main ? ['live.view', 'live.hd'] : ['live.view'];
};

/**
 * Closes a socket whose access ended, once. The app's http.Server allows half-open connections, so end()
 * alone would leave the client's side open (a talk client could go on sending audio): the close frame is
 * sent, then the connection is dropped as soon as it has gone out, or after CLOSE_GRACE_MS if it cannot.
 * @param {import('node:net').Socket} socket @returns {(code: number, reason: string) => void}
 */
function closerOf(socket) {
  let closing = false;
  return (code, reason) => {
    if (closing || socket.destroyed) return;
    closing = true;
    if (socket.writableEnded) { socket.destroy(); return; }
    const drop = setTimeout(() => socket.destroy(), CLOSE_GRACE_MS);
    drop.unref?.();
    socket.end(closeFrame(code, reason), () => { clearTimeout(drop); socket.destroy(); });
  };
}

/**
 * @param {{ contexts: { forRequest: (req: object) => Promise<object> },
 *   owners: ReturnType<typeof import('./list-filter.js').createSessionOwners>,
 *   audit?: { write: (entry: object) => Promise<void> }|null, logger?: { error: (m: string) => void }, now?: () => number }} deps
 */
export function createMediaAccess({ contexts, owners, audit = null, logger = null, now = Date.now }) {
  const open = new Map(); // org id -> open media sockets
  /** The request's context now, or null when it cannot be had (forRequest may answer at once or later). */
  const fresh = (req) => Promise.resolve().then(() => contexts.forRequest(req)).catch(() => null);

  /** null when the context may use the target, else 4401 / 4403 with the status line to refuse an upgrade. */
  function refusal(context, target) {
    if (!SIGNED_IN.has(context.principal?.kind)) return { code: 4401, status: '401 Unauthorized', reason: 'signed out' };
    if (context.orgRefused) return { code: 4403, status: '404 Not Found', reason: 'access ended' };
    const ok = permsOf(target).every((perm) => allows(context, perm, target.recorderId, target.cameraNo))
      && (target.kind !== 'playback' || owners.has(target.src, ownerKeyOf(context))
        || allows(context, 'exports.manage', target.recorderId, target.cameraNo));
    return ok ? null : { code: 4403, status: '403 Forbidden', reason: 'access ended' };
  }

  /** When access ends on its own: the decision's until, the session's absolute end; null when open-ended. */
  function endsAt(context, target) {
    const decision = context.can(permsOf(target)[0], refOf(context, target.recorderId, target.cameraNo));
    const ends = [decision?.obligations?.until, context.session?.absoluteExpiresAt].filter(Number.isFinite);
    return ends.length ? Math.min(...ends) : null;
  }

  const orgOf = (context) => context.snap?.org.id ?? null;
  const overLimit = (context) => {
    const limit = limitOf(context.snap?.entitlements, 'limit.concurrentStreams');
    return limit !== null && (open.get(orgOf(context)) ?? 0) >= limit;
  };

  function auditTalk(context, target, action, details = {}) {
    if (!audit) return;
    const org = orgOf(context);
    // In the socket's own scope (its active org): audit.js writes an org row only for an org of the caller's scope.
    const scope = Object.freeze({ orgIds: org ? [org] : [], writeOrgId: null, userId: context.principal?.userId ?? null,
      requestId: context.requestId ?? null });
    Promise.resolve().then(() => runInScope({ scope, entitlements: null }, () => audit.write({ principal: context.principal, orgId: org,
      action, outcome: 'success', resourceType: 'camera', resourceId: `${target.recorderId}#${target.cameraNo}`, ip: context.ip ?? null,
      requestId: context.requestId, details })))
      .catch((err) => logger?.error(`audit write failed for ${action}: ${err?.code ?? err?.message}`));
  }

  /**
   * Reserves the caller's place in limit.concurrentStreams now (so upgrades judged together cannot overshoot
   * it) and gives hold(socket). hold returns onLinked: the proxy calls it once the upstream took the upgrade
   * (101). Only then does the socket count as a stream (talk.start, the rechecks); a socket that closes before
   * that frees its place and is not audited as started.
   */
  function reserveFor(req, context, target) {
    const org = orgOf(context);
    open.set(org, (open.get(org) ?? 0) + 1);
    let freed = false;
    const free = () => {
      if (freed) return;
      freed = true;
      open.set(org, Math.max(0, (open.get(org) ?? 1) - 1));
    };
    return (socket) => {
      // Before the proxy runs: it reads this when it links (offerGuard), even before 101.
      if (target.kind !== 'talk' && !allows(context, 'live.lowLatency', target.recorderId, target.cameraNo)) noWebrtc.add(socket);
      let linked = false;
      socket.once('close', () => { if (!linked) free(); });
      return () => {
        if (linked || freed || socket.destroyed) return;
        linked = true;
        watch(req, context, target, socket, free);
      };
    };
  }

  /** Holds a linked socket to the access it was opened with; `free` gives its place back when it closes. */
  function watch(req, context, target, socket, free) {
    const startedAt = now();
    if (target.kind === 'talk') auditTalk(context, target, 'talk.start');
    const close = closerOf(socket);
    const recheck = setInterval(async () => {
      const current = await fresh(req);
      const no = current ? refusal(current, target) : { code: 4401, reason: 'signed out' };
      if (no) close(no.code, no.reason);
    }, RECHECK_MS);
    const ends = endsAt(context, target);
    const wait = ends === null ? Infinity : Math.max(0, ends - now());
    const timer = wait > MAX_TIMER_MS ? null : setTimeout(() => close(4403, 'access ended'), wait);
    socket.once('close', () => {
      clearInterval(recheck);
      if (timer) clearTimeout(timer);
      free();
      if (target.kind === 'talk') auditTalk(context, target, 'talk.end', { seconds: Math.round((now() - startedAt) / 1000) });
    });
  }

  const NOTHING = () => {};
  const PASS = Object.freeze({ ok: true, hold: () => NOTHING, lease: NOTHING });

  return Object.freeze({
    /**
     * @returns {Promise<{ ok: true, hold: (socket: import('node:stream').Duplex) => () => void,
     *   lease: (socket: import('node:stream').Duplex) => void, org?: string|null } | { ok: false, status: string }>}
     *   hold(socket) gives onLinked, for the proxy to call once the upstream took the upgrade; lease(socket) is
     *   hold(socket)() at once. org: the caller's org (talk's per-org cap); none with sign-in off
     */
    async judge(req, url) {
      const target = targetOf(url);
      if (!target) return PASS;
      let context;
      try {
        context = await contexts.forRequest(req);
      } catch (err) {
        if (err?.code === 'RATE_LIMITED') return { ok: false, status: '429 Too Many Requests' };
        throw err;
      }
      if (context.principal?.kind === 'legacy') return PASS;
      const no = refusal(context, target);
      if (no) return { ok: false, status: no.status };
      if (overLimit(context)) return { ok: false, status: '429 Too Many Requests' };
      const hold = reserveFor(req, context, target);
      return { ok: true, hold, lease: (socket) => hold(socket)(), org: orgOf(context) };
    },

    /** The player page and its scripts need someone signed in (spec §9.4 step 7). */
    async mayLoadPlayer(req) {
      const context = await fresh(req);
      return Boolean(context) && (context.principal?.kind === 'legacy' || SIGNED_IN.has(context.principal?.kind));
    },
  });
}
