// The catalogue sync at startup (spec §3.3, §3.8, T1.5): features and plans (src/features/sync.js), then
// the permission catalogue and the built-in role templates, all from the code. Idempotent: a second run
// changes nothing. When anything changed, platform_state.version is bumped once, so every cached policy
// snapshot is rebuilt on its next request (§8.4).
//
// Rules for this half:
// - Permissions: the code is the source of truth (inserted or updated); unknown keys are kept and reported.
// - Built-in roles (org_id null): inserted when missing, name and scope from the code, and their
//   permission sets made exactly equal to the code's (orgs can't edit built-ins, §7.3). Platform roles
//   hold their platform permissions; their "rights when entering" stay in code (roles.js).
// - Custom roles (org_id set) are never touched.
//
// Run it in one privileged transaction from the composition root, e.g.
//   db.system('<reason>', (q) => syncCatalogue(q))
// A transaction-scoped advisory lock serialises two app copies starting at once.

import { PERMISSION_KEYS, PERMISSIONS } from './permissions.js';
import { ORG_ROLES, PLATFORM_ROLES } from './roles.js';
import { diffRows, syncFeatureCatalogue } from '../features/sync.js';

/** pg_advisory_xact_lock key of the catalogue sync ("nvrcat"). */
export const CATALOGUE_SYNC_LOCK_ID = 0x6e7672636174;

/** @typedef {import('../features/sync.js').Queryable} Queryable */

/** @returns {{ key: string, scope: string, feature_key: string|null, resource_level: string, is_write: boolean,
 *   is_sensitive: boolean, description: string }[]} */
export function desiredPermissionRows() {
  return PERMISSION_KEYS.map((key) => {
    const p = PERMISSIONS[key];
    return { key, scope: p.scope, feature_key: p.feature, resource_level: p.level, is_write: p.isWrite,
      is_sensitive: p.isSensitive, description: p.description };
  });
}

/** @returns {{ key: string, name: string, scope: 'org'|'platform', permissions: string[] }[]} */
export function desiredRoleRows() {
  return [
    ...Object.values(ORG_ROLES).map((r) => ({ key: r.key, name: r.name, scope: r.scope, permissions: [...r.perms].sort() })),
    ...Object.values(PLATFORM_ROLES).map((r) => ({ key: r.key, name: r.name, scope: r.scope,
      permissions: [...r.platformPerms].sort() })),
  ];
}

const PERMISSION_FIELDS = ['scope', 'feature_key', 'resource_level', 'is_write', 'is_sensitive', 'description'];

async function syncPermissions(q) {
  const current = (await q.query(`select key, scope, feature_key, resource_level, is_write, is_sensitive, description
    from app.permissions`)).rows;
  const d = diffRows(current, desiredPermissionRows(), { keyOf: (r) => r.key, fields: PERMISSION_FIELDS });
  for (const r of [...d.inserts, ...d.updates]) {
    await q.query(`insert into app.permissions (key, scope, feature_key, resource_level, is_write, is_sensitive, description)
      values ($1, $2, $3, $4, $5, $6, $7)
      on conflict (key) do update set scope = excluded.scope, feature_key = excluded.feature_key,
        resource_level = excluded.resource_level, is_write = excluded.is_write, is_sensitive = excluded.is_sensitive,
        description = excluded.description`,
    [r.key, r.scope, r.feature_key, r.resource_level, r.is_write, r.is_sensitive, r.description]);
  }
  return { changed: d.inserts.length + d.updates.length, unknown: d.extras.map((r) => r.key).sort() };
}

async function syncRoleRows(q) {
  const current = (await q.query(`select id, key, name, scope from app.roles where org_id is null and is_builtin`)).rows;
  const d = diffRows(current, desiredRoleRows(), { keyOf: (r) => r.key, fields: ['name', 'scope'] });
  for (const r of d.inserts) {
    await q.query(`insert into app.roles (org_id, key, name, scope, is_builtin) values (null, $1, $2, $3, true)`,
      [r.key, r.name, r.scope]);
  }
  for (const r of d.updates) {
    await q.query(`update app.roles set name = $2, scope = $3, updated_at = now()
      where org_id is null and is_builtin and key = $1`, [r.key, r.name, r.scope]);
  }
  return d.inserts.length + d.updates.length;
}

async function syncRolePermissions(q) {
  const ids = new Map((await q.query(`select id, key from app.roles where org_id is null and is_builtin`)).rows
    .map((r) => [r.key, r.id]));
  const current = (await q.query(`select r.key, rp.permission from app.role_permissions rp
    join app.roles r on r.id = rp.role_id where r.org_id is null and r.is_builtin`)).rows;
  const desired = desiredRoleRows().flatMap((r) => r.permissions.map((permission) => ({ key: r.key, permission })));
  const keyOf = (r) => `${r.key}/${r.permission}`;
  const known = new Set(desiredRoleRows().map((r) => r.key));
  const d = diffRows(current, desired, { keyOf, fields: [] });
  const extras = d.extras.filter((r) => known.has(r.key));
  if (d.inserts.length > 0) {
    await q.query(`insert into app.role_permissions (role_id, org_id, permission)
      select * from unnest($1::uuid[], $2::uuid[], $3::text[]) on conflict do nothing`,
    [d.inserts.map((r) => ids.get(r.key)), d.inserts.map(() => null), d.inserts.map((r) => r.permission)]);
  }
  for (const r of extras) {
    await q.query('delete from app.role_permissions where role_id = $1 and permission = $2', [ids.get(r.key), r.permission]);
  }
  return d.inserts.length + extras.length;
}

/**
 * Sync the whole catalogue in the caller's transaction; bump platform_state once if anything changed.
 * @param {Queryable} q
 * @returns {Promise<{ changed: boolean, counts: { features: number, plans: number, planFeatures: number,
 *   permissions: number, roles: number, rolePermissions: number },
 *   unknown: { features: string[], permissions: string[] } }>}
 */
export async function syncCatalogue(q) {
  await q.query('select pg_advisory_xact_lock($1)', [CATALOGUE_SYNC_LOCK_ID]);
  const features = await syncFeatureCatalogue(q);
  const permissions = await syncPermissions(q);
  const roles = await syncRoleRows(q);
  const rolePermissions = await syncRolePermissions(q);
  const counts = { ...features.counts, permissions: permissions.changed, roles, rolePermissions };
  const changed = Object.values(counts).some((n) => n > 0);
  if (changed) await q.query('update app.platform_state set version = version + 1');
  return { changed, counts, unknown: { features: features.unknownFeatures, permissions: permissions.unknown } };
}
