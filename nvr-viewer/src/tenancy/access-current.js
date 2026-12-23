// What someone has at the moment their access is changed (access.js): their row is locked, so two people
// saving the same screen, or removing the person meanwhile, go one after the other; and what the screen saw
// must still be so. Also the limits of the shares being replaced that the plan no longer lets anyone change.
import { isDeepStrictEqual } from 'node:util';
import { checkFeature } from '../policy/can.js';
import { notFound } from './actor.js';
import { TenancyError, fromDeny } from './errors.js';
import { RESOURCE_COLUMN, SUBJECT_COLUMN } from './grant-shape.js';
import { FIELD_FEATURES } from './grants.js';

const FIELD_WORDS = Object.freeze({ schedule: 'the hours', ipAllow: 'the networks' });

/**
 * Locks the member or group until the transaction ends. The person must be a member and the group this
 * org's: "give access" never shares outside the org.
 * @returns {Promise<{ roleId: string|null }>}  a group has no role
 */
export async function lockSubject(q, orgId, { type, id }) {
  const { rows } = await q.query(type === 'user'
    ? 'select role_id from app.memberships where org_id = $1 and user_id = $2 for update'
    : 'select null as role_id from app.groups where org_id = $1 and id = $2 for update', [orgId, id]);
  if (!rows[0]) throw notFound();
  return { roleId: rows[0].role_id };
}

/** STALE unless the role and the active grants are what the screen showed (what it did not send is not compared). */
export async function assertSeen(q, orgId, subject, roleId, seen) {
  if (!seen) return;
  if (seen.roleId !== undefined && seen.roleId !== roleId) throw new TenancyError('STALE');
  const { rows } = await q.query(`select id from app.grants where org_id = $1 and revoked_at is null
    and subject_type = $2 and ${SUBJECT_COLUMN[subject.type]} = $3`, [orgId, subject.type, subject.id]);
  const saw = new Set(seen.grantIds);
  if (rows.length !== saw.size || rows.some((r) => !saw.has(r.id))) throw new TenancyError('STALE');
}

/**
 * Locks the grants to replace. They must still be this subject's active ones: anything else means the page
 * is out of date.
 * @returns {Promise<object[]>} their places and the limits a plan can lack
 */
export async function lockReplaced(q, orgId, subject, ids) {
  if (ids.length === 0) return [];
  const { rows } = await q.query(`select id, org_id, resource_type, site_id, recorder_id, camera_id, schedule,
      ip_allow::text[] as ip_list
    from app.grants where org_id = $1 and revoked_at is null
      and subject_type = $2 and ${SUBJECT_COLUMN[subject.type]} = $3 and id = any($4::uuid[])
    order by id for update`, [orgId, subject.type, subject.id, ids]);
  if (rows.length !== ids.length) throw new TenancyError('STALE');
  return rows.map((r) => ({ key: `${r.resource_type}:${r.resource_type === 'org' ? r.org_id : r[RESOURCE_COLUMN[r.resource_type]]}`,
    schedule: r.schedule ?? null, ipAllow: r.ip_list ?? null }));
}

/** An address without a prefix is that one address, as the database writes it (cidr). */
const cidrText = (s) => (s.includes('/') ? s : `${s}/${s.includes(':') ? 128 : 32}`).toLowerCase();
const networks = (list) => [...new Set((list ?? []).map(cidrText))].sort();
const SAME = Object.freeze({
  schedule: (a, b) => isDeepStrictEqual(a, b ?? null),
  ipAllow: (a, b) => isDeepStrictEqual(networks(a), networks(b)),
});

/**
 * Replacing a share must not drop or change a limit the plan has locked, as changing it may not
 * (grants.js keptRestrictions): the share that takes its place must carry it unchanged. Taking the share
 * away altogether is always possible.
 * @param {import('./actor.js').Actor} actor @param {object[]} replaced  from lockReplaced
 * @param {object[]} access  the places to give
 * @returns {(resource: { type: string, id: string }) => ReadonlySet<string>}  the limits a place carries over,
 *   which need no plan feature there
 */
export function lockedLimits(actor, replaced, access) {
  const locked = Object.entries(FIELD_FEATURES)
    .map(([field, feature]) => ({ field, denied: checkFeature(actor.snapshot, feature) })).filter((x) => x.denied);
  const given = new Map(access.map((p) => [`${p.resource.type}:${p.resource.id}`, p]));
  const kept = new Map();
  for (const old of replaced.filter((r) => given.has(r.key))) {
    for (const { field, denied } of locked.filter((x) => old[x.field] !== null)) {
      if (!SAME[field](old[field], given.get(old.key)[field])) throw cannotChange(field, denied);
      kept.set(old.key, new Set([...(kept.get(old.key) ?? []), field]));
    }
  }
  return (resource) => kept.get(`${resource.type}:${resource.id}`) ?? new Set();
}

function cannotChange(field, denied) {
  const { code, status, details } = fromDeny(denied);
  return new TenancyError(code, { status, details,
    message: `Your plan no longer lets you change ${FIELD_WORDS[field]} on a share. Keep them as they are, or take the share away.` });
}
