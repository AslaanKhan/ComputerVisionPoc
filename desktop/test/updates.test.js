import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { isSigned, signRelease } from '../src/release-signature.js';
import { signNotes } from '../src/release-notes.js';
import { INSTALLER_ARGS, createUpdates, isNewer } from '../src/updates.js';

const FILE = Buffer.from('pretend installer '.repeat(500));
const pems = () => { const { publicKey, privateKey } = generateKeyPairSync('ed25519'); return { open: publicKey.export({ type: 'spki', format: 'pem' }), secret: privateKey.export({ type: 'pkcs8', format: 'pem' }) }; };
const KEY = pems();
const signed = (release, key = KEY) => Object.freeze({ ...release, signature: signRelease(release, key.secret) });
const RELEASE = signed({ version: '1.1.0', size: FILE.length, sha256: createHash('sha256').update(FILE).digest('hex') });

const memoryOf = (values = {}) => { const kept = new Map(Object.entries(values)); return { get: (k) => kept.get(k), set: (k, v) => kept.set(k, v) }; };

/** mode 'ask' unless said: nothing happens by itself then. */
async function setup(t, { release = RELEASE, file = FILE, status = 200, mode = 'ask', memory = memoryOf({ updateMode: mode }), isNight, version = '1.0.0' } = {}) {
  const dir = path.join(await mkdtemp(path.join(tmpdir(), 'nvr-upd-')), 'updates');
  t.after(() => rm(path.dirname(dir), { recursive: true, force: true }));
  const found = [];
  let quits = 0;
  const updates = createUpdates({
    version, publicKey: KEY.open, dir, quit: () => { quits += 1; }, onFound: (v) => found.push(v), memory, isNight,
    server: { call: async () => ({ status, json: { success: status === 200, data: release } }), download: async () => Readable.from([file.subarray(0, 100), file.subarray(100)]) },
  });
  return { updates, dir, found, memory, quits: () => quits };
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
  assert.deepEqual(w.found, [{ version: '1.1.0', stage: 'available', hasSecurityFix: false }]);
  assert.equal(await w.updates.atExit(), null);
});

test('installing: downloaded, checked, and run only after the app has closed', async (t) => {
  const w = await setup(t);
  assert.equal((await w.updates.install()).stage, 'downloading');
  await w.updates.settled();
  assert.equal(w.quits(), 1);
  const run = await w.updates.atExit();
  assert.deepEqual(await readFile(run.file), FILE);
  assert.deepEqual(run.args, INSTALLER_ARGS, 'and it opens again');
});

test('a file that is not the one described is deleted and never run', async (t) => {
  for (const file of [Buffer.from(FILE).fill(65, 0, 1), FILE.subarray(0, 500), Buffer.concat([FILE, FILE])]) {
    const w = await setup(t, { file });
    await w.updates.install();
    await w.updates.settled();
    assert.equal(w.updates.state().stage, 'failed');
    assert.equal(await w.updates.atExit(), null);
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

test('by itself: downloaded quietly, never closes the app, installed when it is closed', async (t) => {
  const w = await setup(t, { mode: 'close', isNight: () => true });
  assert.equal((await w.updates.check()).stage, 'downloading');
  await w.updates.settled();
  assert.equal(w.updates.state().stage, 'ready');
  assert.deepEqual(w.found.map((f) => f.stage), ['ready']);
  w.updates.nightLook();
  assert.equal(w.quits(), 0, 'the night is only for who chose it');
  const run = await w.updates.atExit();
  assert.equal(run.args.includes('--force-run'), false, 'they closed it, so it stays closed');
  assert.equal(w.memory.get('updateTried'), '1.1.0');
});

test('it is the choice when nothing was chosen, and changing it counts at once', async (t) => {
  const w = await setup(t, { memory: memoryOf() });
  assert.equal(w.updates.state().mode, 'close');
  w.updates.setMode('ask');
  assert.equal((await w.updates.check()).stage, 'available');
  w.updates.setMode('close');
  await w.updates.settled();
  assert.equal(w.updates.state().stage, 'ready');
  w.updates.setMode('ask');
  assert.equal(await w.updates.atExit(), null, 'asked first again: closing installs nothing');
  assert.throws(() => w.updates.setMode('always'), TypeError);
});

test('at night: only on a PC nobody is using, and it opens again', async (t) => {
  let night = false;
  const w = await setup(t, { mode: 'night', isNight: () => night });
  await w.updates.check();
  await w.updates.settled();
  w.updates.nightLook();
  assert.equal(w.quits(), 0);
  night = true;
  w.updates.nightLook();
  assert.equal(w.quits(), 1);
  assert.deepEqual((await w.updates.atExit()).args, INSTALLER_ARGS);
});

test('a version that ran but did not install is said, and not tried again by itself', async (t) => {
  const memory = memoryOf({ updateMode: 'close', updateTried: '1.1.0' });
  const w = await setup(t, { memory });
  const s = await w.updates.check();
  assert.deepEqual([s.stage, s.notInstalled], ['available', '1.1.0']);
  assert.equal(await w.updates.atExit(), null);
  await w.updates.install();
  await w.updates.settled();
  assert.ok(await w.updates.atExit(), 'asked for: tried again');
  const after = await setup(t, { memory, version: '1.1.0' });
  assert.equal(after.updates.state().notInstalled, null);
  assert.equal(memory.get('updateTried'), undefined);
});

test('a file changed while it waited is not run; a release taken back is not installed', async (t) => {
  const w = await setup(t, { mode: 'close' });
  await w.updates.check();
  await w.updates.settled();
  const [name] = await readdir(w.dir);
  await writeFile(path.join(w.dir, name), 'something else');
  assert.equal(await w.updates.atExit(), null);

  let release = RELEASE;
  const back = createUpdates({ version: '1.0.0', publicKey: KEY.open, dir: w.dir, quit() {},
    server: { call: async () => ({ status: 200, json: { data: release } }), download: async () => Readable.from([FILE]) } });
  await back.check();
  await back.settled();
  release = null;
  assert.equal((await back.check()).stage, 'none');
  assert.equal(await back.atExit(), null);
});

test('what is new comes with the offer when we signed it: since this version, security fixes marked', async (t) => {
  const entry = (version, kind) => ({ version, date: '2026-12-24', items: [{ kind, text: `${version} ${kind}` }] });
  const notes = JSON.stringify([entry('1.1.0', 'new'), entry('1.0.5', 'security'), entry('1.0.0', 'fixed'), { version: 'x', items: [] }]);
  const good = { ...RELEASE, notes, notesSignature: signNotes('1.1.0', notes, KEY.secret) };
  const w = await setup(t, { release: good });
  const s = await w.updates.check();
  assert.deepEqual(s.notes.map((n) => n.version), ['1.1.0', '1.0.5']);
  assert.equal(s.hasSecurityFix, true);
  assert.equal(w.found[0].hasSecurityFix, true);
  for (const bad of [{ ...good, notes: notes.replace('1.1.0 new', 'call this number') }, { ...good, notesSignature: signNotes('1.1.0', notes, pems().secret) }, { ...good, notesSignature: undefined }]) {
    const other = await (await setup(t, { release: bad })).updates.check();
    assert.equal(other.stage, 'available', 'the update has its own signature');
    assert.deepEqual(other.notes, []);
  }
});
