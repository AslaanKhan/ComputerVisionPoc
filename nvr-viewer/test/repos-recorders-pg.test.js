// The Postgres recorder repository (src/repos/recorders.pg.js) on PGlite: the shared contract suite,
// then what only Postgres has: org isolation (row-level security and the cache), encrypted secrets,
// the public-id clash retry, the device-ID claim across orgs and the 5-second cache.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRecordersPg, MAX_PUBLIC_ID_TRIES } from '../src/repos/recorders.pg.js';
import { createRecorderCache } from '../src/repos/recorder-cache.js';
import { recordersContract } from './contracts/recorders.contract.js';
import { contractFactory, entitlementsOf, openRepoWorld, withEntitlements } from './helpers/pg-repos.js';

const input = (overrides = {}) => ({
  name: 'Shop', vendor: 'hikvision', host: '10.0.0.2', httpPort: 80, rtspPort: 554, sdkPort: 25001, useHttps: false,
  registrationId: '', username: 'admin', password: 'pw', isupKey: '', ...overrides,
});

/** The repository as the composition root builds it. */
const build = (w, opts = {}) => withEntitlements(createRecordersPg({
  db: w.t.db, system: w.t.systemFor('src/repos/recorders.pg.js'), orgKeys: w.orgKeys, ...opts,
}));

/** The scoped repository plus the system methods: what the contract suite expects. */
const contractRepo = (w, a) => {
  const root = build(w);
  return Object.freeze({ ...root.forScope(w.scopeOf(a.org)), ...root });
};

recordersContract('Postgres', contractFactory((w, a) => contractRepo(w, a)));

async function withWorld(fn) {
  const w = await openRepoWorld();
  try {
    const a = await w.makeOrg('org-a');
    const b = await w.makeOrg('org-b');
    await fn({ w, a, b });
  } finally {
    await w.t.close();
  }
}

test('org A never sees, changes or removes org B\'s recorders, even through the cache', () => withWorld(async ({ w, a, b }) => {
  // Arrange
  const repos = build(w);
  const asA = repos.forScope(w.scopeOf(a.org));
  const asB = repos.forScope(w.scopeOf(b.org));
  const theirs = await asB.add(input({ name: 'Theirs' }));
  assert.equal((await asB.get(theirs.id)).name, 'Theirs', 'now cached');

  // Act / Assert
  assert.equal(await asA.get(theirs.id), null);
  assert.deepEqual([...await asA.list()], []);
  assert.equal(await asA.update(theirs.id, input({ name: 'Taken' })), null);
  assert.equal(await asA.pinTls(theirs.id, 'a'.repeat(64)), null);
  assert.equal(await asA.remove(theirs.id), false);
  assert.equal((await asB.get(theirs.id)).name, 'Theirs');
}));

test('a read-only scope can read but not write', () => withWorld(async ({ w, a }) => {
  const repos = build(w);
  const added = await repos.forScope(w.scopeOf(a.org)).add(input());
  const reader = repos.forScope(w.scopeOf(a.org, { readOnly: true }));
  assert.equal((await reader.get(added.id)).name, 'Shop');
  await assert.rejects(reader.add(input()), /write org/);
  await assert.rejects(reader.remove(added.id), /write org/);
}));

test('the password and the ISUP key are stored encrypted, bound to their row', () => withWorld(async ({ w, a }) => {
  // Arrange
  const repos = build(w).forScope(w.scopeOf(a.org));
  const added = await repos.add(input({ password: 'very-secret-pw' }));
  const other = await repos.add(input({ password: 'other' }));

  // Act
  const row = (await w.t.admin.query('select secret_ciphertext, secret_key_version from app.recorders where public_id = $1', [added.id])).rows[0];
  await w.t.admin.query('update app.recorders set secret_ciphertext = $1 where public_id = $2', [row.secret_ciphertext, other.id]);

  // Assert
  assert.ok(!Buffer.from(row.secret_ciphertext).toString('latin1').includes('very-secret-pw'));
  assert.equal(row.secret_key_version, 1);
  await assert.rejects(build(w).forScope(w.scopeOf(a.org)).get(other.id), /decryption failed/, 'a value copied to another row does not decrypt');
}));

test('a clash with an existing public id is tried again with a new one, at most 5 times', () => withWorld(async ({ w, a }) => {
  // Arrange
  const ids = ['aaaaaaaa', 'aaaaaaaa', 'bbbbbbbb'];
  let asked = 0;
  const repos = build(w, { newPublicId: () => { asked += 1; return ids.shift() ?? 'aaaaaaaa'; } }).forScope(w.scopeOf(a.org));
  await repos.add(input());

  // Act
  const second = await repos.add(input({ name: 'Second' }));
  asked = 0;
  const third = await repos.add(input({ name: 'Third' })).catch((err) => err);

  // Assert
  assert.equal(second.id, 'bbbbbbbb');
  assert.equal(third.code, '23505');
  assert.equal(asked, MAX_PUBLIC_ID_TRIES);
}));

test('a device ID claimed by a recorder of one org cannot be claimed in another', () => withWorld(async ({ w, a, b }) => {
  const repos = build(w);
  const remote = { vendor: 'cpplus', host: '', registrationId: 'REG-1' };
  await repos.forScope(w.scopeOf(a.org)).add(input(remote));
  await assert.rejects(repos.forScope(w.scopeOf(b.org)).add(input(remote)), (err) => err.code === 'DEVICE_TAKEN');
  assert.equal((await repos.byDevice('autoconnect', 'REG-1')).name, 'Shop');
}));

test('get is cached for 5 seconds; a write through this process drops the cache', () => withWorld(async ({ w, a }) => {
  // Arrange
  let clock = Date.now();
  const root = build(w, { now: () => clock });
  const repos = root.forScope(w.scopeOf(a.org));
  const added = await repos.add(input());
  await repos.get(added.id);
  await w.t.admin.query("update app.recorders set name = 'Changed elsewhere' where public_id = $1", [added.id]);

  // Act / Assert
  assert.equal((await repos.get(added.id)).name, 'Shop', 'served from the cache');
  clock += 5_001;
  assert.equal((await repos.get(added.id)).name, 'Changed elsewhere', 'expired');
  await w.t.admin.query("update app.recorders set name = 'Again' where public_id = $1", [added.id]);
  await repos.pinTls(added.id, 'a'.repeat(64));
  assert.equal((await repos.get(added.id)).name, 'Again', 'dropped by the write');
  await w.t.admin.query("update app.recorders set name = 'Moved' where public_id = $1", [added.id]);
  root.dropCache();
  assert.equal((await repos.get(added.id)).name, 'Moved', 'dropped by dropCache (a change made elsewhere, e.g. a transfer)');
}));

test('a record without deviceKind or useHttps, and with unknown fields, is read back exactly', () => withWorld(async ({ w, a }) => {
  const repos = build(w).forScope(w.scopeOf(a.org));
  const { useHttps: _left, ...old } = input({ note: 'kept as it was' });
  const added = await repos.add(old);
  const back = await build(w).forScope(w.scopeOf(a.org)).get(added.id);
  assert.deepEqual({ ...back }, { ...added });
  assert.equal('useHttps' in back, false);
  assert.equal('deviceKind' in back, false);
  assert.equal(back.note, 'kept as it was');
}));

test('certificate changes keep updatedAt and do not bump the org\'s policy version', () => withWorld(async ({ w, a }) => {
  // Arrange
  const repos = build(w).forScope(w.scopeOf(a.org));
  const added = await repos.add(input({ vendor: 'cpplus', host: '', registrationId: 'REG-1' }));
  const version = async () => Number((await w.t.admin.query('select policy_version from app.orgs where id = $1', [a.org])).rows[0].policy_version);
  const before = await version();

  // Act
  await repos.noteWaitingCertificate(added.id, { fingerprint: 'b'.repeat(64), ip: '1.2.3.4', at: 1 });
  const pinned = await repos.pinTls(added.id, 'b'.repeat(64));

  // Assert
  assert.equal(pinned.updatedAt, added.updatedAt);
  assert.equal(await version(), before);
}));

test('adding a recorder past limit.recorders is refused LIMIT_REACHED, and nothing is added', () => withWorld(async ({ w, a, b }) => {
  // Arrange: a plan of 2 recorders; org B's recorders do not count against A
  const repos = build(w).forScope(w.scopeOf(a.org), { entitlements: entitlementsOf({ 'limit.recorders': 2 }) });
  await build(w).forScope(w.scopeOf(b.org)).add(input({ name: 'Theirs' }));
  await repos.add(input({ name: 'One' }));
  await repos.add(input({ name: 'Two' }));

  // Act
  const err = await repos.add(input({ name: 'Three' })).catch((e) => e);

  // Assert
  assert.equal(err.code, 'LIMIT_REACHED');
  assert.equal(err.status, 409);
  assert.deepEqual({ ...err.details }, { limit: 2, used: 2 });
  assert.deepEqual((await repos.list()).map((r) => r.name), ['One', 'Two']);
}));

test('a missing or switched-off limit.recorders refuses; entitlements given to add() win over the scope\'s', () => withWorld(async ({ w, a }) => {
  const root = createRecordersPg({ db: w.t.db, system: w.t.systemFor('src/repos/recorders.pg.js'), orgKeys: w.orgKeys });
  await assert.rejects(root.forScope(w.scopeOf(a.org)).add(input()), /entitlements/, 'no entitlements at all is a programming error');
  const none = root.forScope(w.scopeOf(a.org), { entitlements: entitlementsOf({}) });
  await assert.rejects(none.add(input()), (err) => err.code === 'LIMIT_REACHED' && err.details.limit === 0);
  const added = await none.add(input(), { entitlements: entitlementsOf({ 'limit.recorders': null }) });
  assert.equal(added.name, 'Shop', 'unlimited');
}));

test('the cache keeps nothing read before a write cleared it', () => {
  // Arrange: a read starts, a write clears the cache, then the read finishes with the old row
  const cache = createRecorderCache({ now: () => 0 });
  const readIn = cache.generation();
  cache.clear();

  // Act
  cache.set('org-a', { id: 'ab12cd34', name: 'Old' }, readIn);

  // Assert
  assert.equal(cache.get('ab12cd34', ['org-a']), undefined);
  cache.set('org-a', { id: 'ab12cd34', name: 'New' }, cache.generation());
  assert.equal(cache.get('ab12cd34', ['org-a']).name, 'New');
});
