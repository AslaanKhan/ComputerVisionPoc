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
