// A PGlite world for the Postgres repositories: a migrated test database, the org keys service with a
// throwaway master key, and orgs made as the platform console makes them (org, data key and first site
// in one transaction). contractFactory() adapts it to the contract suites (test/contracts/harness.js):
// each test gets a fresh database with org A, and `open` builds the repository bound to A's scope.
import { randomBytes, createSecretKey } from 'node:crypto';
import { openTestDb } from './test-db.js';
import { seedRecorder } from './db-seed.js';
import { createOrgKeys } from '../../src/crypto/org-keys.js';

/** @typedef {import('../../src/repos/pg-common.js').Scope} Scope */

/** Entitlements as a request snapshot gives them (key -> { enabled, limit }); limit null is unlimited. */
export const entitlementsOf = (limits = {}) => Object.freeze({
  get: (key) => (Object.hasOwn(limits, key) ? Object.freeze({ enabled: true, limit: limits[key] }) : undefined),
});
/** Every counted limit unlimited: what the contract suites run with. */
export const UNLIMITED = Object.freeze({ get: () => Object.freeze({ enabled: true, limit: null }) });

/**
 * A repository root whose forScope binds these entitlements unless the caller gives its own.
 * @template {{ forScope: Function }} R @param {R} root @returns {R}
 */
export const withEntitlements = (root, entitlements = UNLIMITED) => Object.freeze({
  ...root, forScope: (scope, opts = {}) => root.forScope(scope, { entitlements, ...opts }),
});

/**
 * @typedef {{
 *   t: import('./test-db.js').TestDb,
 *   orgKeys: import('../../src/crypto/org-keys.js').OrgKeys,
 *   makeOrg: (slug: string) => Promise<{ org: string, site: string }>,
 *   scopeOf: (org: string, opts?: { readOnly?: boolean }) => Scope,
 *   seedRecorder: (org: string, site: string, publicId: string) => Promise<string>,
 * }} RepoWorld
 */

/** @returns {Promise<RepoWorld>} */
export async function openRepoWorld() {
  const t = await openTestDb();
  const masterKey = { kekId: 'file:v1', version: 1, key: createSecretKey(randomBytes(32)) };
  const orgKeys = createOrgKeys({ db: t.systemFor('src/crypto/org-keys.js'), masterKey });
  await t.db.system('bootstrap', (q) => q.query("insert into app.plans (key, name, is_builtin) values ('free', 'Free', true) on conflict do nothing"));

  const makeOrg = (slug) => t.db.system('bootstrap', async (q) => {
    const org = (await q.query(`insert into app.orgs (slug, name, kind, plan_key) values ($1, $2, 'business', 'free') returning id`, [slug, slug])).rows[0].id;
    await orgKeys.createForOrg(q, org);
    const site = (await q.query("insert into app.sites (org_id, name) values ($1, 'Main site') returning id", [org])).rows[0].id;
    return { org, site };
  });
  const scopeOf = (org, { readOnly = false } = {}) => Object.freeze({ orgIds: Object.freeze([org]), writeOrgId: readOnly ? null : org });
  return {
    t, orgKeys, makeOrg, scopeOf,
    seedRecorder: (org, site, publicId) => seedRecorder(t.admin, org, site, { publicId }),
  };
}

/**
 * A contract-suite factory: per test a fresh world with org A ("org-a"), then `prepare` (to seed
 * rows the suite expects) and `build` (the repository, opened again on every reopen).
 * @param {(w: RepoWorld, a: { org: string, site: string }, opts: { now?: () => string }) => Promise<object>|object} build
 * @param {(w: RepoWorld, a: { org: string, site: string }) => Promise<void>} [prepare]
 * @returns {import('../contracts/harness.js').RepoFactory}
 */
export const contractFactory = (build, prepare) => async () => {
  const world = await openRepoWorld();
  try {
    const a = await world.makeOrg('org-a');
    if (prepare) await prepare(world, a);
    return { open: async (opts = {}) => build(world, a, opts), close: () => world.t.close() };
  } catch (err) {
    await world.t.close();
    throw err;
  }
};
