// The Postgres stack mounts POST /api/nvrs/:id/transfer (T7.7) and PUT /api/nvrs/:id/site with sign-in
// required, behind the access layer like every route, and not with sign-in off (no users to move recorders between orgs).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createSecretKey } from 'node:crypto';
import { openTestDb } from './helpers/test-db.js';
import { CONFIG } from '../src/config.js';
import { CAPABILITY_MODULES } from '../src/server.js';
import { createPostgresStack } from '../src/compose/postgres-stack.js';
import { createOrgKeys } from '../src/crypto/org-keys.js';
import { createPasswordHasher } from '../src/identity/passwords.js';
import { syncCatalogue } from '../src/policy/sync.js';

const silent = { info() {}, warn() {}, error() {} };
let t;
after(() => t?.close());

test('the transfer and recorder-site routes are mounted with sign-in required, with their access declared', async () => {
  // Arrange
  t = await openTestDb();
  await t.systemFor('src/server.js').system('policy-load', (q) => syncCatalogue(q));
  const orgKeys = createOrgKeys({ db: t.systemFor('src/crypto/org-keys.js'), masterKey: { kekId: 'file:v1', version: 1, key: createSecretKey(randomBytes(32)) } });
  const platform = await t.db.system('bootstrap', async (q) => {
    const id = (await q.query("insert into app.orgs (slug, name, kind, plan_key) values ('platform', 'Platform', 'platform', 'internal') returning id")).rows[0].id;
    await orgKeys.createForOrg(q, id);
    return id;
  });
  const caps = Object.freeze(Object.fromEntries(CAPABILITY_MODULES.map((m) => [m, t.systemFor(m)])));
  const build = (authRequired) => createPostgresStack({
    db: t.db, caps, orgKeys, env: { NVR_APP_PUBLIC_URL: 'http://localhost:8787' }, dataDir: CONFIG.dataDir,
    platformOrgId: platform, authRequired, totpForPasskey: true, logger: silent, hasher: createPasswordHasher(),
  });

  // Act
  const on = build(true);
  const off = build(false);

  // Assert
  const transfer = on.identity.extraRoutes.filter((r) => r.method === 'POST' && r.pattern.test('/api/nvrs/aaaa0001/transfer'));
  assert.equal(transfer.length, 1);
  assert.deepEqual(transfer[0].access.perm, 'recorders.manage');
  const site = on.identity.extraRoutes.filter((r) => r.method === 'PUT' && r.pattern.test('/api/nvrs/aaaa0001/site'));
  assert.equal(site.length, 1, 'PUT /api/nvrs/:id/site is mounted with the org services');
  assert.equal(off.identity, null);
});
