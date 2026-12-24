import { IsapiError } from '../isapi/client.js';
import { toPublic } from '../store.js';
import { validateNvrInput } from '../validation.js';
import {
  allowLoopbackRecorders, blockPrivateRecorders, connectionTarget, forbiddenRecorderHost, PASSWORD_AGAIN_TEXT,
  privateTargetProblem,
} from '../recorder-address.js';
import { streamName } from '../nvr-service.js';
import { healthFromError } from '../health.js';
import { logStore } from '../logger.js';
import { validateCameraPatch } from './validate-camera.js';
import { validateViews } from '../views.js';
import { saveList, setListEtag } from './list-precondition.js';
import { createReachabilityLog } from '../reachability.js';
import { createCameraTally } from '../camera-tally.js';
import { fail, ok, readJson } from './http-utils.js';
import { createPtzControl } from '../ptz-control.js';
import { recordingRoutes } from './recording-routes.js';
import { keptVideoRoutes } from './kept-video-routes.js';
import { eventRoutes } from './event-routes.js';
import { healthRoutes } from './health-routes.js';
import { rpcRoute } from './rpc-route.js';
import { createPlaybackStreams, PLAYBACK_NAME_RE } from '../recordings/playback-streams.js';
import { isLocalDirectRequest } from './phone-links.js';
import { createRecorderLifecycle, identityChanged } from '../recorder-lifecycle.js';
import { SIGNED_IN } from './access-constants.js';
import { ORG, PLATFORM, cameraFromStream, cameraParam, recorderParam } from './resolvers.js';
import { allows, cameraUuid, recorderView, seesCamera, seesRecorder } from './list-filter.js';
import { mergeViews, viewsFor } from './layout-visibility.js';
import { createRateBuckets, rateKeyOf, refusedOverRate } from './rate-buckets.js';

/** PTZ commands: 20 a second per user (spec §9.3). */
export const PTZ_RATE = Object.freeze({ perSecond: 20, burst: 20 });
/**
 * The camera list asks the recorder and registers every stream with the video server each time: 10 at once
 * per person and recorder (a fleet page asks for each recorder once), then one every 3 s.
 */
export const CAMERA_LIST_RATE = Object.freeze({ perSecond: 1 / 3, burst: 10 });

const LOG_LIMIT_MAX = 500;

/** Either makes a recorder worth showing to someone given a single camera of it. */
const WATCH_PERMS = Object.freeze(['live.view', 'playback.view']);

/** A guest link shows its cameras on its own page: the app's recorder list and health are not for it. */
const isGuest = (context) => context.principal?.kind === 'guest';
const refuseGuest = (res) => fail(res, 403, "You don't have permission to do this.", { code: 'PERMISSION_DENIED' });

/** A main stream (stream type 01) also needs live.hd (spec §9.3). */
const mainStreamPerm = ({ params }) => (Number(params.streamId) % 100 === 1 ? ['live.hd'] : []);

const STATUS_BY_CODE = Object.freeze({
  UNREACHABLE: 504, TIMEOUT: 504, AUTH_FAILED: 502, FORBIDDEN: 502, NOT_FOUND: 502, HTTP_ERROR: 502, BAD_RESPONSE: 502,
  CANCELLED: 499, BAD_REQUEST: 400, NOT_APPLIED: 409, BUSY: 503,
  NOT_SUPPORTED: 409, // built, but switched off for this recorder (drivers/observed-commands.js)
});

/** Sends an ISAPI failure as a JSON error; rethrows anything else. */
function sendIsapiError(res, err) {
  if (!(err instanceof IsapiError)) throw err;
  if (res.destroyed || res.writableEnded) return; // browser already gone (e.g. CANCELLED)
  fail(res, STATUS_BY_CODE[err.code] ?? 502, err.message, { code: err.code });
}

/** An AbortSignal that fires when the browser closes the connection before we answer. */
function abortOnDisconnect(res) {
  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) controller.abort();
  });
  return controller.signal;
}

/** Validates a recorder-settings patch (device name, time/NTP). @returns {{ value?: object, error?: string }} */
function validateSettings(body) {
  const patch = {};
  if (body?.deviceName !== undefined) {
    const name = String(body.deviceName).trim();
    if (!name || name.length > 63 || /[\x00-\x1f"\\<>]/.test(name)) return { error: 'Device name: up to 63 characters, no quotes, backslashes or angle brackets.' };
    patch.deviceName = name;
  }
  if (body?.ntp && typeof body.ntp === 'object') {
    const ntp = {};
    const n = body.ntp;
    if (n.enable !== undefined) ntp.enable = Boolean(n.enable);
    if (n.address !== undefined) {
      const addr = String(n.address).trim();
      if (addr.length > 128 || /[\x00-\x1f"\\<>\s]/.test(addr)) return { error: 'NTP server must be a host name or IP, with no spaces.' };
      ntp.address = addr;
    }
    if (n.port !== undefined) { const p = Number(n.port); if (!Number.isInteger(p) || p < 1 || p > 65535) return { error: 'NTP port must be 1–65535.' }; ntp.port = p; }
    if (n.updatePeriod !== undefined) { const u = Number(n.updatePeriod); if (!Number.isInteger(u) || u < 1 || u > 65535) return { error: 'Update period must be 1–65535 minutes.' }; ntp.updatePeriod = u; }
    patch.ntp = ntp;
  }
  if (!Object.keys(patch).length) return { error: 'Nothing to change.' };
  return { value: patch };
}

/**
 * Reads and validates a recorder body. For an edit (`existing` given) an empty or missing
 * password or ISUP key keeps the stored one, because the page can never read them back; a
 * missing deviceKind keeps the stored one too. A stored password is only kept while the
 * recorder's address (or Registration ID) stays the same, so an edit can't send it elsewhere.
 * Addresses that point back into this server (loopback, link-local, metadata) are refused; with
 * blockPrivate (NVR_APP_BLOCK_PRIVATE_TARGETS, not for the platform org) private networks too, after DNS.
 * @param {{ allowLoopback?: boolean, blockPrivate?: boolean, lookup?: Function }} [opts]
 */
async function readValidNvr(req, res, existing = null, { allowLoopback = false, blockPrivate = false, lookup } = {}) {
  const body = await readJson(req);
  const isEmpty = (v) => v === undefined || v === null || v === '';
  const keepPassword = existing && isEmpty(body?.password);
  // A key belongs to one Recorder ID: a changed ID needs its own key (or the shared one).
  const sameId = String(body?.registrationId ?? '').trim() === existing?.registrationId;
  const keepKey = existing?.isupKey && isEmpty(body?.isupKey) && sameId;
  const keepKind = existing?.deviceKind && body?.deviceKind === undefined;
  const result = validateNvrInput({
    ...body,
    ...(keepPassword ? { password: existing.password } : {}),
    ...(keepKey ? { isupKey: existing.isupKey } : {}),
    ...(keepKind ? { deviceKind: existing.deviceKind } : {}),
  });
  const details = result.ok ? [] : [...result.errors];
  const literalProblem = result.ok ? forbiddenRecorderHost(result.value.host, { allowLoopback }) : '';
  const hostProblem = literalProblem || (result.ok && blockPrivate
    ? await privateTargetProblem(result.value.host, { allowLoopback, ...(lookup ? { lookup } : {}) }) : '');
  if (hostProblem) details.push(`host: ${hostProblem}`);
  if (result.ok && keepPassword && existing.password && connectionTarget(existing) !== connectionTarget(result.value)) {
    details.push(`password: ${PASSWORD_AGAIN_TEXT}`);
  }
  if (details.length > 0) {
    fail(res, 400, 'Please check the highlighted recorder details.', { code: 'VALIDATION', details });
    return null;
  }
  return result.value;
}

/**
 * A recorder at another site is found by its Recorder ID alone, so two saved recorders must
 * not share one. Answers the validation error and returns true when the ID is taken.
 */
/**
 * Answers a recorder save the repository refused (the Postgres one checks these in the database):
 * the plan's recorder limit (409 LIMIT_REACHED) or a device ID another recorder claimed. False for
 * any other error, which the caller throws on.
 */
function recorderRefused(res, err) {
  if (err?.code === 'LIMIT_REACHED') {
    fail(res, 409, "This recorder couldn't be added: your plan's recorder limit has been reached. Remove one first, or ask about a bigger plan.", { code: 'LIMIT_REACHED', details: { ...err.details } });
    return true;
  }
  if (err?.code === 'DEVICE_TAKEN') {
    fail(res, 400, 'Please check the highlighted recorder details.', { code: 'VALIDATION', details: ['registrationId: already used by another recorder'] });
    return true;
  }
  return false;
}

function registrationIdTaken(res, input, recorders, selfId = null) {
  if (!input.registrationId || input.host) return false;
  const other = recorders.find((n) => n.id !== selfId && !n.host && n.registrationId === input.registrationId);
  if (!other) return false;
  fail(res, 400, 'Please check the highlighted recorder details.', {
    code: 'VALIDATION', details: ['registrationId: already used by another recorder'],
  });
  return true;
}

/**
 * Registers one stream with the media server: the camera's own video first, then an H.264
 * copy that go2rtc only starts for a browser that cannot play the original (e.g. H.265).
 * @returns {Promise<{ name: string, path: string|null, live: boolean }>}
 */
export async function registerNvrStream(service, media, nvr, streamId) {
  const name = streamName(nvr.id, streamId);
  const address = await service.streamAddress(nvr, streamId);
  if (!address) return { name, path: null, live: false, sound: false };
  // Sound from an RTSP camera is G.711 most of the time, which browsers do not play here: a third
  // source adds it as AAC (go2rtc takes each track from the first source that has it).
  const sound = address.audio && !address.audioInSource ? [`ffmpeg:${name}#audio=aac`] : [];
  const live = await media.registerStream(name, [address.url, `ffmpeg:${name}#video=h264`, ...sound]);
  return { name, path: address.path, live, sound: Boolean(address.audio) };
}

/**
 * Registers one stream; returns it with its player name, RTSP path (no password) and
 * `live`: whether the wall can play it (otherwise it shows pictures).
 */
async function prepareStream(service, media, nvr, stream) {
  const { name, path, live, sound } = await registerNvrStream(service, media, nvr, stream.id);
  // The browser is told about sound only where the live video really carries it.
  const audio = sound && live ? stream.audio : '';
  return path === null
    ? { ...stream, audio, stream: null, rtspPath: null, live: false }
    : { ...stream, audio, stream: name, rtspPath: path, live };
}

const STREAM_NAME_PARTS_RE = /^nvr_(?<id>[a-f0-9]{8})_(?<streamId>\d{3,5})$/;

/**
 * For the media proxy: makes sure go2rtc knows a stream before a player connects (go2rtc
 * forgets every stream when it restarts, e.g. after an update, while pages stay open).
 * @returns {(name: string) => Promise<boolean>}
 */
export function createStreamEnsurer({ store, service, media, playback = null }) {
  return async (name) => {
    // A recording's play session is only ever registered again if it is still open.
    const session = PLAYBACK_NAME_RE.exec(name)?.groups;
    if (session) return Boolean(playback && (await store.get(session.nvrId)) && (await playback.ensure(name)));
    const parts = STREAM_NAME_PARTS_RE.exec(name)?.groups;
    const nvr = parts ? await store.get(parts.id) : null;
    if (!nvr || service.isStarting?.(nvr)) return false;
    if (await media.hasStream(name)) return true;
    return (await registerNvrStream(service, media, nvr, parts.streamId)).live;
  };
}

/**
 * Auto Connect listener state for /api/status.
 * @param {number|null|undefined} port  0 / missing = off
 * @returns {{ enabled: boolean, port: number|null }}
 */
export function autoConnectStatus(port) {
  const on = Number.isInteger(port) && port > 0;
  return Object.freeze({ enabled: on, port: on ? port : null });
}

const MAX_PTZ_CAMERAS = 256;

/** A move from the browser: pan, tilt and zoom, each -1, 0 or 1 (or in between). */
export function validatePtzVector(body) {
  const keys = ['pan', 'tilt', 'zoom'];
  if (!body || typeof body !== 'object') return { error: 'Send pan, tilt and zoom.' };
  const value = {};
  for (const key of keys) {
    const n = body[key] === undefined ? 0 : body[key];
    if (typeof n !== 'number' || !Number.isFinite(n) || n < -1 || n > 1) return { error: `${key} must be a number from -1 to 1.` };
    value[key] = n;
  }
  return { value: Object.freeze(value) };
}

/**
 * Camera move/zoom: what each camera can do, and moves (which stop by themselves unless repeated).
 * @returns {import('./http-utils.js').Route[]}
 */
function ptzRoutes(findNvr, ptz) {
  const moves = createRateBuckets(PTZ_RATE);
  return [
    {
      method: 'GET', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/ptz$/,
      access: { perm: 'ptz.control', resource: recorderParam('id'), filter: true },
      handler: async ({ res, params, url, context }) => {
        const nvr = await findNvr(res, params.id);
        if (!nvr) return;
        // Only the cameras this principal may move (spec §9.3: cameras= is filtered).
        const cameraNos = [...new Set(String(url.searchParams.get('cameras') ?? '').split(',').map(Number))]
          .filter((n) => Number.isInteger(n) && n >= 1 && n <= MAX_PTZ_CAMERAS && allows(context, 'ptz.control', nvr.id, n));
        try { return ok(res, { cameras: await ptz.capabilities(nvr, cameraNos) }); }
        catch (err) { return sendIsapiError(res, err); }
      },
    },
    {
      method: 'POST', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/cameras\/(?<no>\d{1,3})\/ptz$/,
      access: { perm: 'ptz.control', resource: cameraParam('id', 'no') },
      handler: async ({ req, res, params, context }) => {
        if (refusedOverRate(res, moves, rateKeyOf(context))) return;
        const nvr = await findNvr(res, params.id);
        if (!nvr) return;
        const cameraNo = Number(params.no);
        if (cameraNo < 1 || cameraNo > MAX_PTZ_CAMERAS) return fail(res, 404, 'That camera does not exist.', { code: 'NOT_FOUND' });
        const result = validatePtzVector(await readJson(req));
        if (result.error) return fail(res, 400, result.error, { code: 'VALIDATION' });
        try {
          if (!(await ptz.move(nvr, cameraNo, result.value))) {
            return fail(res, 409, 'This camera cannot move or zoom by itself. You can still zoom into the picture.', { code: 'NOT_SUPPORTED' });
          }
          return ok(res, { moving: true });
        } catch (err) {
          return sendIsapiError(res, err);
        }
      },
    },
  ];
}

/**
 * Saved-views routes: GET reads the list and its version, PUT replaces it as a whole, based on the
 * version in If-Match (list-precondition.js).
 * @param {Awaited<ReturnType<typeof import('../views.js').createViewStore>>} views
 * @returns {import('./http-utils.js').Route[]}
 */
function viewRoutes(views) {
  return [
    {
      method: 'GET', pattern: /^\/api\/views$/,
      access: { perm: 'views.read', resource: ORG, filter: true },
      // Tiles of cameras without live.view come back empty (spec §9.3, layout-visibility.js).
      handler: async ({ res, context }) => {
        const version = await views.version();
        const items = viewsFor(context, await views.list());
        setListEtag(res, version);
        return ok(res, { views: items, version });
      },
    },
    {
      method: 'PUT', pattern: /^\/api\/views$/,
      access: { perm: 'views.manage', resource: ORG },
      handler: async ({ req, res, context }) => {
        const result = validateViews(await readJson(req));
        if (!result.ok) {
          return fail(res, 400, "These views couldn't be saved. Please check them and try again.", { code: 'VALIDATION', details: { issues: result.issues } });
        }
        const merged = mergeViews(context, await views.list(), result.value);
        if (merged.error) return fail(res, 403, merged.error, { code: 'PERMISSION_DENIED' });
        return saveList({ req, res, context, repo: views, items: merged.value, key: 'views', noun: 'views' });
      },
    },
  ];
}

/**
 * @param {{ store: Awaited<ReturnType<typeof import('../store.js').createStore>>,
 *   service: ReturnType<typeof import('../nvr-service.js').createNvrService>,
 *   media: ReturnType<typeof import('../media/go2rtc.js').createMediaServer>,
 *   views?: Awaited<ReturnType<typeof import('../views.js').createViewStore>>,
 *   autoConnectPort?: number, isupPort?: number,
 *   reachability?: ReturnType<typeof createReachabilityLog>,
 *   cameraTally?: ReturnType<typeof createCameraTally>, ptz?: ReturnType<typeof createPtzControl>,
 *   playback?: ReturnType<typeof createPlaybackStreams>, rpcConsole?: boolean, lab?: boolean }} deps
 *   without `views` the /api/views routes are not offered; `rpcConsole` turns on the command console;
 *   `lab` (NVR_APP_LAB) tells the page the AI lab may show (internal only, off by default)
 * @returns {import('./http-utils.js').Route[]}
 */
export function buildRoutes({
  store, service, media, views, autoConnectPort = 0, isupPort = 0,
  reachability = createReachabilityLog(), cameraTally = createCameraTally(), ptz = createPtzControl({ service }),
  playback = createPlaybackStreams({ media }), rpcConsole = false, lab = false, phoneLinks = () => [], localRecorders = true,
  lifecycle = createRecorderLifecycle(), allowLocalRecorders = allowLoopbackRecorders(), playbackOwners = undefined,
  blockPrivateTargets = blockPrivateRecorders(), lookupHost = undefined, kept = null, streamSeats = undefined, logger = null,
}) {
  /** The recorder address rules for this request: private networks are refused for all but the platform org. */
  const recorderOpts = (context) => ({
    allowLoopback: allowLocalRecorders, lookup: lookupHost,
    blockPrivate: blockPrivateTargets && context?.snap?.org?.kind !== 'platform',
  });
  // Recorders at another site are logged by the Auto Connect listener (connect/disconnect) instead.
  const noteReachable = (nvr, answering) => { if (!nvr.registrationId) reachability.record(nvr, answering); };

  const findNvr = async (res, id) => {
    const nvr = await store.get(id);
    if (!nvr) fail(res, 404, 'Recorder not found.', { code: 'NOT_FOUND' });
    return nvr;
  };
  const cameraLists = createRateBuckets(CAMERA_LIST_RATE);

  return [
    {
      method: 'GET', pattern: /^\/api\/status$/,
      access: SIGNED_IN,
      handler: async ({ res, req }) => ok(res, {
        media: media.status(), autoConnect: autoConnectStatus(autoConnectPort), isup: autoConnectStatus(isupPort),
        rpcConsole: Object.freeze({ enabled: rpcConsole === true }),
        // The AI lab is internal: the page shows none of it unless this says so (public/js/features.js).
        lab: Object.freeze({ enabled: lab === true }),
        // Off on a server on the internet: the page then points to the desktop app (public/js/app-info.js).
        localRecorders: Object.freeze({ enabled: localRecorders !== false }),
        // This computer's network addresses, for "Show QR" on a localhost page only (see phone-links.js).
        phoneLinks: isLocalDirectRequest(req?.headers) ? phoneLinks() : [],
      }),
    },
    ...(views ? viewRoutes(views) : []),
    {
      // Recent server logs, newest first, filterable by level and text.
      method: 'GET', pattern: /^\/api\/logs$/,
      access: { perm: 'platform.diagnostics', resource: PLATFORM },
      handler: async ({ res, url }) => {
        const level = url.searchParams.get('level') ?? undefined;
        const q = url.searchParams.get('q') ?? undefined;
        const limit = Math.min(LOG_LIMIT_MAX, Math.max(1, Number(url.searchParams.get('limit')) || 200));
        ok(res, { entries: logStore.recent({ level, q, limit }) });
      },
    },
    {
      // Diagnostics: log insights plus live counts (recorders and private-protocol sessions).
      method: 'GET', pattern: /^\/api\/diagnostics$/,
      access: { perm: 'platform.diagnostics', resource: PLATFORM },
      handler: async ({ res }) => ok(res, {
        ...logStore.stats(),
        recorders: (await store.list()).length,
        // Only from camera lists already fetched for the page; left out until there is one.
        ...(cameraTally.summary() ? { cameras: cameraTally.summary() } : {}),
        sessions: service.sessions?.status?.() ?? null,
        media: media.status(),
        checkedAt: Date.now(),
      }),
    },
    {
      method: 'GET', pattern: /^\/api\/nvrs$/,
      // live.view and playback.view too: one camera given shows its recorder (seesRecorder), else every page is empty.
      access: { perm: 'recorders.read', anyOf: WATCH_PERMS, resource: ORG, filter: true },
      // uuid and siteId: what the org pages share and group by (from the policy tree; JSON mode: the public id, null).
      // Connection details only with recorders.manage; a camera-only viewer gets the name and kind (list-filter.js).
      handler: async ({ res, context }) => (isGuest(context) ? refuseGuest(res)
        : ok(res, (await store.list()).filter((n) => seesRecorder(context, n.id)).map((n) => recorderView(context, n)))),
    },
    {
      method: 'POST', pattern: /^\/api\/nvrs\/test$/,
      access: { perm: 'recorders.manage', resource: ORG }, // the site's, once the handler places the recorder on one (M3)
      handler: async ({ req, res, context }) => {
        const input = await readValidNvr(req, res, null, recorderOpts(context));
        if (!input) return;
        try {
          ok(res, await service.testConnection(input));
        } catch (err) {
          sendIsapiError(res, err);
        }
      },
    },
    {
      method: 'POST', pattern: /^\/api\/nvrs$/,
      access: { perm: 'recorders.manage', resource: ORG }, // the site's, once the handler places the recorder on one (M3)
      handler: async ({ req, res, context }) => {
        const input = await readValidNvr(req, res, null, recorderOpts(context));
        if (!input || registrationIdTaken(res, input, await store.list())) return;
        // The plan's recorder limit is checked against the request's entitlements (legacy: unlimited).
        const added = await store.add(input, { entitlements: context?.snap?.entitlements }).catch((err) => {
          if (recorderRefused(res, err)) return null;
          throw err;
        });
        if (added) ok(res, toPublic(added), 201);
      },
    },
    {
      // Edit a saved recorder; drops its cached connection so the next request uses the new settings.
      method: 'PUT', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})$/,
      access: { perm: 'recorders.manage', resource: recorderParam('id') },
      handler: async ({ req, res, params, context }) => {
        const existing = await findNvr(res, params.id);
        if (!existing) return;
        const input = await readValidNvr(req, res, existing, recorderOpts(context));
        if (!input || registrationIdTaken(res, input, await store.list(), params.id)) return;
        const moved = identityChanged(existing, input);
        const blocked = moved ? await lifecycle.blockReason(params.id) : '';
        if (blocked) return fail(res, 409, blocked, { code: 'ALERTS_CHANGED' });
        const updated = await store.update(params.id, input).catch((err) => {
          if (recorderRefused(res, err)) return false;
          throw err;
        });
        if (updated === false) return undefined;
        if (!updated) return fail(res, 404, 'Recorder not found.', { code: 'NOT_FOUND' });
        if (moved) await lifecycle.moved(params.id); // its backups may belong to another device now
        service.forget(params.id);
        reachability.forget(params.id);
        cameraTally.forget(params.id);
        ptz.forget(params.id);
        await playback.closeRecorder(params.id);
        await kept?.forgetRecorder(params.id);
        return ok(res, toPublic(updated));
      },
    },
    {
      method: 'DELETE', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})$/,
      access: { perm: 'recorders.manage', resource: recorderParam('id') },
      handler: async ({ res, params, url }) => {
        const isAsked = (await store.get(params.id)) && url?.searchParams.get('force') !== '1';
        const blocked = isAsked ? await lifecycle.blockReason(params.id) : '';
        if (blocked) return fail(res, 409, blocked, { code: 'ALERTS_CHANGED' });
        const connected = isAsked ? await lifecycle.removalReason(params.id) : '';
        if (connected) return fail(res, 409, connected, { code: 'STILL_CONNECTED' });
        if (!(await store.remove(params.id))) return fail(res, 404, 'Recorder not found.', { code: 'NOT_FOUND' });
        await lifecycle.forget(params.id);
        service.forget(params.id);
        reachability.forget(params.id);
        cameraTally.forget(params.id);
        ptz.forget(params.id);
        await playback.closeRecorder(params.id);
        await kept?.forgetRecorder(params.id);
        return ok(res, { id: params.id });
      },
    },
    {
      method: 'GET', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/cameras$/,
      // live.view too: a guest link holds no recorders.read, only the cameras it shares (the list is filtered).
      access: { perm: 'recorders.read', anyOf: WATCH_PERMS, resource: recorderParam('id'), filter: true },
      handler: async ({ res, params, context }) => {
        if (refusedOverRate(res, cameraLists, `${rateKeyOf(context)}|${params.id}`)) return;
        const nvr = await findNvr(res, params.id);
        if (!nvr) return;
        try {
          const cameras = await service.listCameras(nvr);
          service.noteAudio?.(nvr, cameras);
          const prepared = await Promise.all(cameras.map(async (c) => ({
            ...c,
            main: await prepareStream(service, media, nvr, c.main),
            sub: await prepareStream(service, media, nvr, c.sub),
          })));
          cameraTally.record(nvr.id, prepared);
          // Cameras without any camera right are left out (spec §9.3).
          // Each with its uuid, what a share names (null in JSON mode), and whether this person may watch it live
          // and play its recordings: someone may hold only one of the two on a camera.
          const visible = prepared.filter((c) => seesCamera(context, nvr.id, c.cameraNo))
            .map((c) => ({ ...c, uuid: cameraUuid(context, nvr.id, c.cameraNo),
              mayWatch: allows(context, 'live.view', nvr.id, c.cameraNo), mayPlay: allows(context, 'playback.view', nvr.id, c.cameraNo) }));
          ok(res, { cameras: visible, media: media.status() });
        } catch (err) {
          sendIsapiError(res, err);
        }
      },
    },
    {
      method: 'GET', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/overview$/,
      access: { perm: 'health.view', resource: recorderParam('id') },
      handler: async ({ res, params }) => {
        const nvr = await findNvr(res, params.id);
        if (!nvr) return;
        try {
          const overview = await service.getOverview(nvr);
          ok(res, { ...overview, checkedAt: Date.now() });
        } catch (err) {
          sendIsapiError(res, err);
        }
      },
    },
    {
      method: 'GET', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/settings$/,
      access: { perm: 'settings.read', resource: recorderParam('id') },
      handler: async ({ res, params }) => {
        const nvr = await findNvr(res, params.id);
        if (!nvr) return;
        try { return ok(res, await service.getSettings(nvr)); }
        catch (err) { return sendIsapiError(res, err); }
      },
    },
    {
      method: 'PUT', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/settings$/,
      access: { perm: 'settings.write', resource: recorderParam('id') },
      handler: async ({ req, res, params }) => {
        const nvr = await findNvr(res, params.id);
        if (!nvr) return;
        const result = validateSettings(await readJson(req));
        if (result.error) return fail(res, 400, result.error, { code: 'VALIDATION' });
        try { return ok(res, await service.setSettings(nvr, result.value)); }
        catch (err) { return sendIsapiError(res, err); }
      },
    },
    {
      method: 'GET', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/camera-config$/,
      access: { perm: 'settings.read', resource: recorderParam('id') },
      handler: async ({ res, params }) => {
        const nvr = await findNvr(res, params.id);
        if (!nvr) return;
        try { return ok(res, await service.getCameraConfigs(nvr)); }
        catch (err) { return sendIsapiError(res, err); }
      },
    },
    {
      // The recorder searches its own LAN for IP cameras (takes several seconds).
      method: 'POST', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/camera-search$/,
      access: { perm: 'settings.write', resource: recorderParam('id') },
      handler: async ({ res, params }) => {
        const nvr = await findNvr(res, params.id);
        if (!nvr) return;
        try { return ok(res, await service.searchCameras(nvr)); }
        catch (err) { return sendIsapiError(res, err); }
      },
    },
    {
      method: 'PUT', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/camera-config\/(?<channel>\d{1,3})$/,
      access: { perm: 'settings.write', resource: cameraParam('id', 'channel') },
      handler: async ({ req, res, params }) => {
        const nvr = await findNvr(res, params.id);
        if (!nvr) return;
        const result = validateCameraPatch(await readJson(req));
        if (result.error) return fail(res, 400, result.error, { code: 'VALIDATION' });
        try { return ok(res, await service.setCameraConfig(nvr, Number(params.channel), result.value)); }
        catch (err) { return sendIsapiError(res, err); }
      },
    },
    ...ptzRoutes(findNvr, ptz),
    ...recordingRoutes({ findNvr, service, media, playback, sendIsapiError, owners: playbackOwners, kept }),
    ...keptVideoRoutes({ findNvr, service, kept, seats: streamSeats, logger, sendIsapiError }),
    ...eventRoutes({ findNvr, service, sendIsapiError }),
    ...healthRoutes({ findNvr, service, sendIsapiError }),
    {
      // Drop the recorder's session so it reconnects / re-registers.
      method: 'POST', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/reconnect$/,
      access: { perm: 'recorders.reconnect', resource: recorderParam('id') },
      handler: async ({ res, params }) => {
        const nvr = await findNvr(res, params.id);
        if (!nvr) return;
        try { return ok(res, service.reconnect(nvr)); }
        catch (err) { return sendIsapiError(res, err); }
      },
    },
    // Debug console (off unless NVR_APP_RPC_CONSOLE=1; reads only on CP Plus).
    rpcRoute({ findNvr, service, sendIsapiError, enabled: rpcConsole }),
    {
      method: 'PUT', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/cameras\/(?<cameraNo>\d{1,3})\/name$/,
      access: { perm: 'settings.write', resource: cameraParam('id', 'cameraNo') },
      handler: async ({ req, res, params }) => {
        const nvr = await findNvr(res, params.id);
        if (!nvr) return;
        const body = await readJson(req);
        const name = typeof body?.name === 'string' ? body.name.trim() : '';
        if (!name || name.length > 63 || /[\x00-\x1f"\\<>]/.test(name)) {
          return fail(res, 400, 'Enter a name up to 63 characters, without quotes, backslashes or angle brackets.', { code: 'VALIDATION' });
        }
        try {
          await service.renameCamera(nvr, Number(params.cameraNo), name);
          return ok(res, { cameraNo: Number(params.cameraNo), name });
        } catch (err) {
          return sendIsapiError(res, err);
        }
      },
    },
    {
      // Always 200: the answer is a state report, and "not responding" is a valid state.
      method: 'GET', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/health$/,
      // Whether it answers belongs to seeing the recorder; what is wrong with it (an address, an error) to health.view.
      access: { perm: 'recorders.read', anyOf: ['health.view', ...WATCH_PERMS], resource: recorderParam('id'), anyCamera: true },
      handler: async ({ res, params, context }) => {
        if (isGuest(context)) return refuseGuest(res);
        const nvr = await findNvr(res, params.id);
        if (!nvr) return;
        const started = Date.now();
        try {
          await service.checkHealth(nvr);
          noteReachable(nvr, true);
          ok(res, { status: 'online', latencyMs: Date.now() - started, checkedAt: Date.now() });
        } catch (err) {
          const health = healthFromError(err);
          noteReachable(nvr, health.status !== 'offline');
          const shown = allows(context, 'health.view', params.id) ? health : { status: health.status, code: health.code };
          ok(res, { ...shown, checkedAt: Date.now() });
        }
      },
    },
    {
      // Why a live tile got no video, when the server knows (e.g. the recorder is busy).
      method: 'GET', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/live-problem\/(?<streamId>\d{3,5})$/,
      access: { perm: 'live.view', resource: cameraFromStream('id', 'streamId') },
      handler: async ({ res, params }) => {
        const nvr = await findNvr(res, params.id);
        if (!nvr) return;
        ok(res, { problem: service.liveProblem?.(nvr, params.streamId) ?? null });
      },
    },
    {
      method: 'GET', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/snapshot\/(?<streamId>\d{3,5})$/,
      access: { perm: 'live.view', resource: cameraFromStream('id', 'streamId'), also: mainStreamPerm },
      handler: async ({ res, params }) => {
        const nvr = await findNvr(res, params.id);
        if (!nvr) return;
        try {
          const jpeg = await service.getSnapshot(nvr, params.streamId, { signal: abortOnDisconnect(res) });
          res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': jpeg.length, 'Cache-Control': 'no-store' });
          res.end(jpeg);
        } catch (err) {
          sendIsapiError(res, err);
        }
      },
    },
  ];
}
