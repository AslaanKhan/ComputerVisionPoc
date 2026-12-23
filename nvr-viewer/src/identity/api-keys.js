// API keys (spec §3.8, §8.3, §12.3, T7.3).
//
// Managing them (apiKeys.manage: the api.keys feature, a sensitive permission, so a recent sign-in) runs
// as the actor in a tenant transaction. A key's scopes must be permissions a key may hold at all
// (apiKeyMayHold: org permissions that are neither sensitive nor management) and ones the actor holds
// themselves, on the org or on each of the key's sites (§7.3). limit.apiKeys counts live keys.
//
// The key is "nvrk_<prefix>_<secret>": an 8-character base32 prefix that finds the row (and is shown in
// lists), and 32 random bytes. Only sha256(secret) is stored (high entropy: no slow hash needed); the key
// is shown once.
//
// Authentication (Authorization: Bearer …) goes through db.system('auth'): the caller has no org yet. The
// secret's hash is compared in constant time. A live key in an active org, whose creator is not a suspended
// member there (a removed member's keys are revoked with them, members.js), gives the principal
// { kind: 'apiKey', apiKey: { id, orgId, scopes, siteIds, expiresAt } }; at most 600 requests a minute per
// key (RATE_LIMITED), and last_used_at / last_used_ip are written at most once a minute.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { z } from 'zod';
import { plainName } from './names.js';
import { audited, authorize, checkDeps, notFound, orgIdOf, runInOrg, userIdOf } from '../tenancy/actor.js';
import { assertCanGive } from '../tenancy/delegation.js';
import { TenancyError, parseInput } from '../tenancy/errors.js';
import { checkLimit } from '../tenancy/limits.js';
import { uuid } from '../tenancy/validate.js';
import { apiKeyMayHold } from '../policy/rights.js';

export const KEY_RATE = Object.freeze({ limit: 600, windowMs: 60_000 });
const TOUCH_EVERY_MS = 60_000;
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const KEY_RE = /^nvrk_([a-z2-7]{8})_([A-Za-z0-9_-]{43})$/;
const MAX_SCOPES = 64;
const MAX_SITES = 100;

const createSchema = z.strictObject({
  name: plainName(60),
  scopes: z.array(z.string().min(1).max(64)).min(1).max(MAX_SCOPES).transform((s) => [...new Set(s)]),
  siteIds: z.array(uuid).max(MAX_SITES).optional().transform((s) => (s?.length ? [...new Set(s)] : null)),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
});

/** A refusal of a presented key that the request pipeline answers itself (429 with Retry-After). */
export class ApiKeyError extends Error {
  /** @param {'RATE_LIMITED'} code @param {number} retryAfter seconds */
  constructor(code, retryAfter) {
    super('Too many requests with this API key. Wait a little, then try again.');
    this.name = 'ApiKeyError';
    this.code = code;
    this.status = 429;
    this.retryAfter = retryAfter;
  }
}

const sha = (s) => createHash('sha256').update(s, 'utf8').digest();
const iso = (d) => (d === null || d === undefined ? null : new Date(d).toISOString());

/** 8 random base32 characters. */
function newPrefix() {
  const bytes = randomBytes(8);
  return [...bytes].map((b) => BASE32[b & 31]).join('');
}

const COLUMNS = `k.id, k.name, k.prefix, k.scopes, k.site_ids, k.created_by, k.created_at, k.expires_at,
  k.last_used_at, host(k.last_used_ip) as last_used_ip, k.revoked_at`;

/** @returns {Record<string, unknown>} a key as its managers see it (never the secret or its hash) */
const toView = (r, now) => Object.freeze({
  id: r.id, name: r.name, prefix: r.prefix, scopes: Object.freeze([...r.scopes]),
  siteIds: r.site_ids ? Object.freeze([...r.site_ids]) : null, createdBy: r.created_by, createdAt: iso(r.created_at),
  expiresAt: iso(r.expires_at), lastUsedAt: iso(r.last_used_at), lastUsedIp: r.last_used_ip ?? null,
  revokedAt: iso(r.revoked_at), active: r.revoked_at === null && (r.expires_at === null || new Date(r.expires_at).getTime() > now),
  // Its maker's membership here is suspended: it gives nothing until they are active again (findLive).
  paused: r.paused === true,
});

/** Scopes a key may not hold, or the actor does not hold (on the org, or on each of the key's sites). */
async function checkScopes(actor, q, orgId, body) {
  const unknownOrBarred = body.scopes.filter((p) => !apiKeyMayHold(p));
  if (unknownOrBarred.length > 0) {
    throw new TenancyError('VALIDATION', { message: 'An API key cannot hold some of these permissions.',
      details: { scopes: unknownOrBarred } });
  }
  if (!body.siteIds) return assertCanGive(actor, body.scopes);
  const { rows } = await q.query('select id from app.sites where org_id = $1 and id = any($2::uuid[])', [orgId, body.siteIds]);
  if (rows.length !== body.siteIds.length) throw new TenancyError('VALIDATION', { message: 'A site does not exist here.' });
  for (const siteId of body.siteIds) assertCanGive(actor, body.scopes, { type: 'site', orgId, siteId });
  return undefined;
}

/** The principal of a live key row. @returns {import('../policy/can.js').Principal} */
export function apiKeyPrincipal(row) {
  const expiresAt = row.expires_at ? new Date(row.expires_at).getTime() : undefined;
  return Object.freeze({ kind: 'apiKey', apiKey: Object.freeze({
    id: row.id, orgId: row.org_id, scopes: new Set(row.scopes),
    ...(row.site_ids?.length ? { siteIds: Object.freeze([...row.site_ids]) } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  }) });
}

/**
 * @param {{ db: import('../db/tx.js').Db, sys: import('../db/tx.js').SystemDb,  // systemFor('src/identity/api-keys.js')
 *   throttle: { hit: Function }, audit?: import('../tenancy/actor.js').Audit, now?: () => number }} deps
 */
export function createApiKeys(deps) {
  checkDeps(deps);
  const { sys, throttle, now = Date.now } = deps;
  if (!sys || typeof sys.system !== 'function') throw new TypeError('API keys need the system capability');

  async function list(actor) {
    authorize(actor, 'apiKeys.manage');
    const at = now();
    return runInOrg(deps, actor, { write: false }, async (q) => {
      const { rows } = await q.query(`select ${COLUMNS}, exists (select 1 from app.memberships m where m.org_id = k.org_id
          and m.user_id = k.created_by and m.status <> 'active') as paused
        from app.api_keys k where k.org_id = $1 order by k.created_at desc, k.id limit 500`, [orgIdOf(actor)]);
      return Object.freeze(rows.map((r) => toView(r, at)));
    });
  }

  /** @returns {Promise<{ id: string, key: string }>} the key is shown once */
  async function create(actor, input) {
    const body = parseInput(createSchema, input);
    authorize(actor, 'apiKeys.manage');
    const createdBy = userIdOf(actor);
    if (!createdBy) throw new TenancyError('PERMISSION_DENIED');
    if (body.expiresAt && Date.parse(body.expiresAt) <= now()) {
      throw new TenancyError('VALIDATION', { message: 'The key must expire in the future.' });
    }
    const orgId = orgIdOf(actor);
    const prefix = newPrefix();
    const secret = randomBytes(32).toString('base64url');
    const id = await runInOrg(deps, actor, { write: true }, async (q) => {
      await checkScopes(actor, q, orgId, body);
      await checkLimit(q, { orgId, key: 'limit.apiKeys', entitlements: actor.snapshot.entitlements });
      const { rows: [row] } = await q.query(`insert into app.api_keys (org_id, name, prefix, secret_hash, scopes,
          site_ids, created_by, expires_at) values ($1, $2, $3, $4, $5, $6::uuid[], $7, $8) returning id`,
      [orgId, body.name, prefix, sha(secret), body.scopes, body.siteIds, createdBy, body.expiresAt ?? null]);
      await audited(deps, actor, q, { action: 'api_key.create', resourceType: 'api_key', resourceId: row.id,
        details: { name: body.name, prefix, scopes: body.scopes, siteIds: body.siteIds, expiresAt: body.expiresAt ?? null } });
      return row.id;
    });
    return Object.freeze({ id, key: `nvrk_${prefix}_${secret}` });
  }

  async function revoke(actor, givenId) {
    const id = parseInput(uuid, givenId);
    authorize(actor, 'apiKeys.manage');
    await runInOrg(deps, actor, { write: true }, async (q) => {
      const { rows } = await q.query(`update app.api_keys set revoked_at = now() where org_id = $1 and id = $2
        and revoked_at is null returning id`, [orgIdOf(actor), id]);
      if (!rows[0]) throw notFound();
      await audited(deps, actor, q, { action: 'api_key.revoke', resourceType: 'api_key', resourceId: id });
    });
  }

  /**
   * The live row behind a key, or null (unknown, wrong secret, revoked, expired, org not active, or its
   * creator's membership here suspended). A creator with no membership here (platform staff in a support
   * session, an integrator's people) does not stop the key; removing a member revokes their keys (members.js).
   */
  const findLive = (prefix, secret, at) => sys.system('auth', async (q) => {
    const { rows: [row] } = await q.query(`select k.id, k.org_id, k.secret_hash, k.scopes, k.site_ids, k.expires_at, k.last_used_at
      from app.api_keys k join app.orgs o on o.id = k.org_id
      where k.prefix = $1 and k.revoked_at is null and (k.expires_at is null or k.expires_at > $2) and o.status = 'active'
        and not exists (select 1 from app.memberships m where m.org_id = k.org_id and m.user_id = k.created_by
          and m.status <> 'active')`,
    [prefix, new Date(at)]);
    const presented = sha(secret);
    const stored = row ? Buffer.from(row.secret_hash) : Buffer.alloc(presented.length);
    const same = stored.length === presented.length && timingSafeEqual(stored, presented);
    return row && same ? row : null;
  });

  const touch = (row, ip, at) => sys.system('auth', (q) => q.query(`update app.api_keys
    set last_used_at = $2, last_used_ip = $3::inet where id = $1`, [row.id, new Date(at), typeof ip === 'string' && isIP(ip) ? ip : null]));

  /**
   * The principal behind a presented key, as context.js's principal sources answer (spec §9.1), or null.
   * @param {string|null|undefined} key "nvrk_<prefix>_<secret>"
   * @param {{ ip?: string }} [opts]
   * @returns {Promise<import('../web/context.js').Found|null>}
   * @throws {ApiKeyError} RATE_LIMITED: over 600 requests in the minute (answer 429 with Retry-After)
   */
  async function principalFor(key, { ip } = {}) {
    const m = typeof key === 'string' ? KEY_RE.exec(key) : null;
    if (!m) return null;
    const at = now();
    const row = await findLive(m[1], m[2], at);
    if (!row) return null;
    const verdict = await throttle.hit({ key: `api-key:${row.id}`, ...KEY_RATE });
    if (!verdict.allowed) throw new ApiKeyError('RATE_LIMITED', verdict.retryAfter ?? 1);
    if (!row.last_used_at || at - new Date(row.last_used_at).getTime() >= TOUCH_EVERY_MS) await touch(row, ip, at);
    return { principal: apiKeyPrincipal(row), orgId: row.org_id, principalKey: `key:${row.id}`, snapshotUserId: null, session: null };
  }

  return Object.freeze({ list, create, revoke, principalFor });
}

/**
 * The API-key principal source for context.js: `Authorization: Bearer nvrk_…`. Anything else in the
 * header, or no header, is not ours (null). Lane A wires it, and answers ApiKeyError with 429.
 * @param {{ apiKeys: { principalFor: Function }, ipOf: (req: import('node:http').IncomingMessage) => string }} deps
 */
export function apiKeySource({ apiKeys, ipOf }) {
  return async (req) => {
    const header = req.headers?.authorization;
    const m = typeof header === 'string' ? /^Bearer\s+(nvrk_\S+)$/i.exec(header.trim()) : null;
    return m ? apiKeys.principalFor(m[1], { ip: ipOf(req) }) : null;
  };
}
