// Envelope encryption (spec §3.10): the master key file, data keys wrapped by it, AES-256-GCM with
// AAD in the versioned format 0x01 | key version (u32) | iv (12) | tag (16) | ciphertext, and the
// 10-minute cache of unwrapped data keys.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { randomBytes, createSecretKey } from 'node:crypto';
import { loadMasterKey } from '../src/crypto/master-key.js';
import {
  encrypt, decrypt, readKeyVersion, fieldAad, dekAad, generateDek, wrapDek, unwrapDek, CryptoError, FORMAT_VERSION,
} from '../src/crypto/envelope.js';
import { createDekCache, DEK_CACHE_TTL_MS } from '../src/crypto/dek-cache.js';

const ORG = '0190f0c0-0000-7000-8000-00000000000a';
const OTHER_ORG = '0190f0c0-0000-7000-8000-00000000000b';
const ROW = '0190f0c0-0000-7000-8000-0000000000aa';
const OTHER_ROW = '0190f0c0-0000-7000-8000-0000000000bb';
const key = () => createSecretKey(randomBytes(32));
const isDecryptFailure = (err) => err instanceof CryptoError && err.message === 'decryption failed';

test('round trip: what is encrypted for a place decrypts there', () => {
  const k = key();
  const aad = fieldAad(ORG, 'recorders', ROW, 'password');
  const blob = encrypt(k, 7, Buffer.from('hunter2-recorder'), aad);
  assert.equal(blob[0], FORMAT_VERSION);
  assert.equal(blob.length, 1 + 4 + 12 + 16 + 'hunter2-recorder'.length);
  assert.equal(readKeyVersion(blob), 7);
  assert.equal(decrypt(k, blob, aad).toString(), 'hunter2-recorder');
  assert.equal(decrypt((v) => (v === 7 ? k : null), blob, aad).toString(), 'hunter2-recorder');
  assert.notDeepEqual(encrypt(k, 7, Buffer.from('same'), aad), encrypt(k, 7, Buffer.from('same'), aad), 'fresh iv each time');
});

test('a wrong AAD fails: a value copied to another row, column, table or org does not decrypt', () => {
  const k = key();
  const blob = encrypt(k, 1, Buffer.from('secret'), fieldAad(ORG, 'recorders', ROW, 'password'));
  for (const aad of [fieldAad(ORG, 'recorders', OTHER_ROW, 'password'), fieldAad(OTHER_ORG, 'recorders', ROW, 'password'),
    fieldAad(ORG, 'recorders', ROW, 'username'), fieldAad(ORG, 'cameras', ROW, 'password')]) {
    assert.throws(() => decrypt(k, blob, aad), isDecryptFailure);
  }
});

test('a tampered tag, ciphertext, iv or key version fails; so does the wrong key', () => {
  const k = key();
  const aad = fieldAad(ORG, 'recorders', ROW, 'password');
  const blob = encrypt(k, 1, Buffer.from('secret value'), aad);
  for (const offset of [1 + 4 + 12, blob.length - 1, 1 + 4, 4]) { // tag, ciphertext, iv, key version
    const bad = Buffer.from(blob);
    bad[offset] ^= 0x01;
    assert.throws(() => decrypt(() => k, bad, aad), isDecryptFailure, `byte ${offset}`);
  }
  assert.throws(() => decrypt(key(), blob, aad), isDecryptFailure);
});

test('an unknown format version or a truncated value is refused before decrypting', () => {
  const k = key();
  const aad = fieldAad(ORG, 'recorders', ROW, 'password');
  const blob = encrypt(k, 1, Buffer.from('x'), aad);
  const v2 = Buffer.from(blob); v2[0] = 0x02;
  assert.throws(() => decrypt(k, v2, aad), (err) => err instanceof CryptoError && /unsupported ciphertext format 2/.test(err.message));
  assert.throws(() => decrypt(k, blob.subarray(0, 32), aad), (err) => err instanceof CryptoError && /too short/.test(err.message));
  assert.throws(() => decrypt(() => null, blob, aad), (err) => err instanceof CryptoError && /no key for version 1/.test(err.message));
});

test('encrypt checks its inputs', () => {
  assert.throws(() => encrypt(key(), 1, Buffer.from('x'), ''), TypeError);
  assert.throws(() => encrypt(key(), -1, Buffer.from('x'), 'a'), TypeError);
  assert.throws(() => encrypt(key(), 2 ** 32, Buffer.from('x'), 'a'), TypeError);
  assert.throws(() => encrypt(createSecretKey(randomBytes(16)), 1, Buffer.from('x'), 'a'), TypeError);
  assert.throws(() => fieldAad(ORG, 'rec:orders', ROW, 'password'), TypeError);
  assert.throws(() => fieldAad('', 'recorders', ROW, 'password'), TypeError);
});

test('AADs have a domain prefix, so a field AAD can never equal a data-key AAD', () => {
  assert.equal(fieldAad(ORG, 'recorders', ROW, 'password'), `nvr:field:${ORG}:recorders:${ROW}:password`);
  assert.equal(dekAad(ORG, 1), `nvr:dek:${ORG}:v1`);
  // The collision the M0 review found: fieldAad('org', id, 'v1') used to equal dekAad(id, 1).
  assert.notEqual(fieldAad(ORG, 'org', ORG, 'v1'), dekAad(ORG, 1));
  assert.notEqual(fieldAad('dek', ORG, 'v1', 'x'), dekAad(ORG, 1));
  assert.ok(!fieldAad(ORG, 'dek', ORG, 'v1').startsWith('nvr:dek:'));
});

test('bytea values from PGlite (a Uint8Array, not a Buffer) decrypt and unwrap', () => {
  const k = key();
  const aad = fieldAad(ORG, 'recorders', ROW, 'password');
  const blob = encrypt(k, 3, Buffer.from('secret'), aad);
  const fromPglite = new Uint8Array([0xff, ...blob]).subarray(1); // a view with a non-zero offset
  assert.ok(!Buffer.isBuffer(fromPglite));
  assert.equal(readKeyVersion(fromPglite), 3);
  assert.equal(decrypt(k, fromPglite, aad).toString(), 'secret');
  const master = key();
  const dek = generateDek();
  const wrapped = new Uint8Array(wrapDek(master, 1, dek, ORG, 1));
  assert.ok(unwrapDek(master, wrapped, ORG, 1).equals(dek));
  assert.throws(() => readKeyVersion(/** @type {any} */ ('not bytes')), CryptoError);
});

test('a data key wrapped for one org and version unwraps only there', () => {
  const master = key();
  const dek = generateDek();
  const wrapped = wrapDek(master, 1, dek, ORG, 3);
  const back = unwrapDek(master, wrapped, ORG, 3);
  assert.ok(back.equals(dek));
  assert.throws(() => unwrapDek(master, wrapped, OTHER_ORG, 3), isDecryptFailure);
  assert.throws(() => unwrapDek(master, wrapped, ORG, 4), isDecryptFailure);
  assert.throws(() => unwrapDek(key(), wrapped, ORG, 3), isDecryptFailure);
  assert.doesNotMatch(inspect(back), /[0-9a-f]{32}/i, 'a key object never prints its bytes');
});

test('master key file: 32 bytes in base64; anything else is refused without echoing the content', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nvr-master-key-'));
  try {
    const raw = randomBytes(32);
    const good = path.join(dir, 'good');
    await writeFile(good, `${raw.toString('base64')}\n`);
    await chmod(good, 0o600);
    const loaded = await loadMasterKey(good, { platform: 'win32' });
    assert.equal(loaded.kekId, 'file:v1');
    assert.ok(createSecretKey(raw).equals(loaded.key));

    for (const [name, content] of [['short', randomBytes(31).toString('base64')], ['long', randomBytes(33).toString('base64')],
      ['notb64', `!!${raw.toString('hex')}`], ['empty', '']]) {
      const file = path.join(dir, name);
      await writeFile(file, content);
      await assert.rejects(loadMasterKey(file, { platform: 'win32' }),
        (err) => /must hold 32 random bytes in base64/.test(err.message) && (!content || !err.message.includes(content)), name);
    }
    await assert.rejects(loadMasterKey(path.join(dir, 'missing')), /cannot read the master key file/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('master key file: group or other access is refused on Linux (the check is skipped on Windows)', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nvr-master-key-'));
  try {
    const file = path.join(dir, 'key');
    await writeFile(file, randomBytes(32).toString('base64'));
    await chmod(file, 0o644);
    await assert.rejects(loadMasterKey(file, { platform: 'linux' }), /mode 0600/);
    if (process.platform !== 'win32') {
      await chmod(file, 0o600);
      assert.equal((await loadMasterKey(file, { platform: 'linux' })).kekId, 'file:v1');
    }
    assert.equal((await loadMasterKey(file, { platform: 'win32' })).kekId, 'file:v1');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('DEK cache: keeps an unwrapped key for 10 minutes, then loads it again', async () => {
  assert.equal(DEK_CACHE_TTL_MS, 10 * 60_000);
  let now = 0; let loads = 0;
  const cache = createDekCache({ now: () => now });
  const load = async () => { loads += 1; return key(); };
  const first = await cache.getOrLoad(ORG, 1, load);
  assert.equal(await cache.getOrLoad(ORG, 1, load), first);
  now += DEK_CACHE_TTL_MS - 1;
  assert.equal(await cache.getOrLoad(ORG, 1, load), first);
  now += 1;
  assert.notEqual(await cache.getOrLoad(ORG, 1, load), first);
  assert.equal(loads, 2);
  await cache.getOrLoad(ORG, 2, load);
  assert.equal(loads, 3, 'each version is its own entry');
});

test('DEK cache: concurrent misses load once; a failed load is not cached; size is bounded', async () => {
  let loads = 0;
  const cache = createDekCache({ maxEntries: 2 });
  const slow = async () => { loads += 1; await new Promise((r) => setTimeout(r, 5)); return key(); };
  const [a, b] = await Promise.all([cache.getOrLoad(ORG, 1, slow), cache.getOrLoad(ORG, 1, slow)]);
  assert.equal(a, b);
  assert.equal(loads, 1);
  await assert.rejects(cache.getOrLoad(OTHER_ORG, 1, async () => { throw new Error('db down'); }), /db down/);
  await cache.getOrLoad(OTHER_ORG, 1, slow);
  assert.equal(loads, 2, 'the failure was not cached');
  await cache.getOrLoad(ORG, 2, slow);
  assert.equal(cache.size(), 2);
  await cache.getOrLoad(ORG, 1, slow);
  assert.equal(loads, 4, 'the oldest entry was evicted');
  cache.delete(ORG, 1);
  cache.clear();
  assert.equal(cache.size(), 0);
});

/** A loader that waits until release() is called, so a delete can land while it is in flight. */
function slowLoader() {
  let release;
  const gate = new Promise((r) => { release = r; });
  let loads = 0;
  return { load: async () => { loads += 1; await gate; return key(); }, release: () => release(), loads: () => loads };
}

for (const how of ['delete', 'clear']) {
  test(`DEK cache: a ${how}() during an in-flight load is not undone by that load (crypto-shredding)`, async () => {
    const cache = createDekCache();
    const slow = slowLoader();
    const inFlight = cache.getOrLoad(ORG, 1, slow.load);
    if (how === 'delete') cache.delete(ORG, 1); else cache.clear();
    slow.release();
    await inFlight; // the caller that asked before the delete still gets its answer
    assert.equal(cache.size(), 0, 'the late result was not stored');
    const fresh = slowLoader();
    fresh.release();
    await cache.getOrLoad(ORG, 1, fresh.load);
    assert.equal(fresh.loads(), 1, 'the next caller loads again');
  });
}

test('DEK cache: a call after delete() does not join the load that started before it', async () => {
  const cache = createDekCache();
  const old = slowLoader();
  const before = cache.getOrLoad(ORG, 1, old.load);
  cache.delete(ORG, 1);
  const fresh = slowLoader();
  const after = cache.getOrLoad(ORG, 1, fresh.load);
  fresh.release();
  await after;
  assert.equal(fresh.loads(), 1);
  old.release();
  await before;
  assert.equal(cache.size(), 1, 'only the fresh load is stored');
  assert.equal(await cache.getOrLoad(ORG, 1, async () => assert.fail('cached')), await after);
});
