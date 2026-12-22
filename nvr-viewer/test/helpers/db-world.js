// One org with a row in EVERY tenant table, written as the superuser. The RLS backstop test runs over
// every table with an org_id column and fails when one has no fixture row here, so a new tenant table
// must be added to this world before its migration can land.
import {
  seedOrg, seedSite, seedUser, seedSession, seedRole, ownerRole, seedMembership, seedRecorder, seedCamera,
} from './db-seed.js';

const one = async (admin, sql, params) => (await admin.query(sql, params)).rows[0];

/** The built-in platform role staff hold in the fixtures. @returns {Promise<string>} */
async function supportRole(admin) {
  const found = await one(admin, "select id from app.roles where key = 'support' and org_id is null");
  return found ? found.id : seedRole(admin, { key: 'support', name: 'Support', scope: 'platform' });
}

async function seedPeople(admin, slug, org) {
  const owner = await seedUser(admin, `owner@${slug}.test`);
  await seedMembership(admin, org, owner, await ownerRole(admin));
  const role = await seedRole(admin, { orgId: org, name: 'Custom', perms: ['live.view'] });
  const group = (await one(admin, "insert into app.groups (org_id, name) values ($1, 'Managers') returning id", [org])).id;
  await admin.query('insert into app.group_members (org_id, group_id, user_id) values ($1, $2, $3)', [org, group, owner]);
  await admin.query(`insert into app.invitations (org_id, email, role_id, token_hash, invited_by, expires_at)
    values ($1, $2, $3, convert_to($5, 'utf8'), $4, now() + interval '7 days')`, [org, `new@${slug}.test`, role, owner, slug]);
  await admin.query(`insert into app.share_invitations (org_id, email, grant_spec, token_hash, invited_by, expires_at)
    values ($1, $2, '{}', convert_to($4, 'utf8'), $3, now() + interval '7 days')`, [org, `guest@${slug}.test`, owner, `share-${slug}`]);
  return { owner, role, group };
}

async function seedDevices(admin, org, owner, publicId) {
  const site = await seedSite(admin, org);
  const recorder = await seedRecorder(admin, org, site, { publicId });
  const camera = await seedCamera(admin, org, recorder);
  const viewer = await seedRole(admin, { key: `viewer_${publicId}`, name: `Viewer ${publicId}`, perms: ['live.view'] });
  await admin.query(`insert into app.grants (org_id, subject_type, subject_user_id, role_id, created_by, resource_type, camera_id)
    values ($1, 'user', $2, $3, $2, 'camera', $4)`, [org, owner, viewer, camera]);
  return { site, recorder, camera };
}

async function seedResources(admin, org, owner, { recorder, camera }, publicId) {
  const view = (await one(admin, `insert into app.views (org_id, slug, name, layout, tiles)
    values ($1, 'shared', 'Shared', 4, '[]') returning id`, [org])).id;
  await admin.query(`insert into app.views (org_id, slug, name, layout, tiles, owner_user_id)
    values ($1, 'mine', 'Mine', 1, '[]', $2)`, [org, owner]);
  await admin.query(`insert into app.tours (org_id, slug, name, secs, steps) values ($1, 'patrol', 'Patrol', 10, '[]')`, [org]);
  await admin.query(`insert into app.org_list_versions (org_id, list) values ($1, 'views'), ($1, 'tours')`, [org]);
  await admin.query(`insert into app.bookmarks (id, org_id, recorder_id, camera_no, start_at)
    values ($1, $2, $3, 1, now())`, [`bm-${publicId}`, org, recorder]);
  const clip = `clip-${publicId}`;
  await admin.query(`insert into app.clips (id, org_id, recorder_id, recorder_public_id, camera_no, kind, state, started_at)
    values ($1, $2, $3, $4, 1, 'live', 'done', now())`, [clip, org, recorder, publicId]);
  await admin.query(`insert into app.evidence_packs (id, org_id, clip_id, recorder_public_id, camera_no, state, watermark,
    exported_by_name, detail) values ($1, $2, $3, $4, 1, 'done', true, 'Owner', '{"stamp":"fixture"}')`, [`ev_${publicId}`, org, clip, publicId]);
  for (const [table, column] of [['settings_changes', 'record_ciphertext'], ['settings_snapshots', 'document_ciphertext']]) {
    const extra = table === 'settings_changes' ? ', part_key, state' : '';
    const values = table === 'settings_changes' ? ", 'network', 'done'" : '';
    await admin.query(`insert into app.${table} (id, org_id, recorder_id, ${column}, created_at${extra})
      values ($1, $2, $3, '\\x01', now()${values})`, [`${table}-${publicId}`, org, recorder]);
  }
  await admin.query(`insert into app.share_links (org_id, token_hash, resource_type, camera_id, permissions, valid_until, created_by)
    values ($1, convert_to($2, 'utf8'), 'camera', $3, array['live.view'], now() + interval '1 day', $4)`,
  [org, `link-${publicId}`, camera, owner]);
  await admin.query(`insert into app.api_keys (org_id, name, prefix, secret_hash, scopes, created_by)
    values ($1, 'Key', $2, '\\x01', array['recorders.read'], $3)`, [org, publicId, owner]);
  return { view, clip };
}

async function seedPlatformSide(admin, slug, org, owner) {
  await admin.query(`insert into app.org_feature_overrides (org_id, feature_key, enabled, reason, set_by)
    values ($1, 'live.view', true, 'fixture', $2)`, [org, owner]);
  await admin.query("insert into app.usage_counters (org_id, metric, period, value) values ($1, 'emails', 'all', 1)", [org]);
  await admin.query("insert into app.org_keys (org_id, version, wrapped_dek, kek_id) values ($1, 1, '\\x01', 'file:v1')", [org]);
  const staff = await seedUser(admin, `staff@${slug}.test`);
  await admin.query(`insert into app.platform_staff (user_id, platform_role_id, org_scope, granted_by)
    values ($1, $2, 'list', $1)`, [staff, await supportRole(admin)]);
  await admin.query('insert into app.platform_staff_orgs (user_id, org_id) values ($1, $2)', [staff, org]);
  const approval = (await one(admin, `insert into app.approval_requests (org_id, kind, requested_by, payload, expires_at)
    values ($1, 'support_access', $2, '{}', now() + interval '1 day') returning id`, [org, staff])).id;
  const authSession = await seedSession(admin, staff, `staff-${slug}`);
  await admin.query(`insert into app.support_sessions (staff_user_id, org_id, mode, reason, auth_session_id, expires_at,
    approval_request_id) values ($1, $2, 'enter', 'customer asked for help', $3, now() + interval '1 hour', $4)`,
  [staff, org, authSession, approval]);
  await admin.query(`insert into app.audit_events (org_id, platform_visible, actor_kind, actor_user_id, action, outcome)
    values ($1, false, 'user', $2, 'fixture.seed', 'success')`, [org, owner]);
  return { staff };
}

/**
 * An org with a row in every tenant table.
 * @param {import('../../src/db/tx.js').Queryable} admin
 * @param {string} slug a unique org slug
 * @param {string} publicId a unique 8-hex recorder id
 */
export async function seedTenantWorld(admin, slug, publicId) {
  const org = await seedOrg(admin, { slug });
  const people = await seedPeople(admin, slug, org);
  const devices = await seedDevices(admin, org, people.owner, publicId);
  const resources = await seedResources(admin, org, people.owner, devices, publicId);
  const platform = await seedPlatformSide(admin, slug, org, people.owner);
  return Object.freeze({ org, ...people, ...devices, ...resources, ...platform });
}
