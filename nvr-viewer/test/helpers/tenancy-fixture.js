// A real schema with the real catalogue (features, plans, permissions, built-in roles) for the tenancy
// service tests, and actors whose policy snapshots are loaded from it as production loads them.
import { openTestDb } from './test-db.js';
import { seedOrg, seedSite, seedUser, seedRecorder, seedCamera } from './db-seed.js';
import { syncCatalogue } from '../../src/policy/sync.js';
import { readSnapshot } from '../../src/policy/snapshot.js';

export const NOW = Date.UTC(2026, 11, 22, 6, 30, 0);

/** @returns {Promise<import('./test-db.js').TestDb>} */
export async function openTenancyDb() {
  const t = await openTestDb();
  await t.db.system('policy-load', (q) => syncCatalogue(q));
  return t;
}

/** @returns {Promise<string>} the id of a built-in role */
export async function roleId(admin, key) {
  const { rows } = await admin.query('select id from app.roles where key = $1 and org_id is null', [key]);
  if (!rows[0]) throw new Error(`no built-in role ${key}`);
  return rows[0].id;
}

/** A member of an org with a built-in role. @returns {Promise<string>} the user id */
export async function addMember(admin, orgId, email, roleKey) {
  const users = await admin.query('select id from app.users where email = $1', [email]);
  const userId = users.rows[0]?.id ?? await seedUser(admin, email);
  await admin.query('insert into app.memberships (org_id, user_id, role_id) values ($1, $2, $3)',
    [orgId, userId, await roleId(admin, roleKey)]);
  return userId;
}

/**
 * An org with an Owner, an Admin, an Operator and a Viewer, a site with a recorder and two cameras.
 * @param {{ admin: any }} t
 * @param {string} slug
 * @param {{ plan?: string, kind?: string, publicId?: string }} [options]
 */
export async function makeOrg(t, slug, { plan = 'business', kind = 'business', publicId } = {}) {
  const org = await seedOrg(t.admin, { slug, plan, kind });
  const people = {};
  for (const role of ['owner', 'admin', 'operator', 'viewer']) {
    people[role] = await addMember(t.admin, org, `${role}@${slug}.test`, role);
  }
  const site = await seedSite(t.admin, org);
  const recorder = await seedRecorder(t.admin, org, site, { publicId: publicId ?? randomPublicId() });
  const cameras = [await seedCamera(t.admin, org, recorder, 1), await seedCamera(t.admin, org, recorder, 2)];
  return { org, site, recorder, cameras, ...people };
}

let counter = 0;
const randomPublicId = () => (0xe0000000 + process.pid * 64 + (counter += 1)).toString(16).slice(-8);

/**
 * An actor as the request pipeline would build it: a signed-in user, freshly authenticated, with the
 * snapshot of `orgId` loaded from the database.
 * @param {{ db: any }} t
 * @param {string} orgId
 * @param {string} userId
 * @param {{ now?: number, authAt?: number }} [options]
 */
export async function actorFor(t, orgId, userId, { now = NOW, authAt = now } = {}) {
  const { snapshot } = await t.db.system('policy-load', (q) => readSnapshot(q, { orgId, userId, now }));
  return {
    principal: { kind: 'user', userId, authAt, amr: ['pwd'] },
    snapshot,
    ctx: { now, requestId: 'test-request' },
  };
}
