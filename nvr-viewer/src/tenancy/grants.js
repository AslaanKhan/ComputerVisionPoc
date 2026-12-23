// Grants (spec §12.3, T6.3): grants.manage; grants.crossOrg when the subject is outside the org (another
// org, or a user who is not a member); sharing.schedules and sharing.ipAllowlist for those fields; the role
// within the caller's own rights at that resource (§7.3), both the role given and, on a change, the role
// the grant already carries. Revoking sets revoked_at (the holder is told; it is gone after 30 days).

import { checkFeature } from '../policy/can.js';
import { audited, authorize, checkDeps, notFound, orgIdOf, runInOrg, userIdOf } from './actor.js';
import { assertCanGive, readRole } from './delegation.js';
import { fromDeny, invalid, parseInput } from './errors.js';
import {
  GRANT_CASTS, GRANT_COLUMNS, RESOURCE_COLUMN, SUBJECT_COLUMN, createGrantSchema, grantFilterSchema,
  grantResourceRef, inputResourceRef, patchGrantSchema, toGrantView, toParam, validWindow,
} from './grant-shape.js';
import { uuid } from './validate.js';

/** The limits a plan can lack, by the feature each needs. */
export const FIELD_FEATURES = Object.freeze({ schedule: 'sharing.schedules', ipAllow: 'sharing.ipAllowlist' });

const GRANT_SQL = `select g.*, g.ip_allow::text[] as ip_list, u.display_name as user_name, u.email::text as user_email,
    gr.name as group_name, o.name as subject_org_name, r.name as role_name,
    coalesce(s.name, rec.name, c.name) as resource_name,
    (g.subject_type = 'org' or (g.subject_type = 'user' and not exists (select 1 from app.memberships m
      where m.org_id = g.org_id and m.user_id = g.subject_user_id))) as cross_org
  from app.grants g join app.roles r on r.id = g.role_id
    left join app.users u on u.id = g.subject_user_id left join app.groups gr on gr.id = g.subject_group_id
    left join app.orgs o on o.id = g.subject_org_id left join app.sites s on s.id = g.site_id
    left join app.recorders rec on rec.id = g.recorder_id left join app.cameras c on c.id = g.camera_id
  where g.org_id = $1`;

/**
 * A patch without the features: a null for a restriction the org can no longer set is dropped, so the
 * restriction is kept. Without the feature a restriction can only be kept, never removed; otherwise an
 * edit of the note (the UI sends the restrictions it cannot show as null) would widen access.
 */
function keptRestrictions(actor, body) {
  const dropped = Object.entries(FIELD_FEATURES)
    .filter(([field, feature]) => body[field] === null && checkFeature(actor.snapshot, feature))
    .map(([field]) => field);
  return Object.fromEntries(Object.entries(body).filter(([k]) => !dropped.includes(k)));
}

const NONE = new Set();

/** Each field given a value needs its feature, except those carried over from the share it replaces (kept). */
function checkFieldFeatures(actor, body, kept = NONE) {
  for (const [field, feature] of Object.entries(FIELD_FEATURES)) {
    if (body[field] === undefined || body[field] === null || kept.has(field)) continue;
    const denied = checkFeature(actor.snapshot, feature);
    if (denied) throw fromDeny(denied);
  }
}

const invalidWindow = () => invalid('validUntil', 'The grant must end after it starts.');

/** The resource must be in the org (and in the caller's snapshot of it). */
function resourceRefOf(actor, resource) {
  const orgId = orgIdOf(actor);
  if (resource.type === 'org' && resource.id !== orgId) throw notFound();
  const ref = inputResourceRef(orgId, resource);
  if (!actor.snapshot.tree?.pathOf(ref)) throw notFound();
  return ref;
}

async function isCrossOrg(actor, q, subject) {
  const orgId = orgIdOf(actor);
  if (subject.type === 'org') {
    if (subject.id === orgId) throw invalid('subject', 'Give your own org a role, not a grant.');
    return true;
  }
  if (subject.type === 'group') return false;
  if (subject.id === userIdOf(actor)) throw invalid('subject', 'You cannot give yourself a grant.');
  // Locked, so a member being removed at this moment takes this grant with them, or is no longer one here.
  const { rows } = await q.query('select 1 from app.memberships where org_id = $1 and user_id = $2 for share', [orgId, subject.id]);
  return rows.length === 0;
}

async function roleToGive(actor, q, roleId, ref) {
  const role = await readRole(q, orgIdOf(actor), roleId);
  if (!role) throw invalid('roleId', 'That role does not exist here.');
  assertCanGive(actor, role.permissions, ref);
  return role;
}

async function readGrant(q, orgId, grantId) {
  const { rows } = await q.query(`${GRANT_SQL} and g.id = $2`, [orgId, grantId]);
  if (!rows[0]) throw notFound();
  return toGrantView(rows[0]);
}

async function insertGrant(actor, q, body, ref) {
  const subjectColumn = SUBJECT_COLUMN[body.subject.type];
  const resourceColumn = RESOURCE_COLUMN[body.resource.type];
  const { rows } = await q.query(`insert into app.grants (org_id, subject_type, ${subjectColumn}, resource_type,
      ${resourceColumn ? `${resourceColumn}, ` : ''}role_id, valid_from, valid_until, schedule, ip_allow,
      playback_max_days, note, created_by)
    values ($1, $2, $3, $4, ${resourceColumn ? '$13, ' : ''}$5, $6, $7, $8::jsonb, $9::cidr[], $10, $11, $12)
    returning id`, [ref.orgId, body.subject.type, body.subject.id, body.resource.type, body.roleId,
    body.validFrom ?? null, body.validUntil ?? null, toParam('schedule', body.schedule ?? null), body.ipAllow ?? null,
    body.playbackMaxDays ?? null, body.note ?? null, userIdOf(actor), ...(resourceColumn ? [body.resource.id] : [])]);
  return rows[0].id;
}

/** Locks an active grant of the org and checks the caller may change it at all. */
async function lockGrant(actor, q, grantId) {
  const orgId = orgIdOf(actor);
  const { rows } = await q.query(`select g.*, (g.subject_type = 'org' or (g.subject_type = 'user' and not exists (
      select 1 from app.memberships m where m.org_id = g.org_id and m.user_id = g.subject_user_id))) as cross_org
    from app.grants g where g.org_id = $1 and g.id = $2 for update of g`, [orgId, grantId]);
  if (!rows[0]) throw notFound();
  if (rows[0].cross_org) authorize(actor, 'grants.crossOrg');
  return { row: rows[0], ref: grantResourceRef(orgId, rows[0]) };
}

/**
 * The checks on what a grant gives, whoever it is for: its dates, the features of its limits, the place (in
 * the org) and the role within the actor's own rights there. Also for a grant given later (invitations).
 * @param {ReadonlySet<string>} [kept]  limits carried over unchanged from a share it replaces (access-current.js)
 * @returns {Promise<import('../policy/tree.js').ResourceRef>}
 */
export async function assertGivable(actor, q, body, kept = NONE) {
  if (!validWindow(body.validFrom, body.validUntil)) throw invalidWindow();
  checkFieldFeatures(actor, body, kept);
  const ref = resourceRefOf(actor, body.resource);
  await roleToGive(actor, q, body.roleId, ref);
  return ref;
}

/**
 * Gives one grant in the caller's transaction, with every check but grants.manage itself.
 * @param {{ details?: object, kept?: ReadonlySet<string> }} [options]  details: more for the audit log; kept: see assertGivable
 * @returns {Promise<string>} the new id
 */
export async function createGrantIn(deps, actor, q, body, { details = {}, kept = NONE } = {}) {
  const ref = await assertGivable(actor, q, body, kept);
  const crossOrg = await isCrossOrg(actor, q, body.subject);
  if (crossOrg) authorize(actor, 'grants.crossOrg');
  const id = await insertGrant(actor, q, body, ref);
  await audited(deps, actor, q, { action: 'grant.create', resourceType: 'grant', resourceId: id,
    details: { subject: body.subject, resource: body.resource, roleId: body.roleId, crossOrg, ...details } });
  return id;
}

/** Revokes one grant in the caller's transaction; false when it was revoked already. */
export async function revokeGrantIn(deps, actor, q, grantId) {
  const { row, ref } = await lockGrant(actor, q, grantId);
  if (row.revoked_at) return false;
  await roleToGive(actor, q, row.role_id, ref); // no revoking a grant above your own rights
  await q.query('update app.grants set revoked_at = now(), revoked_by = $3 where org_id = $1 and id = $2',
    [orgIdOf(actor), grantId, userIdOf(actor)]);
  await audited(deps, actor, q, { action: 'grant.revoke', resourceType: 'grant', resourceId: grantId,
    details: { roleId: row.role_id } });
  return true;
}

/** The active grants of one subject, with names, newest first. */
export async function grantsOfSubject(q, orgId, subject) {
  const { rows } = await q.query(`${GRANT_SQL} and g.revoked_at is null and g.subject_type = $2
    and g.${SUBJECT_COLUMN[subject.type]} = $3 order by g.created_at desc, g.id`, [orgId, subject.type, subject.id]);
  return Object.freeze(rows.map(toGrantView));
}

async function patchGrant(deps, actor, grantId, input) {
  const body = keptRestrictions(actor, input);
  return runInOrg(deps, actor, { write: true }, async (q) => {
    const { row, ref } = await lockGrant(actor, q, grantId);
    if (row.revoked_at) throw notFound();
    await roleToGive(actor, q, row.role_id, ref); // no changing a grant above your own rights
    if (body.roleId) await roleToGive(actor, q, body.roleId, ref);
    const from = body.validFrom !== undefined ? body.validFrom : row.valid_from?.toISOString();
    const until = body.validUntil !== undefined ? body.validUntil : row.valid_until?.toISOString();
    if (!validWindow(from, until)) throw invalidWindow();
    const keys = Object.keys(GRANT_COLUMNS).filter((k) => body[k] !== undefined);
    if (keys.length === 0) return readGrant(q, orgIdOf(actor), grantId);
    const sets = keys.map((k, i) => `${GRANT_COLUMNS[k]} = $${i + 3}::${GRANT_CASTS[GRANT_COLUMNS[k]]}`);
    await q.query(`update app.grants set ${sets.join(', ')} where org_id = $1 and id = $2`,
      [orgIdOf(actor), grantId, ...keys.map((k) => toParam(k, body[k]))]);
    await audited(deps, actor, q, { action: 'grant.update', resourceType: 'grant', resourceId: grantId,
      details: { fields: keys } });
    return readGrant(q, orgIdOf(actor), grantId);
  });
}

/** Where-clauses for the list filter; the parameters follow $1 (the org). */
function filterSql(filter) {
  const clauses = [];
  const params = [];
  const add = (sql, value) => { params.push(value); clauses.push(sql.replace('?', `$${params.length + 1}`)); };
  if (filter.resource) {
    const column = RESOURCE_COLUMN[filter.resource.type];
    add('g.resource_type = ?', filter.resource.type);
    add(column ? `g.${column} = ?` : 'g.org_id = ?', filter.resource.id);
  }
  if (filter.subject) {
    add('g.subject_type = ?', filter.subject.type);
    add(`g.${SUBJECT_COLUMN[filter.subject.type]} = ?`, filter.subject.id);
  }
  return { sql: clauses.map((c) => ` and ${c}`).join(''), params };
}

/** @param {import('./actor.js').Deps} deps */
export function createGrantsService(deps) {
  checkDeps(deps);
  return Object.freeze({
    /** Active grants of the org, optionally for one resource or subject. */
    async list(actor, filterInput = {}) {
      const filter = parseInput(grantFilterSchema, filterInput);
      authorize(actor, 'grants.manage');
      const { sql, params } = filterSql(filter);
      return runInOrg(deps, actor, { write: false }, async (q) => {
        const { rows } = await q.query(`${GRANT_SQL} and g.revoked_at is null${sql} order by g.created_at desc, g.id`,
          [orgIdOf(actor), ...params]);
        return Object.freeze(rows.map(toGrantView));
      });
    },

    /** @returns {Promise<import('./grant-shape.js').GrantView>} */
    async create(actor, input) {
      const body = parseInput(createGrantSchema, input);
      authorize(actor, 'grants.manage');
      return runInOrg(deps, actor, { write: true }, async (q) => (
        readGrant(q, orgIdOf(actor), await createGrantIn(deps, actor, q, body))));
    },

    /** Changes the fields (not the subject or resource); null clears a field. */
    async patch(actor, givenGrantId, input) {
      const grantId = parseInput(uuid, givenGrantId);
      const body = parseInput(patchGrantSchema, input);
      authorize(actor, 'grants.manage');
      checkFieldFeatures(actor, body);
      return patchGrant(deps, actor, grantId, body);
    },

    /** Revokes a grant (again: nothing changes). */
    async revoke(actor, givenGrantId) {
      const grantId = parseInput(uuid, givenGrantId);
      authorize(actor, 'grants.manage');
      await runInOrg(deps, actor, { write: true }, (q) => revokeGrantIn(deps, actor, q, grantId));
    },
  });
}
