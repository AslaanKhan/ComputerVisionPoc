// The policy snapshot loader (spec §8.4, T3.1): everything can() needs for one principal in one org, read
// in one privileged transaction (db.system('policy-load'), RLS bypassed: the snapshot itself decides what
// the principal may see) and assembled by snapshot-build.js.
//
// The versions are read FIRST, in the same transaction. A change that lands while the rest is being read
// bumps a version after the one recorded, so the next request's check (cache.js) rebuilds the snapshot:
// a snapshot can be older than its versions say, never newer.

import { buildSnapshot, versionKey } from './snapshot-build.js';

/** @typedef {import('../features/sync.js').Queryable} Queryable */

const ORG_COLUMNS = 'id, name, kind, status, plan_key, parent_org_id, security, policy_version::text as policy_version';

async function readOrgs(q, orgId) {
  const { rows } = await q.query(`select ${ORG_COLUMNS} from app.orgs
    where id = $1 or id = (select parent_org_id from app.orgs where id = $1)`, [orgId]);
  return rows;
}

async function readPlatform(q, planKeys, orgIds) {
  const version = (await q.query('select version::text as version from app.platform_state')).rows[0]?.version ?? '0';
  const switchedOff = (await q.query('select feature_key from app.platform_switches where not enabled')).rows
    .map((r) => r.feature_key);
  const planFeatures = (await q.query(`select plan_key, feature_key, enabled, limit_value::text as limit_value
    from app.plan_features where plan_key = any($1::text[])`, [planKeys])).rows;
  const overrides = (await q.query(`select org_id, feature_key, enabled, limit_value::text as limit_value, expires_at
    from app.org_feature_overrides where org_id = any($1::uuid[])`, [orgIds])).rows;
  return { version, switchedOff, planFeatures, overrides };
}

async function readTree(q, orgId) {
  const sites = (await q.query('select id from app.sites where org_id = $1', [orgId])).rows;
  const recorders = (await q.query('select id, public_id, site_id from app.recorders where org_id = $1', [orgId])).rows;
  const cameras = (await q.query('select id, recorder_id, camera_no from app.cameras where org_id = $1', [orgId])).rows;
  return { sites, recorders, cameras };
}

const GRANT_COLUMNS = `id, org_id, subject_type, subject_user_id, subject_group_id, subject_org_id, resource_type,
  site_id, recorder_id, camera_id, role_id, valid_from, valid_until, schedule, ip_allow::text[] as ip_allow,
  playback_max_days, revoked_at`;

async function readUser(q, orgId, userId) {
  const user = (await q.query('select id, security_version::text as security_version from app.users where id = $1',
    [userId])).rows[0] ?? null;
  const memberships = (await q.query('select org_id, role_id, status from app.memberships where user_id = $1',
    [userId])).rows;
  const groupIds = (await q.query('select group_id from app.group_members where org_id = $1 and user_id = $2',
    [orgId, userId])).rows.map((r) => r.group_id);
  const memberOrgs = memberships.filter((m) => m.status === 'active' && m.org_id !== orgId).map((m) => m.org_id);
  const grants = (await q.query(`select ${GRANT_COLUMNS} from app.grants
    where org_id = $1 and revoked_at is null
      and (subject_user_id = $2 or subject_group_id = any($3::uuid[]) or subject_org_id = any($4::uuid[]))`,
  [orgId, userId, groupIds, memberOrgs])).rows;
  // Only the subject orgs some grant here points at matter; the user's other memberships are dropped.
  const subjectOrgs = new Set(grants.filter((g) => g.subject_type === 'org').map((g) => g.subject_org_id));
  const relevant = memberships.filter((m) => m.org_id === orgId || subjectOrgs.has(m.org_id));
  const roleIds = [...new Set([...relevant.map((m) => m.role_id), ...grants.map((g) => g.role_id)])];
  const rolePermissions = (await q.query('select role_id, permission from app.role_permissions where role_id = any($1::uuid[])',
    [roleIds])).rows;
  return { user, memberships: relevant, groupIds, grants, rolePermissions, subjectOrgs: [...subjectOrgs] };
}

async function readSubjectOrgs(q, ids) {
  if (ids.length === 0) return [];
  return (await q.query(`select ${ORG_COLUMNS} from app.orgs where id = any($1::uuid[])`, [ids])).rows;
}

/**
 * Read and assemble a snapshot inside the caller's transaction.
 * @param {Queryable} q
 * @param {{ orgId: string, userId: string|null, now: number }} input  userId: the subject user (the target
 *   of an impersonation), or null for an API key or a guest link
 * @returns {Promise<ReturnType<typeof buildSnapshot>>}
 */
export async function readSnapshot(q, { orgId, userId, now }) {
  const orgs = await readOrgs(q, orgId);
  const org = orgs.find((o) => o.id === orgId);
  if (!org) throw Object.assign(new Error('snapshot: org not found'), { code: 'NOT_FOUND' });
  const userRows = userId ? await readUser(q, orgId, userId)
    : { user: null, memberships: [], groupIds: [], grants: [], rolePermissions: [], subjectOrgs: [] };
  const subjectOrgs = await readSubjectOrgs(q, userRows.subjectOrgs.filter((id) => !orgs.some((o) => o.id === id)));
  const platform = await readPlatform(q, [...new Set(orgs.map((o) => o.plan_key))], orgs.map((o) => o.id));
  const tree = await readTree(q, orgId);
  return buildSnapshot({
    orgs: [...orgs, ...subjectOrgs], platformVersion: platform.version, switchedOff: platform.switchedOff,
    planFeatures: platform.planFeatures, overrides: platform.overrides, ...tree, ...userRows,
  }, { orgId, userId, now });
}

/**
 * @param {{ system: (reason: string, fn: (q: Queryable) => Promise<any>) => Promise<any> }} db
 * @param {{ orgId: string, userId: string|null, now: number }} input
 */
export function loadSnapshot(db, input) {
  return db.system('policy-load', (q) => readSnapshot(q, input));
}

/**
 * The per-request check (§8.4): one query for the current versions of the given orgs, the platform and
 * the user.
 * @param {Queryable} q
 * @param {string[]} orgIds
 * @param {string|null} userId
 * @returns {Promise<import('./snapshot-build.js').SnapshotVersions>}
 */
export async function readVersions(q, orgIds, userId) {
  const { rows } = await q.query(`select o.id, o.policy_version::text as policy_version, o.status, o.plan_key,
      (select version::text from app.platform_state) as pv,
      (select security_version::text from app.users where id = $2::uuid) as sv
    from unnest($1::uuid[]) as want(id) join app.orgs o on o.id = want.id`, [orgIds, userId]);
  return currentVersions(rows);
}

/**
 * @param {Record<string, any>[]} rows  the rows of readVersions' query
 * @returns {import('./snapshot-build.js').SnapshotVersions}
 */
export function currentVersions(rows) {
  const orgs = Object.fromEntries(rows.map((r) => [r.id, versionKey(r)]));
  const first = rows[0];
  return { orgs, platform: first ? Number(first.pv) : NaN, user: first?.sv === null || !first ? null : Number(first.sv) };
}

/**
 * @param {{ system: (reason: string, fn: (q: Queryable) => Promise<any>) => Promise<any> }} db
 * @param {string[]} orgIds
 * @param {string|null} userId
 */
export function fetchVersions(db, orgIds, userId) {
  return db.system('policy-load', (q) => readVersions(q, orgIds, userId));
}
