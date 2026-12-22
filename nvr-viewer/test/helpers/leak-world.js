// The cross-tenant leak suites' world (spec §14.4): the tenancy fixture (test/fixtures/tenancy.js) plus one row
// in every tenant table for Acme, Beta and Solo, so each table has rows of another org to leak. Written as the
// superuser; names carry a marker ("leak-<org>") that the suites search for in answers.
import { randomBytes } from 'node:crypto';
import { buildTenancy, DAY } from '../fixtures/tenancy.js';

const HOUR = 3600e3;
const iso = (ms) => new Date(ms).toISOString();

/** The orgs that get a row everywhere; Acme is the caller's org in the suites, the others are foreign. */
export const SEEDED = Object.freeze(['acme', 'beta', 'solo']);
/** The recorder of each seeded org that the rows hang off. */
const RECORDER = Object.freeze({ acme: 'A1', beta: 'B1', solo: 'S1' });
/** Row ids in the shapes the routes take (clip, evidence and bookmark ids), per seeded org. */
export const ROUTE_IDS = Object.freeze(Object.fromEntries(Object.entries({ acme: 'a', beta: 'b', solo: 'c' }).map(([key, h]) => [key, Object.freeze({
  clip: `rec_${{ acme: 'a1000001', beta: 'b1000001', solo: 'f1000001' }[key]}_1_20261222T060000_${h.repeat(6)}`,
  evidence: `ev_20261222T060000_${h.repeat(8)}`, bookmark: h.repeat(12), change: `leak-${key}-sc`, snapshot: `leak-${key}-ss`,
})])));
const OWNER = Object.freeze({ acme: 'acme-owner', beta: 'beta-owner', solo: 'solo' });
const MEMBER = Object.freeze({ acme: 'acme-viewer', beta: 'beta-viewer', solo: 'solo' });

/**
 * Tables whose fixture rows already cover the seeded orgs, or that are seeded only where the fixture has none.
 * Each entry: (q, ctx) => Promise<void>, ctx = { org, key, ids, owner, member, recorder, at, marker }.
 */
const SEEDERS = Object.freeze({
  approval_requests: ({ q, c }) => q(`insert into app.approval_requests (org_id, kind, requested_by, payload, expires_at)
    values ($1, 'support_access', $2, '{}', $3)`, [c.org, c.ids.users.support, iso(c.at + 24 * HOUR)]),
  audit_events: ({ q, c }) => q(`insert into app.audit_events (org_id, platform_visible, actor_kind, action, outcome, details)
    values ($1, false, 'user', 'leak.seed', 'success', $2)`, [c.org, JSON.stringify({ marker: c.marker })]),
  bookmarks: ({ q, c }) => q(`insert into app.bookmarks (id, org_id, recorder_id, camera_no, start_at, note)
    values ($1, $2, $3, 1, $4, $5)`, [ROUTE_IDS[c.key].bookmark, c.org, c.recorder.id, iso(c.at - HOUR), c.marker]),
  clips: ({ q, c }) => q(`insert into app.clips (id, org_id, recorder_public_id, recorder_id, camera_no, kind, state)
    values ($1, $2, $3, $4, 1, 'export', 'done')`, [ROUTE_IDS[c.key].clip, c.org, c.recorder.publicId, c.recorder.id]),
  evidence_packs: ({ q, c }) => q(`insert into app.evidence_packs (id, org_id, recorder_public_id, camera_no, state, watermark,
    exported_by_name) values ($1, $2, $3, 1, 'done', false, $4)`, [ROUTE_IDS[c.key].evidence, c.org, c.recorder.publicId, c.marker]),
  invitations: ({ q, c }) => q(`insert into app.invitations (org_id, email, role_id, token_hash, invited_by, expires_at)
    select $1, $2, r.id, $3, $4, $5 from app.roles r where r.org_id is null and r.key = 'viewer'`,
  [c.org, `${c.marker}@x.test`, randomBytes(32), c.owner, iso(c.at + 24 * HOUR)]),
  share_invitations: ({ q, c }) => q(`insert into app.share_invitations (org_id, email, grant_spec, token_hash, invited_by, expires_at)
    values ($1, $2, $3::jsonb, $4, $5, $6)`, [c.org, `${c.marker}@share.test`, JSON.stringify({ note: c.marker }), randomBytes(32),
    c.owner, iso(c.at + 24 * HOUR)]),
  org_list_versions: ({ q, c }) => q(`insert into app.org_list_versions (org_id, list) values ($1, 'views')
    on conflict do nothing`, [c.org]),
  settings_changes: ({ q, c }) => q(`insert into app.settings_changes (id, org_id, recorder_id, part_key, state, record_ciphertext,
    created_at) values ($1, $2, $3, 'time', 'applied', $4, $5)`, [`${c.marker}-sc`, c.org, c.recorder.id, randomBytes(8), iso(c.at)]),
  settings_snapshots: ({ q, c }) => q(`insert into app.settings_snapshots (id, org_id, recorder_id, document_ciphertext, created_at)
    values ($1, $2, $3, $4, $5)`, [`${c.marker}-ss`, c.org, c.recorder.id, randomBytes(8), iso(c.at)]),
  tours: ({ q, c }) => q(`insert into app.tours (org_id, slug, name, secs, steps) values ($1, $2, $2, 10, $3)`,
    [c.org, c.marker, JSON.stringify([{ kind: 'recorder', id: c.recorder.publicId }])]),
  usage_counters: ({ q, c }) => q(`insert into app.usage_counters (org_id, metric, period) values ($1, 'emails', 'all')
    on conflict do nothing`, [c.org]),
  views: ({ q, c }) => q(`insert into app.views (org_id, slug, name, layout, tiles) values ($1, $2, $2, 1, $3)`,
    [c.org, c.marker, JSON.stringify([{ nvrId: c.recorder.publicId, cameraNo: 1 }])]),
  api_keys: ({ q, c }) => q(`insert into app.api_keys (org_id, name, prefix, secret_hash, scopes, created_by)
    values ($1, $2, $3, $4, '{recorders.read}', $5)`, [c.org, c.marker, `l${c.key.slice(0, 7)}`, randomBytes(32), c.owner]),
  share_links: ({ q, c }) => q(`insert into app.share_links (org_id, token_hash, resource_type, camera_id, permissions, valid_from,
    valid_until, created_by, label) values ($1, $2, 'camera', $3, '{live.view}', $4, $5, $6, $7)`,
  [c.org, randomBytes(32), c.ids.cameras[`${RECORDER[c.key]}#1`], iso(c.at - HOUR), iso(c.at + 24 * HOUR), c.owner, c.marker]),
  groups: ({ q, c }) => q(`with g as (insert into app.groups (org_id, name) values ($1, $2) returning id)
    insert into app.group_members (org_id, group_id, user_id) select $1, g.id, $3 from g`, [c.org, c.marker, c.member]),
  roles: ({ q, c }) => q(`with r as (insert into app.roles (org_id, name, scope) values ($1, $2, 'org') returning id)
    insert into app.role_permissions (org_id, role_id, permission) select $1, r.id, 'live.view' from r`, [c.org, c.marker]),
  org_feature_overrides: ({ q, c }) => q(`insert into app.org_feature_overrides (org_id, feature_key, enabled, reason, set_by)
    values ($1, 'audit.log', true, $2, $3) on conflict do nothing`, [c.org, c.marker, c.ids.users.super]),
});

/** Tables a seeder above also fills (groups -> group_members, roles -> role_permissions). */
export const SEEDED_WITH = Object.freeze({ group_members: 'groups', role_permissions: 'roles' });

/**
 * @param {import('./test-db.js').TestDb} t
 * @returns {Promise<{ world: Awaited<ReturnType<typeof buildTenancy>>, markers: Record<string, string>,
 *   foreignIds: (orgKey: string) => Promise<string[]> }>}
 *   foreignIds: every id, public id and marker of an org's rows, for searching answers
 */
export async function buildLeakWorld(t) {
  const world = await buildTenancy(t);
  const q = (sql, params) => t.admin.query(sql, params);
  const markers = {};
  for (const key of SEEDED) {
    markers[key] = `leak-${key}`;
    const c = { org: world.ids.orgs[key], key, ids: world.ids, owner: world.ids.users[OWNER[key]],
      member: world.ids.users[MEMBER[key]], recorder: world.ids.recorders[RECORDER[key]], at: DAY, marker: markers[key] };
    for (const seed of Object.values(SEEDERS)) await seed({ q, c });
  }
  return { world, markers, foreignIds: (orgKey) => idsOf(t, world, orgKey, markers[orgKey]) };
}

/** Every id-like value of an org: row ids of its tenant tables, recorder public ids, and its marker. */
async function idsOf(t, world, orgKey, marker) {
  const org = world.ids.orgs[orgKey];
  const out = new Set([org, marker].filter(Boolean));
  for (const table of await tenantTables(t)) {
    const hasId = await t.admin.query(`select 1 from information_schema.columns where table_schema = 'app' and table_name = $1
      and column_name = 'id'`, [table]);
    if (!hasId.rows.length) continue;
    for (const r of (await t.admin.query(`select id::text as id from app.${table} where org_id = $1`, [org])).rows) out.add(r.id);
  }
  for (const rec of Object.values(world.ids.recorders)) if (rec.orgKey === orgKey) out.add(rec.publicId);
  return [...out];
}

/** The tenant tables: row-level security on, with an org_id column (read from the catalogue, so new ones count). */
export async function tenantTables(t) {
  const { rows } = await t.admin.query(`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'app' and c.relkind in ('r', 'p') and c.relrowsecurity and exists (select 1 from information_schema.columns k
      where k.table_schema = 'app' and k.table_name = c.relname and k.column_name = 'org_id') order by 1`);
  return rows.map((r) => r.relname);
}

export { SEEDERS };
