import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { isSigned, signRelease } from '../src/release-signature.js';
import { createUpdates, isNewer } from '../src/updates.js';

const FILE = Buffer.from('pretend installer '.repeat(500));
const pems = () => { const { publicKey, privateKey } = generateKeyPairSync('ed25519'); return { open: publicKey.export({ type: 'spki', format: 'pem' }), secret: privateKey.export({ type: 'pkcs8', format: 'pem' }) }; };
const KEY = pems();
const signed = (release, key = KEY) => Object.freeze({ ...release, signature: signRelease(release, key.secret) });
const RELEASE = signed({ version: '1.1.0', size: FILE.length, sha256: createHash('sha256').update(FILE).digest('hex') });

async function setup(t, { release = RELEASE, file = FILE, status = 200 } = {}) {
  const dir = path.join(await mkdtemp(path.join(tmpdir(), 'nvr-upd-')), 'updates');
  t.after(() => rm(path.dirname(dir), { recursive: true, force: true }));
  const found = [];
  let quits = 0;
  const updates = createUpdates({
    version: '1.0.0', publicKey: KEY.open, dir, quit: () => { quits += 1; }, onFound: (v) => found.push(v),
    server: { call: async () => ({ status, json: { success: status === 200, data: release } }), download: async () => Readable.from([file.subarray(0, 100), file.subarray(100)]) },
  });
  return { updates, dir, found, quits: () => quits };
}

test('versions are compared by number', () => {
  assert.equal(isNewer('1.10.0', '1.9.9'), true);
  assert.equal(isNewer('1.0.0', '1.0.0'), false);
  assert.equal(isNewer('1.0.9', '1.1.0'), false);
});

test('a newer version is offered once, and nothing is downloaded until asked', async (t) => {
  const w = await setup(t);
  await w.updates.check();
  assert.equal((await w.updates.check()).stage, 'available');
  assert.deepEqual(w.found, ['1.1.0']);
  assert.equal(w.updates.afterExit(), null);
});

test('installing: downloaded, checked, and run only after the app has closed', async (t) => {
  const w = await setup(t);
  assert.equal((await w.updates.install()).stage, 'downloading');
  await w.updates.settled();
  assert.equal(w.quits(), 1);
  assert.deepEqual(await readFile(w.updates.afterExit()), FILE);
});

test('a file that is not the one described is deleted and never run', async (t) => {
  for (const file of [Buffer.from(FILE).fill(65, 0, 1), FILE.subarray(0, 500), Buffer.concat([FILE, FILE])]) {
    const w = await setup(t, { file });
    await w.updates.install();
    await w.updates.settled();
    assert.equal(w.updates.state().stage, 'failed');
    assert.equal(w.updates.afterExit(), null);
    assert.equal(w.quits(), 0);
    if (file.length === FILE.length) assert.deepEqual(await readdir(w.dir), []);
  }
});

test('no offer: the same or an older version, none at all, signed out, or nonsense', async (t) => {
  for (const release of [{ ...RELEASE, version: '1.0.0' }, { ...RELEASE, version: '0.9.0' }, null, { ...RELEASE, sha256: 'x' }, { ...RELEASE, version: '../../x' }]) {
    const w = await setup(t, { release });
    assert.equal((await w.updates.install()).stage, 'none');
  }
  const out = await setup(t, { status: 401 });
  assert.equal((await out.updates.check()).checkedAt, null);
});

test('only our own signature counts: none, another key, or one made for another version or file is ignored', async (t) => {
  const { signature, ...plain } = RELEASE;
  const bad = [plain, { ...plain, signature: 'x' }, { ...plain, signature: 7 }, signed(plain, pems()), { ...RELEASE, version: '9.9.9' },
    { ...RELEASE, sha256: 'a'.repeat(64) }, { ...RELEASE, size: 5 }];
  for (const release of bad) {
    assert.equal(isSigned(release, KEY.open), false);
    const w = await setup(t, { release });
    assert.equal((await w.updates.install()).stage, 'none');
    assert.deepEqual(w.found, []);
  }
  assert.equal(isSigned({ ...plain, signature }, KEY.open), true);
});
