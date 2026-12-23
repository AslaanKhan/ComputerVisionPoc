// Guest share links (spec §9.8, §12.3, T6.6).
//
// Managing them (shareLinks.manage, the sharing.guestLinks feature) runs as the actor in a tenant
// transaction: a link names one camera, view, clip or evidence pack of the org; its permissions must be
// ones its kind can carry AND ones the actor holds on every camera it reaches (§7.3); limit.guestLinks
// counts live links (checkLimit, in the creating transaction) and limit.guestLinkDays caps how long it
// lasts. The token (32 random bytes) is in the URL shown once; only sha256(token) is stored.
//
// Opening one (/s/:token) is public, through db.system('share-link') (the opener has no org): at most
// 30 opens a minute per address; the link must be live (not withdrawn, inside its window, uses left, its
// org active) and the address in its list; a link password is checked with argon2id (10 tries per 15
// minutes per link and address). Then a guest session is made (kind 'guest', idle 1 hour, absolute the
// earlier of the link's end and 12 hours), use_count goes up, and the open is audited.
//
// Each request of a guest session reads the link again (guestFor), so withdrawing a link ends its guest
// sessions at once, without waiting for the policy cache; revoke() also marks them revoked.
import { isIP } from 'node:net';
import { audited, authorize, checkDeps, notFound, orgIdOf, runInOrg, userIdOf } from './actor.js';
import { assertCanGive } from './delegation.js';
import { TenancyError, parseInput } from './errors.js';
import { checkLimit, limitOf } from './limits.js';
import { uuid } from './validate.js';
import { ipInList } from '../policy/cidr.js';
import { hashPassword, verifyPassword } from '../identity/passwords.js';
import { ipSubject } from '../identity/throttle.js';
import { checkPublicUrl } from '../identity/email/links.js';
import {
  LINK_COLUMNS, cameraRefsOf, createLinkSchema, guestPrincipal, hashOf, isToken, linkRefsOf, newToken, requireRefs, storedResource,
  viewCamerasOf,
  resourceColumn, toLinkView,
} from './share-link-rows.js';

const MINUTE = 60_000;
const DAY = 86_400_000;
export const GUEST_IDLE_MS = 60 * MINUTE;
export const GUEST_ABSOLUTE_MS = 12 * 60 * MINUTE;
export const OPENS_PER_MINUTE = 30;
export const PASSWORD_TRIES = Object.freeze({ limit: 10, windowMs: 15 * MINUTE });
const TOUCH_EVERY_MS = MINUTE;
const MAX_LISTED = 500;

const CODES = Object.freeze({
  TOKEN_INVALID: [404, 'This link has expired or was withdrawn.'],
  IP_NOT_ALLOWED: [403, 'This link cannot be opened from your network.'],
  BAD_PASSWORD: [401, 'That password is not right.'],
  RATE_LIMITED: [429, 'Too many tries. Wait a little, then try again.'],
});
/** @param {keyof typeof CODES} code @param {Record<string, unknown>} [details] */
const linkError = (code, details) => new TenancyError(code, { status: CODES[code][0], message: CODES[code][1], details });

const ms = (d) => new Date(d).getTime();
const DOWNLOAD_URL = Object.freeze({
  clip: (id) => `api/clips/${encodeURIComponent(id)}/file?download=1`,
  evidence: (id) => `api/evidence/${encodeURIComponent(id)}/file`,
});
/** A clip or evidence link's download (relative to the app, as the UI's requests are), else null. */
const downloadOf = (row) => (DOWNLOAD_URL[row.resource_type]
  ? Object.freeze({ id: row.resource_id, name: row.resource_name ?? null, url: DOWNLOAD_URL[row.resource_type](row.resource_id) })
  : null);
const cleanIp = (ip) => (typeof ip === 'string' && isIP(ip) ? ip : null);

/** The guest-link lifetime cap of the actor's plan (null: none); refuses a link that lasts longer. */
function assertDays(actor, from, until) {
  const days = limitOf(actor.snapshot.entitlements, 'limit.guestLinkDays');
  if (days === null || until - from <= days * DAY) return;
  throw new TenancyError('LIMIT_REACHED', { message: `Links on your plan can last at most ${days} days.`,
    details: { key: 'limit.guestLinkDays', limit: days } });
}

const INSERT = `insert into app.share_links (org_id, token_hash, resource_type, camera_id, view_id, clip_id,
    evidence_id, permissions, playback_from, playback_to, valid_from, valid_until, password_phc, max_uses,
    ip_allow, label, created_by, view_cameras)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::cidr[], $16, $17, $18::jsonb) returning id`;

/** @returns {unknown[]} the INSERT's parameters */
function insertParams(orgId, tokenHash, body, from, phc, createdBy, refs) {
  const col = resourceColumn(body.resource.type);
  const idOf = (c) => (c === col ? body.resource.id : null);
  return [orgId, tokenHash, body.resource.type, idOf('camera_id'), idOf('view_id'), idOf('clip_id'), idOf('evidence_id'),
    body.permissions, body.playbackFrom ?? null, body.playbackTo ?? null, new Date(from).toISOString(), body.validUntil,
    phc, body.maxUses ?? null, body.ipAllow ?? null, body.label || null, createdBy,
    // A view link keeps the cameras checked here (assertCanGive); later tiles never reach it (linkRefsOf).
    body.resource.type === 'view' ? JSON.stringify(viewCamerasOf(refs)) : null];
}

/**
 * @param {{
 *   db: import('../db/tx.js').Db, sys: import('../db/tx.js').SystemDb,   // systemFor('src/tenancy/share-links.js')
 *   publicUrl: string, throttle: { hit: Function },
 *   hasher?: { hash: (pw: string) => Promise<string>, verify: (phc: string, pw: string) => Promise<boolean> },
 *   audit?: import('./actor.js').Audit, now?: () => number,
 * }} deps
 */
export function createShareLinks(deps) {
  checkDeps(deps);
  const { sys, throttle, hasher = { hash: hashPassword, verify: verifyPassword }, now = Date.now } = deps;
  if (!sys || typeof sys.system !== 'function') throw new TypeError('share links need the system capability');
  const base = checkPublicUrl(deps.publicUrl);
  const audit = deps.audit;

  const limited = async (key, limit, windowMs) => {
    const r = await throttle.hit({ key, limit, windowMs });
    if (!r.allowed) throw linkError('RATE_LIMITED', { retryAfter: r.retryAfter ?? 1 });
  };

  async function list(actor) {
    authorize(actor, 'shareLinks.manage');
    const at = now();
    return runInOrg(deps, actor, { write: false }, async (q) => {
      const { rows } = await q.query(`select ${LINK_COLUMNS} from app.share_links l where l.org_id = $1
        order by l.created_at desc, l.id limit ${MAX_LISTED}`, [orgIdOf(actor)]);
      return Object.freeze(rows.map((r) => toLinkView(r, at)));
    });
  }

  /** @returns {Promise<{ id: string, url: string }>} the URL is shown once */
  async function create(actor, input) {
    const body = parseInput(createLinkSchema, input);
    authorize(actor, 'shareLinks.manage');
    const createdBy = userIdOf(actor);
    if (!createdBy) throw new TenancyError('PERMISSION_DENIED');
    const at = now();
    const from = body.validFrom ? Math.max(Date.parse(body.validFrom), at) : at;
    if (Date.parse(body.validUntil) <= at) throw new TenancyError('VALIDATION', { message: 'The link must end in the future.' });
    assertDays(actor, from, Date.parse(body.validUntil));
    const phc = body.password ? await hasher.hash(body.password) : null;
    const token = newToken();
    const orgId = orgIdOf(actor);
    const id = await runInOrg(deps, actor, { write: true }, async (q) => {
      const resource = await storedResource(q, orgId, body.resource);
      const refs = requireRefs(await cameraRefsOf(q, orgId, resource.type, resource.id));
      for (const ref of refs) assertCanGive(actor, body.permissions, ref);
      await checkLimit(q, { orgId, key: 'limit.guestLinks', entitlements: actor.snapshot.entitlements });
      const { rows: [row] } = await q.query(INSERT, insertParams(orgId, hashOf(token), { ...body, resource }, from, phc, createdBy, refs));
      await audited(deps, actor, q, { action: 'share_link.create', resourceType: 'share_link', resourceId: row.id,
        details: { resource, permissions: body.permissions, validUntil: body.validUntil, hasPassword: phc !== null } });
      return row.id;
    });
    return Object.freeze({ id, url: `${base}/s/${token}` });
  }

  /** Withdraws a link; its guest sessions end. */
  async function revoke(actor, givenId) {
    const id = parseInput(uuid, givenId);
    authorize(actor, 'shareLinks.manage');
    await runInOrg(deps, actor, { write: true }, async (q) => {
      const { rows } = await q.query(`update app.share_links set revoked_at = now()
        where org_id = $1 and id = $2 and revoked_at is null returning id`, [orgIdOf(actor), id]);
      if (!rows[0]) throw notFound();
      await audited(deps, actor, q, { action: 'share_link.revoke', resourceType: 'share_link', resourceId: id });
    });
    await sys.system('share-link', (q) => q.query(`update app.sessions set revoked_at = now(), revoked_reason = 'link_revoked'
      where share_link_id = $1 and kind = 'guest' and revoked_at is null`, [id]));
  }

  /** A live link by token (not withdrawn, inside its window, uses left, its org active), or null. */
  const findLive = (q, tokenHash, at) => q.query(`select l.id, l.org_id, l.password_phc, l.valid_until,
      l.ip_allow::text[] as ip_allow
    from app.share_links l join app.orgs o on o.id = l.org_id
    where l.token_hash = $1 and l.revoked_at is null and l.valid_from <= $2 and l.valid_until > $2
      and (l.max_uses is null or l.use_count < l.max_uses) and o.status = 'active'`, [tokenHash, new Date(at)])
    .then((r) => r.rows[0] ?? null);

  /** Counts a use and makes the guest session, at once; TOKEN_INVALID if the last use went meanwhile. */
  const startGuest = (link, { ip, userAgent }, at) => sys.system('share-link', async (q) => {
    const { rows: [used] } = await q.query(`update app.share_links set use_count = use_count + 1
      where id = $1 and revoked_at is null and valid_until > $2 and (max_uses is null or use_count < max_uses)
      returning valid_until`, [link.id, new Date(at)]);
    if (!used) throw linkError('TOKEN_INVALID');
    const absolute = Math.min(ms(used.valid_until), at + GUEST_ABSOLUTE_MS);
    const token = newToken();
    await q.query(`insert into app.sessions (token_hash, kind, share_link_id, active_org_id, amr, auth_at,
        security_version, created_at, last_seen_at, idle_expires_at, absolute_expires_at, ip, user_agent)
      values ($1, 'guest', $2, $3, '{link}', $4, 0, $4, $4, $5, $6, $7, $8)`,
    [hashOf(token), link.id, link.org_id, new Date(at), new Date(Math.min(at + GUEST_IDLE_MS, absolute)),
      new Date(absolute), cleanIp(ip), typeof userAgent === 'string' ? userAgent.slice(0, 300) : null]);
    // In the same transaction: an opener has no request scope of the link's org to write it in (audit.js).
    await audit?.write({ orgId: link.org_id, action: 'share_link.open', actorKind: 'guest', resourceType: 'share_link',
      resourceId: link.id, ip: cleanIp(ip), details: { shareLinkId: link.id } }, q);
    return { token, expiresAt: absolute };
  });

  /**
   * Opens a link: { status: 'password' } when it has a password and none was given, else a guest session.
   * @param {{ token: string, ip?: string, userAgent?: string, password?: string }} input
   * @returns {Promise<{ status: 'password' } | { status: 'done', token: string, expiresAt: number }>}
   * @throws {TenancyError} TOKEN_INVALID, IP_NOT_ALLOWED, BAD_PASSWORD, RATE_LIMITED
   */
  async function open({ token, ip, userAgent, password }) {
    await limited(`share-open:${ipSubject(ip)}`, OPENS_PER_MINUTE, MINUTE);
    if (!isToken(token)) throw linkError('TOKEN_INVALID');
    const at = now();
    const link = await sys.system('share-link', (q) => findLive(q, hashOf(token), at));
    if (!link) throw linkError('TOKEN_INVALID');
    if (link.ip_allow && !ipInList(ip, link.ip_allow)) throw linkError('IP_NOT_ALLOWED');
    if (link.password_phc) {
      if (typeof password !== 'string') return Object.freeze({ status: 'password' });
      await limited(`share-pw:${link.id}:${ipSubject(ip)}`, PASSWORD_TRIES.limit, PASSWORD_TRIES.windowMs);
      if (!(await hasher.verify(link.password_phc, password))) throw linkError('BAD_PASSWORD');
    }
    const made = await startGuest(link, { ip, userAgent }, at);
    return Object.freeze({ status: 'done', ...made });
  }

  /**
   * The guest behind a guest-session token, as context.js's principal sources answer (spec §9.1), or
   * null. Reads the link every time: a withdrawn or expired link ends the guest at once.
   * @param {string|null} token @returns {Promise<import('../web/context.js').Found|null>}
   */
  async function guestFor(token) {
    if (!isToken(token)) return null;
    const at = now();
    return sys.system('share-link', async (q) => {
      const { rows: [row] } = await q.query(`select s.id as session_id, s.last_seen_at, s.absolute_expires_at, ${LINK_COLUMNS}
        from app.sessions s join app.share_links l on l.id = s.share_link_id join app.orgs o on o.id = l.org_id
        where s.token_hash = $1 and s.kind = 'guest' and s.revoked_at is null and s.idle_expires_at > $2
          and s.absolute_expires_at > $2 and l.revoked_at is null and l.valid_until > $2 and o.status = 'active'`,
      [hashOf(token), new Date(at)]);
      if (!row) return null;
      const refs = await linkRefsOf(q, row);
      if (!refs || refs.length === 0) return null;
      if (at - ms(row.last_seen_at) >= TOUCH_EVERY_MS) {
        await q.query(`update app.sessions set last_seen_at = $2,
          idle_expires_at = least($2::timestamptz + make_interval(secs => $3), absolute_expires_at) where id = $1`,
        [row.session_id, new Date(at), GUEST_IDLE_MS / 1000]);
      }
      return { principal: guestPrincipal(row, refs, row.session_id), orgId: row.org_id,
        principalKey: `link:${row.id}`, snapshotUserId: null, session: null,
        expiresAt: ms(row.absolute_expires_at) };
    });
  }

  /**
   * What a guest sees of their own link (GET /api/guest/link): its kind, label, when it stops working for
   * them (the earlier of the link's end and their session's), and for a clip or evidence link the
   * download. Null when the link or session is no longer live. Nothing about the org or its other links.
   * @param {{ kind: string, sessionId?: string, shareLink?: { id: string } }} principal
   * @returns {Promise<{ kind: string, label: string|null, expiresAt: string,
   *   clip: { id: string, name: string|null, url: string }|null }|null>}
   */
  async function describe(principal) {
    if (principal?.kind !== 'guest' || !principal.shareLink || !principal.sessionId) return null;
    const at = new Date(now());
    const row = await sys.system('share-link', (q) => q.query(`select ${LINK_COLUMNS}, s.absolute_expires_at
      from app.share_links l join app.sessions s on s.share_link_id = l.id
      where l.id = $1 and s.id = $2 and s.kind = 'guest' and s.revoked_at is null and s.absolute_expires_at > $3
        and l.revoked_at is null and l.valid_until > $3`, [principal.shareLink.id, principal.sessionId, at]))
      .then((r) => r.rows[0] ?? null);
    if (!row) return null;
    const end = Math.min(ms(row.valid_until), ms(row.absolute_expires_at));
    return Object.freeze({ kind: row.resource_type, label: row.label ?? null, expiresAt: new Date(end).toISOString(),
      clip: downloadOf(row) });
  }

  return Object.freeze({ list, create, revoke, open, guestFor, describe });
}
