// The org keys service against the real app.org_keys table (PGlite, spec §3.10 and §14.2): the key is
// made in the org's own transaction, only nvr_system can see it, bytea comes back as PGlite's
// Uint8Array and still decrypts, rotation keeps old values readable, and deleting an org shreds them.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createSecretKey } from 'node:crypto';
import { openTestDb } from './helpers/test-db.js';
import { createOrgKeys } from '../src/crypto/org-keys.js';
import { CryptoError, readKeyVersion } from '../src/crypto/envelope.js';

const ROW = '0190f0c0-0000-7000-8000-0000000000aa';
const PLACE = Object.freeze({ table: 'recorders', rowId: ROW, column: 'secret_ciphertext' });
const master = { kekId: 'file:v1', version: 1, key: createSecretKey(randomBytes(32)) };
const isDecryptFailure = (err) => err instanceof CryptoError && err.message === 'decryption failed';
const isGone = (err) => err instanceof CryptoError && err.message === 'no data key for this org';

let t;
let keys;
let slugs = 0;

before(async () => {
  t = await openTestDb();
  keys = createOrgKeys({ db: t.db, masterKey: master });
  await t.db.system('bootstrap', (q) => q.query(
    `insert into app.plans (key, name, is_builtin) values ('free', 'Free', true) on conflict do nothing`,
  ));
});
after(() => t.close());

/** Creates an org and its key in one nvr_system transaction, as the platform console will. */
async function createOrg({ failAfterKey = false } = {}) {
  slugs += 1;
  return t.db.system('bootstrap', async (q) => {
    const { rows: [{ id }] } = await q.query(
      `insert into app.orgs (slug, name, kind, plan_key) values ($1, $2, 'business', 'free') returning id`,
      [`keys-org-${slugs}`, `Keys org ${slugs}`],
    );
    await keys.createForOrg(q, id);
    if (failAfterKey) throw new Error('org creation failed later on');
    return id;
  });
}

const keyRows = (orgId) => t.db.system('crypto', async (q) => (await q.query(
  'select version, kek_id, wrapped_dek, retired_at from app.org_keys where org_id = $1 order by version', [orgId],
)).rows);

test('the key is created with the org and stored wrapped; a rolled-back org leaves no key', async () => {
  const orgId = await createOrg();
  const [row, ...rest] = await keyRows(orgId);
  assert.equal(rest.length, 0);
  assert.equal(row.version, 1);
  assert.equal(row.kek_id, 'file:v1');
  assert.equal(row.retired_at, null);
  assert.equal(readKeyVersion(row.wrapped_dek), master.version);

  const before = await t.db.system('crypto', async (q) => (await q.query('select count(*)::int n from app.org_keys')).rows[0].n);
  await assert.rejects(createOrg({ failAfterKey: true }), /failed later on/);
  const afterCount = await t.db.system('crypto', async (q) => (await q.query('select count(*)::int n from app.org_keys')).rows[0].n);
  assert.equal(afterCount, before, 'the key went with the rolled-back org');
});

test('nvr_app cannot read org_keys at all', async () => {
  const orgId = await createOrg();
  const ctx = { userId: ROW, orgIds: [orgId], writeOrgId: orgId, requestId: 'req-1' };
  await assert.rejects(t.db.tenant(ctx, (q) => q.query('select * from app.org_keys')), /permission denied/);
});

test('round trip through a real bytea column (PGlite returns a Uint8Array)', async () => {
  const orgId = await createOrg();
  const blob = await keys.encryptField(orgId, PLACE, 'recorder-password');
  const { rows: [{ b }] } = await t.db.system('crypto', (q) => q.query('select $1::bytea as b', [blob]));
  assert.ok(b instanceof Uint8Array);
  assert.equal((await keys.decryptField(orgId, PLACE, b)).toString(), 'recorder-password');
  await assert.rejects(keys.decryptField(orgId, { ...PLACE, column: 'username' }, b), isDecryptFailure);
});

test('rotation: version 2 is added, new values use it, old values still decrypt', async () => {
  const orgId = await createOrg();
  const old = await keys.encryptField(orgId, PLACE, 'under v1');
  assert.deepEqual(await keys.rotate(orgId), { version: 2 });
  assert.deepEqual((await keyRows(orgId)).map((r) => r.version), [1, 2]);
  const fresh = await keys.encryptField(orgId, PLACE, 'under v2');
  assert.equal(readKeyVersion(fresh), 2);
  const coldStart = createOrgKeys({ db: t.db, masterKey: master }); // another process, nothing cached
  assert.equal((await coldStart.decryptField(orgId, PLACE, old)).toString(), 'under v1');
  assert.equal((await coldStart.decryptField(orgId, PLACE, fresh)).toString(), 'under v2');
});

test('a retired version is not used for new values but still decrypts old ones', async () => {
  const orgId = await createOrg();
  await keys.rotate(orgId);
  const v2 = await keys.encryptField(orgId, PLACE, 'under v2');
  await t.db.system('crypto', (q) => q.query('update app.org_keys set retired_at = now() where org_id = $1 and version = 2', [orgId]));
  const coldStart = createOrgKeys({ db: t.db, masterKey: master });
  assert.equal(readKeyVersion(await coldStart.encryptField(orgId, PLACE, 'x')), 1);
  assert.equal((await coldStart.decryptField(orgId, PLACE, v2)).toString(), 'under v2');
});

test('deleting the org deletes its keys: its values become unreadable (crypto-shredding)', async () => {
  const orgId = await createOrg();
  const blob = await keys.encryptField(orgId, PLACE, 'gone soon');
  await t.db.system('bootstrap', (q) => q.query('delete from app.orgs where id = $1', [orgId]));
  assert.deepEqual(await keyRows(orgId), []);
  const coldStart = createOrgKeys({ db: t.db, masterKey: master }); // the cache has expired
  await assert.rejects(coldStart.decryptField(orgId, PLACE, blob), isGone);
  await assert.rejects(coldStart.encryptField(orgId, PLACE, 'x'), isGone);
});

test('with several orgs, no org can decrypt another org\'s field', async () => {
  const orgs = [await createOrg(), await createOrg(), await createOrg()];
  const blobs = await Promise.all(orgs.map((orgId) => keys.encryptField(orgId, PLACE, `secret of ${orgId}`)));
  for (const [i, owner] of orgs.entries()) {
    for (const reader of orgs) {
      if (reader === owner) assert.equal((await keys.decryptField(reader, PLACE, blobs[i])).toString(), `secret of ${owner}`);
      else await assert.rejects(keys.decryptField(reader, PLACE, blobs[i]), isDecryptFailure);
    }
  }
});
