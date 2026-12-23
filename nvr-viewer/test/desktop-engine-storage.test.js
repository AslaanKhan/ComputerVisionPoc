// What the desktop app's engine needs from the shared code: recorder passwords and settings backups
// encrypted in the files, no passwords in go2rtc's config, its own ports, and a lock for this computer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createJsonSeal, NO_SEAL } from '../src/crypto/json-seal.js';
import { createRecordersJson } from '../src/repos/recorders.json.js';
import { createSettingsBackupsJson } from '../src/repos/settings-backups.json.js';
import { buildGo2rtcConfig, createMediaServer } from '../src/media/go2rtc.js';
import { readRtspPort } from '../src/media/rtsp-port.js';
import { createProxyGuard, readProxySettings } from '../src/web/guard.js';

const tempDir = () => mkdtemp(path.join(tmpdir(), 'desktop-engine-'));
const newKey = () => randomBytes(32).toString('base64');
const RECORDER = Object.freeze({ name: 'Office', host: '192.168.1.9', username: 'admin', password: 'made-up-Pass1', isupKey: 'made-up-key9', registrationId: '' });

test('with a key, recorder passwords are encrypted in the file and read back', async () => {
  const file = path.join(await tempDir(), 'nvrs.json');
  const seal = createJsonSeal(newKey());
  const added = await (await createRecordersJson(file, { seal })).add(RECORDER);
  const onDisk = await readFile(file, 'utf8');
  assert.doesNotMatch(onDisk, /made-up/);
  assert.match(onDisk, /192\.168\.1\.9/);
  const reopened = (await createRecordersJson(file, { seal })).get(added.id);
  assert.equal(reopened.password, RECORDER.password);
  assert.equal(reopened.isupKey, RECORDER.isupKey);
});

test('another key, or no key, does not open the file', async () => {
  const file = path.join(await tempDir(), 'nvrs.json');
  await (await createRecordersJson(file, { seal: createJsonSeal(newKey()) })).add(RECORDER);
  await assert.rejects(createRecordersJson(file), /NVR_APP_JSON_KEY/);
  const [other] = (await createRecordersJson(file, { seal: createJsonSeal(newKey()) })).list();
  assert.deepEqual([other.password, other.isupKey, other.needsPassword], ['', '', true]);
});

test('a password moved to another recorder in the file does not open', () => {
  const seal = createJsonSeal(newKey());
  assert.throws(() => seal.open(seal.seal('x', 'recorder:a:password'), 'recorder:b:password'), /decryption failed/);
});

test('without a key nothing changes: the file holds what it always held', async () => {
  const file = path.join(await tempDir(), 'nvrs.json');
  await (await createRecordersJson(file)).add(RECORDER);
  assert.match(await readFile(file, 'utf8'), /made-up-Pass1/);
  assert.equal(createJsonSeal(undefined), NO_SEAL);
  assert.throws(() => createJsonSeal('c2hvcnQ='), /32 bytes/);
});

test('settings backups are encrypted whole and still update, list and open', async () => {
  const dir = await tempDir();
  const backups = createSettingsBackupsJson(dir, { seal: createJsonSeal(newKey()) });
  const id = 'abc123-00ff00ff';
  await backups.saveChange('ab12cd34', { id, before: { Password: 'made-up-mail' }, status: 'writing' });
  await backups.updateChange('ab12cd34', id, (r) => ({ ...r, status: 'applied' }));
  await backups.saveSnapshot('ab12cd34', { id, items: [{ doc: 'made-up-doc' }] });
  for (const file of ['changes.json', path.join('snapshots', `${id}.json`)]) {
    assert.doesNotMatch(await readFile(path.join(dir, 'ab12cd34', file), 'utf8'), /made-up|applied/);
  }
  assert.equal((await backups.change('ab12cd34', id)).status, 'applied');
  assert.deepEqual(await backups.snapshots('ab12cd34'), [{ id, parts: 1 }]);
  assert.equal((await backups.snapshot('ab12cd34', id)).items[0].doc, 'made-up-doc');
});

const fakeChild = () => Object.assign(new EventEmitter(), { pid: 4321, stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });

test('streamsOnDisk off: the config is read-only, and a stream added but not saved counts as added', async () => {
  const dir = await tempDir();
  const binPath = path.join(dir, 'go2rtc.exe');
  const configPath = path.join(dir, 'go2rtc.yaml');
  await writeFile(binPath, '');
  await writeFile(configPath, 'streams:\n  old: rtsp://admin:made-up@x\n');
  await chmod(configPath, 0o400); // left from the last run
  let up = false;
  let known = true;
  const media = createMediaServer({
    binPath, configPath, apiUrl: 'http://127.0.0.1:1', logger: { info() {}, warn() {}, error() {} }, streamsOnDisk: false,
    spawnFn: () => { up = true; return fakeChild(); },
    request: async ({ method = 'GET', url }) => {
      if (!up) throw new Error('down');
      if (method === 'PUT') return { status: 400 };
      return { status: url.includes('/streams') && !known ? 404 : 200 };
    },
  });
  assert.equal((await media.start()).running, true);
  assert.equal(media.pid(), 4321);
  assert.doesNotMatch(await readFile(configPath, 'utf8'), /made-up/);
  assert.equal((await stat(configPath)).mode & 0o222, 0, 'nobody may write it');
  assert.equal(await media.registerStream('a', 'rtsp://x'), true);
  known = false;
  assert.equal(await media.registerStream('a', 'rtsp://x'), false, 'go2rtc really refused it');
  assert.deepEqual((await readdir(dir)).sort(), ['go2rtc.exe', 'go2rtc.yaml']);
});

test('the RTSP port can be moved; anything unusable keeps 8554', () => {
  assert.match(buildGo2rtcConfig('127.0.0.1:1', { username: 'u', password: 'p' }, { rtspPort: 9555 }), /rtsp:\n {2}listen: "127\.0\.0\.1:9555"/);
  assert.equal(readRtspPort('9555'), 9555);
  for (const bad of [undefined, '', '0', '99999', 'x', '-1']) assert.equal(readRtspPort(bad), 8554);
});

test('strict proxy trust: even this computer needs the secret', () => {
  const secret = 'made-up-secret-0123456789';
  const from = (headers) => ({ headers, socket: { remoteAddress: '127.0.0.1' } });
  const settings = readProxySettings({ NVR_APP_TRUST_PROXY: '1', NVR_APP_PROXY_SECRET: secret, NVR_APP_PROXY_STRICT: '1' });
  assert.equal(settings.strict, true);
  const strict = createProxyGuard(settings);
  assert.equal(strict.check(from({})).code, 'PROXY_REQUIRED');
  assert.equal(strict.check(from({ 'x-nvr-proxy-secret': secret })), null);
  const usual = createProxyGuard(readProxySettings({ NVR_APP_TRUST_PROXY: '1', NVR_APP_PROXY_SECRET: secret }));
  assert.equal(usual.check(from({})), null, 'the server\'s own health check still comes in');
});
