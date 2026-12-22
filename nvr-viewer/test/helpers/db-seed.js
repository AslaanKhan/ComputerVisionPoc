// Fixture rows for the schema tests, written as the superuser (no RLS, no grants in the way), so a test
// can then look at them through db.tenant() / db.system() as nvr_app / nvr_system. Every helper returns
// the new row's id. Rows hold no real secrets: byte columns get short marker values.

/** @typedef {import('../../src/db/tx.js').Queryable} Queryable */

const one = async (admin, sql, params) => (await admin.query(sql, params)).rows[0];

/** The plans and the feature the fixtures point at (the real catalogue sync is src/features/sync.js). */
export async function seedCatalogue(admin) {
  await admin.query(`insert into app.plans (key, name, is_builtin) values
      ('free', 'Free', true), ('business', 'Business', true), ('internal', 'Internal', true)
    on conflict do nothing`);
  await admin.query(`insert into app.features (key, kind, category, name) values
      ('live.view', 'switch', 'live', 'Live view'), ('limit.recorders', 'limit', 'limits', 'Recorders')
    on conflict do nothing`);
}

/**
 * @param {Queryable} admin
 * @param {{ slug: string, kind?: string, parent?: string|null, plan?: string }} org
 * @returns {Promise<string>}
 */
export async function seedOrg(admin, { slug, kind = 'business', parent = null, plan = 'free' }) {
  const row = await one(admin, `insert into app.orgs (slug, name, kind, parent_org_id, plan_key)
    values ($1, $2, $3, $4, $5) returning id`, [slug, slug, kind, parent, plan]);
  return row.id;
}

/** @returns {Promise<string>} */
export async function seedSite(admin, orgId, name = 'Main') {
  return (await one(admin, 'insert into app.sites (org_id, name) values ($1, $2) returning id', [orgId, name])).id;
}

/** @returns {Promise<number>} */
export async function policyVersion(admin, orgId) {
  return Number((await one(admin, 'select policy_version from app.orgs where id = $1', [orgId])).policy_version);
}

/**
 * Runs fn and returns the error it throws (the test fails if it doesn't throw).
 * @param {() => Promise<unknown>} fn
 * @returns {Promise<Error & { code?: string }>}
 */
export async function failure(fn) {
  try {
    await fn();
  } catch (err) {
    return /** @type {any} */ (err);
  }
  throw new Error('expected a failure, but it succeeded');
}

/** @returns {Promise<string>} */
export async function seedUser(admin, email) {
  return (await one(admin, 'insert into app.users (email, display_name) values ($1, $2) returning id', [email, email.split('@')[0]])).id;
}

/**
 * A signed-in user session (expiring in a day). token is a short marker, not a real token hash.
 * @returns {Promise<string>}
 */
export async function seedSession(admin, userId, token) {
  return (await one(admin, `insert into app.sessions (token_hash, kind, user_id, auth_at, security_version,
      idle_expires_at, absolute_expires_at)
    values (convert_to($1, 'utf8'), 'user', $2, now(), 1, now() + interval '1 day', now() + interval '1 day')
    returning id`, [token, userId])).id;
}

/** The permission rows the fixtures use: two org permissions and one platform permission. */
export async function seedPermissions(admin) {
  await admin.query(`insert into app.permissions (key, scope, feature_key, resource_level, is_write, description) values
      ('live.view', 'org', null, 'camera', false, 'Watch live'),
      ('members.manage', 'org', null, 'org', true, 'Manage members'),
      ('platform.orgs.manage', 'platform', null, 'org', true, 'Manage orgs')
    on conflict do nothing`);
}

/**
 * A role: built-in when orgId is null (then key is required), else a custom role of that org.
 * @param {{ orgId?: string|null, key?: string|null, name?: string, scope?: 'org'|'platform', perms?: string[] }} role
 * @returns {Promise<string>}
 */
export async function seedRole(admin, { orgId = null, key = null, name = key ?? 'Custom', scope = 'org', perms = [] }) {
  const { id } = await one(admin, `insert into app.roles (org_id, key, name, scope, is_builtin)
    values ($1, $2, $3, $4, $5) returning id`, [orgId, key, name, scope, orgId === null]);
  for (const permission of perms) {
    await admin.query('insert into app.role_permissions (role_id, org_id, permission) values ($1, $2, $3)', [id, orgId, permission]);
  }
  return id;
}

/** The built-in Owner role (created on first use). @returns {Promise<string>} */
export async function ownerRole(admin) {
  const found = await one(admin, "select id from app.roles where key = 'owner' and org_id is null");
  return found ? found.id : seedRole(admin, { key: 'owner', name: 'Owner' });
}

export async function seedMembership(admin, orgId, userId, roleId, status = 'active') {
  await admin.query('insert into app.memberships (org_id, user_id, role_id, status) values ($1, $2, $3, $4)',
    [orgId, userId, roleId, status]);
}

/**
 * @param {{ publicId: string, connection?: string, deviceId?: string|null }} recorder
 * @returns {Promise<string>}
 */
export async function seedRecorder(admin, orgId, siteId, { publicId, connection = 'direct', deviceId = null }) {
  return (await one(admin, `insert into app.recorders (public_id, org_id, site_id, name, vendor, connection, device_id)
    values ($1, $2, $3, $4, 'hikvision', $5, $6) returning id`, [publicId, orgId, siteId, `NVR ${publicId}`, connection, deviceId])).id;
}

/** @returns {Promise<string>} */
export async function seedCamera(admin, orgId, recorderId, cameraNo = 1) {
  return (await one(admin, 'insert into app.cameras (org_id, recorder_id, camera_no) values ($1, $2, $3) returning id',
    [orgId, recorderId, cameraNo])).id;
}
