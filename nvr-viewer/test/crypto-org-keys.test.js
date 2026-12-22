// The org keys service (spec §3.10): each org's data key (DEK) is made with the org, wrapped by the
// master key, unwrapped through the 10-minute cache, and used by encryptField / decryptField with an
// AAD that binds a value to its org, table, row and column (the key version is in the header).
// These tests run against an in-memory store; crypto-org-keys-pg.test.js runs the real table.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { randomBytes, createSecretKey, randomUUID } from 'node:crypto';
import { createOrgKeys, orgFieldAad } from '../src/crypto/org-keys.js';
import { CryptoError, readKeyVersion, unwrapDek } from '../src/crypto/envelope.js';
import { createDekCache, DEK_CACHE_TTL_MS } from '../src/crypto/dek-cache.js';

const ORG_A = '0190f0c0-0000-7000-8000-00000000000a';
const ORG_B = '0190f0c0-0000-7000-8000-00000000000b';
const ROW = '0190f0c0-0000-7000-8000-0000000000aa';
const OTHER_ROW = '0190f0c0-0000-7000-8000-0000000000bb';
const PLACE = Object.freeze({ table: 'recorders', rowId: ROW, column: 'secret_ciphertext' });

const masterKey = () => ({ kekId: 'file:v1', version: 1, key: createSecretKey(randomBytes(32)) });

/** An in-memory org_keys table with the store interface org-keys.js expects; counts reads. */
function memoryStore() {
  const rows = new Map(); // `${orgId}:${version}` -> row
  const reads = { find: 0, current: 0 };
  const list = (orgId) => [...rows.values()].filter((r) => r.orgId === orgId).sort((a, b) => b.version - a.version);
  return {
    rows,
    reads,
    insert: async (_q, row) => {
      const k = `${row.orgId}:${row.version}`;
      if (rows.has(k)) throw new Error('duplicate key');
      rows.set(k, { ...row, retiredAt: null });
    },
    find: async (_q, orgId, version) => { reads.find += 1; return rows.get(`${orgId}:${version}`) ?? null; },
    current: async (_q, orgId) => { reads.current += 1; return list(orgId).find((r) => !r.retiredAt) ?? null; },
    latestVersion: async (_q, orgId) => list(orgId)[0]?.version ?? null,
  };
}

/** A db whose system() just runs the callback, recording the reasons it was given. */
function fakeDb() {
  const reasons = [];
  return { reasons, system: async (reason, fn) => { reasons.push(reason); return fn({ query: async () => ({ rows: [], rowCount: 0 }) }); } };
}

function setup({ now } = {}) {
  let t = 0;
  const clock = now ?? (() => t);
  const store = memoryStore();
  const db = fakeDb();
  const master = masterKey();
  const cache = createDekCache({ now: clock });
  const keys = createOrgKeys({ db, masterKey: master, store, cache, now: clock });
  return { keys, store, db, master, cache, advance: (ms) => { t += ms; } };
}

/** Creates an org's key the way org creation does: inside the caller's (system) transaction. */
const createOrg = (s, orgId) => s.db.system('crypto', (q) => s.keys.createForOrg(q, orgId));
const isDecryptFailure = (err) => err instanceof CryptoError && err.message === 'decryption failed';

test('the org key is created with the org: version 1, wrapped by the master key', async () => {
  const s = setup();
  const created = await createOrg(s, ORG_A);
  assert.deepEqual(created, { version: 1 });
  const row = s.store.rows.get(`${ORG_A}:1`);
  assert.equal(row.kekId, 'file:v1');
  assert.ok(Buffer.isBuffer(row.wrappedDek));
  assert.equal(readKeyVersion(row.wrappedDek), s.master.version, 'the wrapped key names the master key version');
  await assert.rejects(createOrg(s, ORG_A), 'a second create for the same org fails (primary key)');
});

test('round trip for each kind of field', async () => {
  const s = setup();
  await createOrg(s, ORG_A);
  const fields = [
    { table: 'recorders', rowId: ROW, column: 'secret_ciphertext', value: 'hunter2-recorder' },
    { table: 'totp_credentials', rowId: ROW, column: 'secret', value: 'JBSWY3DPEHPK3PXP' },
    { table: 'email_outbox', rowId: ROW, column: 'body', value: 'Reset link: https://x/reset#token' },
    { table: 'settings_snapshots', rowId: ROW, column: 'data', value: JSON.stringify({ a: 1, ü: 'ß' }) },
    { table: 'recorders', rowId: ROW, column: 'empty', value: '' },
  ];
  for (const { value, ...place } of fields) {
    const blob = await s.keys.encryptField(ORG_A, place, value);
    assert.equal(readKeyVersion(blob), 1);
    assert.ok(!blob.includes(Buffer.from(value)) || value === '', 'the plaintext is not visible');
    assert.equal((await s.keys.decryptField(ORG_A, place, blob)).toString('utf8'), value);
  }
  const bytes = randomBytes(64);
  assert.deepEqual(await s.keys.decryptField(ORG_A, PLACE, await s.keys.encryptField(ORG_A, PLACE, bytes)), bytes);
  assert.ok(s.db.reasons.every((r) => r === 'crypto'));
});

test('a value moved to another row, column, table or org does not decrypt', async () => {
  const s = setup();
  await createOrg(s, ORG_A);
  await createOrg(s, ORG_B);
  const blob = await s.keys.encryptField(ORG_A, PLACE, 'secret');
  const moves = [
    [ORG_A, { ...PLACE, rowId: OTHER_ROW }],
    [ORG_A, { ...PLACE, column: 'username' }],
    [ORG_A, { ...PLACE, table: 'cameras' }],
    [ORG_B, PLACE],
  ];
  for (const [orgId, place] of moves) {
    await assert.rejects(s.keys.decryptField(orgId, place, blob), isDecryptFailure, JSON.stringify(place));
  }
});

test('the AAD binds the org as well as the place, even if two orgs shared a key', () => {
  assert.notEqual(orgFieldAad(ORG_A, PLACE), orgFieldAad(ORG_B, PLACE));
  assert.equal(orgFieldAad(ORG_A, PLACE), `nvr:field:${ORG_A}:recorders:${ROW}:secret_ciphertext`);
  for (const bad of [{ ...PLACE, table: 'a:b' }, { ...PLACE, rowId: '' }, { ...PLACE, column: undefined }, null]) {
    assert.throws(() => orgFieldAad(ORG_A, /** @type {any} */ (bad)), TypeError);
  }
  assert.throws(() => orgFieldAad('org/a', PLACE), TypeError);
});

test('a tampered key version or body fails', async () => {
  const s = setup();
  await createOrg(s, ORG_A);
  await s.keys.rotate(ORG_A);
  const blob = await s.keys.encryptField(ORG_A, PLACE, 'secret');
  const versionChanged = Buffer.from(blob);
  versionChanged.writeUInt32BE(1, 1); // claims the old key version
  await assert.rejects(s.keys.decryptField(ORG_A, PLACE, versionChanged), isDecryptFailure);
  const bodyChanged = Buffer.from(blob);
  bodyChanged[bodyChanged.length - 1] ^= 1;
  await assert.rejects(s.keys.decryptField(ORG_A, PLACE, bodyChanged), isDecryptFailure);
  await assert.rejects(s.keys.decryptField(ORG_A, PLACE, Buffer.alloc(3)), CryptoError);
});

test('rotation: new values use version n+1 and old values still decrypt', async () => {
  const s = setup();
  await createOrg(s, ORG_A);
  const old = await s.keys.encryptField(ORG_A, PLACE, 'written-under-v1');
  assert.deepEqual(await s.keys.rotate(ORG_A), { version: 2 });
  const fresh = await s.keys.encryptField(ORG_A, PLACE, 'written-under-v2');
  assert.equal(readKeyVersion(old), 1);
  assert.equal(readKeyVersion(fresh), 2);
  assert.equal((await s.keys.decryptField(ORG_A, PLACE, old)).toString(), 'written-under-v1');
  assert.equal((await s.keys.decryptField(ORG_A, PLACE, fresh)).toString(), 'written-under-v2');
  assert.deepEqual(await s.keys.rotate(ORG_A), { version: 3 });
  assert.equal(readKeyVersion(await s.keys.encryptField(ORG_A, PLACE, 'x')), 3);
});

test('rotating an org with no key is refused', async () => {
  const s = setup();
  await assert.rejects(s.keys.rotate(ORG_A), (err) => err instanceof CryptoError && err.message === 'no data key for this org');
});

test('unwrapped keys are cached: repeated use reads the store once', async () => {
  const s = setup();
  await createOrg(s, ORG_A);
  const blob = await s.keys.encryptField(ORG_A, PLACE, 'a');
  for (let i = 0; i < 5; i += 1) {
    await s.keys.encryptField(ORG_A, PLACE, 'a');
    await s.keys.decryptField(ORG_A, PLACE, blob);
  }
  assert.equal(s.store.reads.current, 1, 'the current version is looked up once');
  assert.equal(s.store.reads.find, 0, 'decrypt found the key in the cache');
  await Promise.all([1, 2, 3].map(() => s.keys.decryptField(ORG_A, PLACE, blob)));
  assert.equal(s.cache.size(), 1);
});

test('the cache expires after 10 minutes: a deleted org key stops working (crypto-shredding)', async () => {
  const s = setup();
  await createOrg(s, ORG_A);
  const blob = await s.keys.encryptField(ORG_A, PLACE, 'a');
  s.store.rows.clear(); // the org was deleted; its org_keys rows went with it
  s.advance(DEK_CACHE_TTL_MS - 1);
  assert.equal((await s.keys.decryptField(ORG_A, PLACE, blob)).toString(), 'a', 'still cached just before expiry');
  await s.keys.encryptField(ORG_A, PLACE, 'b');
  s.advance(2);
  const gone = (err) => err instanceof CryptoError && err.message === 'no data key for this org';
  await assert.rejects(s.keys.decryptField(ORG_A, PLACE, blob), gone);
  await assert.rejects(s.keys.encryptField(ORG_A, PLACE, 'c'), gone);
});

test('forgetKeys drops an org\'s cached keys and current version at once (after a purge), and only that org\'s', async () => {
  const s = setup();
  await createOrg(s, ORG_A);
  await createOrg(s, ORG_B);
  await s.keys.rotate(ORG_A);
  const a1 = await s.keys.encryptField(ORG_A, PLACE, 'a');
  const b = await s.keys.encryptField(ORG_B, PLACE, 'b');
  await s.keys.decryptField(ORG_A, PLACE, a1);
  for (const k of [...s.store.rows.keys()]) if (k.startsWith(ORG_A)) s.store.rows.delete(k); // the purge shredded A's keys
  s.keys.forgetKeys(ORG_A);
  const gone = (err) => err instanceof CryptoError && err.message === 'no data key for this org';
  await assert.rejects(s.keys.decryptField(ORG_A, PLACE, a1), gone, 'no 10-minute wait');
  await assert.rejects(s.keys.encryptField(ORG_A, PLACE, 'again'), gone, 'the current version is forgotten too');
  const reads = s.store.reads.find + s.store.reads.current;
  assert.equal((await s.keys.decryptField(ORG_B, PLACE, b)).toString(), 'b');
  assert.equal(s.store.reads.find + s.store.reads.current, reads, 'B is still cached');
  assert.throws(() => s.keys.forgetKeys('not-a-uuid'), TypeError);
});

test('the DEK cache can drop one org, including a load in flight', async () => {
  const cache = createDekCache();
  const key = createSecretKey(randomBytes(32));
  await cache.getOrLoad(ORG_A, 1, async () => key);
  await cache.getOrLoad(ORG_A, 2, async () => key);
  await cache.getOrLoad(ORG_B, 1, async () => key);
  let release;
  const inFlight = cache.getOrLoad(ORG_A, 3, () => new Promise((r) => { release = r; }));
  cache.deleteOrg(ORG_A);
  release(key);
  await inFlight;
  assert.equal(cache.size(), 1, 'only B is left; the load in flight was not stored');
});

test('a rotation made by another process is picked up when the current-version entry expires', async () => {
  const s = setup();
  await createOrg(s, ORG_A);
  const other = createOrgKeys({ db: s.db, masterKey: s.master, store: s.store }); // a second app process
  await s.keys.encryptField(ORG_A, PLACE, 'a');
  await other.rotate(ORG_A);
  assert.equal(readKeyVersion(await s.keys.encryptField(ORG_A, PLACE, 'b')), 1, 'still the cached version');
  s.advance(DEK_CACHE_TTL_MS + 1);
  assert.equal(readKeyVersion(await s.keys.encryptField(ORG_A, PLACE, 'c')), 2);
});

test('errors are generic and never include key material', async () => {
  const s = setup();
  await createOrg(s, ORG_A);
  await createOrg(s, ORG_B);
  const blob = await s.keys.encryptField(ORG_A, PLACE, 'top-secret-value');
  const secrets = [s.master.key.export()];
  // Every data key, unwrapped the long way, to search for in the errors.
  for (const orgId of [ORG_A, ORG_B]) {
    secrets.push(unwrapDek(s.master.key, s.store.rows.get(`${orgId}:1`).wrappedDek, orgId, 1).export());
  }
  const forms = (b) => [b.toString('hex'), b.toString('base64'), b.toString('base64url'), b.toString('latin1')];
  const errors = [];
  const capture = async (p) => { try { await p; assert.fail('expected a refusal'); } catch (err) { errors.push(err); } };
  await capture(s.keys.decryptField(ORG_B, PLACE, blob));
  await capture(s.keys.decryptField(ORG_A, { ...PLACE, rowId: OTHER_ROW }, blob));
  const wrongMaster = createOrgKeys({ db: s.db, masterKey: masterKey(), store: s.store });
  await capture(wrongMaster.decryptField(ORG_A, PLACE, blob));
  const wrongKek = createOrgKeys({ db: s.db, masterKey: { ...s.master, kekId: 'kms:other' }, store: s.store });
  await capture(wrongKek.decryptField(ORG_A, PLACE, blob));
  await capture(s.keys.decryptField(randomUUID(), PLACE, blob));
  assert.deepEqual(errors.map((e) => e.message), [
    'decryption failed', 'decryption failed', 'decryption failed',
    'data key wrapped by an unknown master key', 'no data key for this org',
  ]);
  for (const err of errors) {
    assert.ok(err instanceof CryptoError);
    const text = `${err.message}\n${err.stack}\n${inspect(err, { depth: 5, showHidden: true })}`;
    for (const secret of secrets) for (const form of forms(secret)) assert.ok(!text.includes(form), 'no key bytes in the error');
    assert.ok(!text.includes('top-secret-value'));
    assert.equal(err.cause, undefined, 'no inner error carried along');
  }
});

test('with many orgs, no org can decrypt another org\'s field', async () => {
  const s = setup();
  const orgs = Array.from({ length: 12 }, () => randomUUID());
  for (const orgId of orgs) await createOrg(s, orgId);
  await s.keys.rotate(orgs[3]);
  const blobs = new Map();
  for (const orgId of orgs) blobs.set(orgId, await s.keys.encryptField(orgId, PLACE, `secret of ${orgId}`));
  for (const owner of orgs) {
    for (const reader of orgs) {
      const attempt = s.keys.decryptField(reader, PLACE, blobs.get(owner));
      if (reader === owner) assert.equal((await attempt).toString(), `secret of ${owner}`);
      else await assert.rejects(attempt, CryptoError, `${reader} read ${owner}'s field`);
    }
  }
});

test('input is checked at the boundary', async () => {
  const s = setup();
  await createOrg(s, ORG_A);
  await assert.rejects(s.keys.encryptField(ORG_A, PLACE, /** @type {any} */ (42)), TypeError);
  await assert.rejects(s.keys.encryptField(ORG_A, { ...PLACE, column: 'a b' }, 'x'), TypeError);
  await assert.rejects(s.keys.decryptField(ORG_A, PLACE, /** @type {any} */ ('not a buffer')), CryptoError);
  await assert.rejects(s.db.system('crypto', (q) => s.keys.createForOrg(q, 'not an id!')), TypeError);
  assert.throws(() => createOrgKeys({ db: s.db, masterKey: /** @type {any} */ ({ kekId: 'file:v1' }) }), TypeError);
  assert.throws(() => createOrgKeys({ db: /** @type {any} */ ({}), masterKey: s.master }), TypeError);
});
