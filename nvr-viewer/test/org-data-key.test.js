// Every org has a data key from the moment it is made (platform console and integrators), or it could not
// store a recorder's login nor receive a recorder; orgs made without one get it when the server starts.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createSecretKey } from 'node:crypto';
import { openTestDb } from './helpers/test-db.js';
import { buildTenancy, IPS } from './fixtures/tenancy.js';
import { createOrgKeys } from '../src/crypto/org-keys.js';
import { createOrgsService } from '../src/platform/orgs.js';
import { createIntegratorService } from '../src/platform/integrators.js';
import { readSnapshot } from '../src/policy/snapshot.js';
import { addMissingOrgKeys } from '../src/server.js';

const NOW = Date.now();
const PLACE = Object.freeze({ table: 'recorders', rowId: 'r1', column: 'secret_ciphertext' });
const silent = { info() {} };
let t; let world; let orgKeys;

before(async () => {
  t = await openTestDb();
  world = await buildTenancy(t);
  orgKeys = createOrgKeys({ db: t.systemFor('src/crypto/org-keys.js'),
    masterKey: { kekId: 'file:v1', version: 1, key: createSecretKey(randomBytes(32)) } });
});
after(async () => { await t?.close(); });

const keepsSecrets = async (orgId) => {
  const blob = await orgKeys.encryptField(orgId, PLACE, 'recorder login');
  return (await orgKeys.decryptField(orgId, PLACE, blob)).toString('utf8') === 'recorder login';
};

test('an org made in the platform console can keep a recorder login at once', async () => {
  const service = createOrgsService({ sys: t.systemFor('src/platform/orgs.js'), publicUrl: 'https://nvr.example.test', orgKeys });
  const actor = { principal: await world.principal('super', { at: NOW }), ctx: { now: NOW, ip: IPS.office, requestId: 'r1' } };
  const { org } = await service.create(actor, { name: 'Fresh Co', slug: 'fresh-co', kind: 'business', plan: 'business', ownerEmail: 'f@x.test' });
  assert.equal(await keepsSecrets(org.id), true);
});

test('so can a customer org an integrator makes', async () => {
  const service = createIntegratorService({ sys: t.systemFor('src/platform/integrators.js'), publicUrl: 'https://nvr.example.test', orgKeys });
  const userId = world.ids.users['sec-owner'];
  const { snapshot } = await t.systemFor('src/policy/snapshot.js').system('policy-load',
    (q) => readSnapshot(q, { orgId: world.ids.orgs.secureco, userId, now: NOW }));
  const actor = { principal: { kind: 'user', userId, authAt: NOW, amr: ['pwd', 'otp'] }, snapshot, ctx: { now: NOW, ip: IPS.office } };
  const { org } = await service.createChild(actor, { name: 'Shop', slug: 'shop-co', kind: 'business', plan: 'business', ownerEmail: 's@x.test' });
  assert.equal(await keepsSecrets(org.id), true);
});

test('a service that makes orgs does not start without the org keys', () => {
  assert.throws(() => createOrgsService({ sys: t.systemFor('src/platform/orgs.js') }), /needs orgKeys/);
  assert.throws(() => createIntegratorService({ sys: t.systemFor('src/platform/integrators.js') }), /needs orgKeys/);
});

test('at start every org without a key gets one, once; an existing key is never replaced', async () => {
  const { solo } = world.ids.orgs;
  await assert.rejects(keepsSecrets(solo), /no data key/);
  const sys = t.systemFor('src/server.js');
  const before = (await t.admin.query('select org_id, wrapped_dek from app.org_keys order by org_id')).rows;
  assert.ok(await addMissingOrgKeys(sys, orgKeys, silent) >= 1);
  assert.equal(await keepsSecrets(solo), true);
  for (const row of before) {
    const now = (await t.admin.query('select wrapped_dek from app.org_keys where org_id = $1', [row.org_id])).rows;
    assert.equal(now.length, 1);
    assert.ok(Buffer.from(now[0].wrapped_dek).equals(Buffer.from(row.wrapped_dek)));
  }
  assert.equal(await addMissingOrgKeys(sys, orgKeys, silent), 0);
});
