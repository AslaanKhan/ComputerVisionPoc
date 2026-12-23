// A refused login is not repeated by checks that run by themselves (it would lock the recorder's user), and
// a password this PC can no longer read is never sent as an empty one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { authPauseMs } from '../src/auth-pause.js';
import { createCpplusManager } from '../src/cpplus/manager.js';
import { createJsonSeal } from '../src/crypto/json-seal.js';
import { createIsapiClient } from '../src/isapi/client.js';
import { buildRtspUrl, createNvrService } from '../src/nvr-service.js';
import { createRecordersJson } from '../src/repos/recorders.json.js';
import { createSettingsBackupsJson } from '../src/repos/settings-backups.json.js';
import { startMockRecorder } from './helpers/cpplus-mock.js';

const MIN = 60_000;
const quiet = { info() {}, warn() {}, error() {} };
const key = () => createJsonSeal(randomBytes(32).toString('base64'));
async function folder(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'nvr-refused-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('the pause grows with each refusal, up to half an hour', () => {
  assert.deepEqual([1, 2, 3, 4, 9].map((n) => authPauseMs(n) / MIN), [1, 5, 25, 30, 30]);
});

test('CP Plus: a refused login is asked again only after the pause, or when the recorder was edited', async (t) => {
  const mock = await startMockRecorder({ refuseLogin: true });
  let time = 0;
  const manager = createCpplusManager({ timeoutMs: 3000, logger: quiet, now: () => time });
  t.after(async () => { manager.stop(); await mock.close(); });
  const nvr = { id: 'c0ffee01', updatedAt: 't1', host: '127.0.0.1', sdkPort: mock.port, username: 'u', password: 'wrong' };
  const ask = (record = nvr) => assert.rejects(manager.acquire(record), { code: 'AUTH_FAILED' });
  for (let i = 0; i < 5; i += 1) await ask();
  assert.equal(mock.logins(), 1);
  time = MIN; await ask(); await ask();
  assert.equal(mock.logins(), 2);
  time = 3 * MIN; await ask();
  assert.equal(mock.logins(), 2, 'now five minutes');
  await ask({ ...nvr, updatedAt: 't2' });
  assert.equal(mock.logins(), 3, 'a new password is tried at once');
});

test('Hikvision: refusals in a row pause for longer each time', async () => {
  let time = 0;
  let sent = 0;
  const request = async ({ headers }) => { if (headers.Authorization) sent += 1; return { status: 401, headers: {}, rawHeaders: ['WWW-Authenticate', `Digest realm="x", nonce="n${sent}", qop="auth"`], body: Buffer.alloc(0) }; };
  const client = createIsapiClient({ host: '192.0.2.1', httpPort: 80, useHttps: false, username: 'u', password: 'wrong', request, now: () => time });
  const ask = () => assert.rejects(client.get('/x'), { code: 'AUTH_FAILED' });
  await ask();
  time = MIN; await ask();
  const after = sent;
  time = 3 * MIN; await ask();
  assert.equal(sent, after);
  time = 7 * MIN; await ask();
  assert.ok(sent > after);
});

test('a lost key: the recorders stay, need their password again, and nothing signs in without it', async (t) => {
  const dir = await folder(t);
  const file = path.join(dir, 'nvrs.json');
  const input = { name: 'Shed', vendor: 'cpplus', host: '127.0.0.1', username: 'u', password: 'made-up', isupKey: '' };
  const { id } = await (await createRecordersJson(file, { seal: key() })).add(input);
  const before = await readFile(file, 'utf8');

  const seal = key();
  const repo = await createRecordersJson(file, { seal });
  const nvr = repo.get(id);
  assert.deepEqual([nvr.name, nvr.password, nvr.needsPassword], ['Shed', '', true]);
  const copy = (await readdir(dir)).find((name) => name.includes('unreadable'));
  assert.equal(await readFile(path.join(dir, copy), 'utf8'), before, 'the old file is kept');

  const service = createNvrService({ cpplus: { registeredSession: () => null, acquire: () => assert.fail('must not sign in') } });
  await assert.rejects(service.checkHealth(nvr), { code: 'AUTH_FAILED', message: /type it again/ });
  await assert.rejects(service.checkHealth({ ...nvr, vendor: 'hikvision' }), { code: 'AUTH_FAILED' });
  assert.throws(() => buildRtspUrl(nvr, '101'), { code: 'AUTH_FAILED' });

  await repo.update(id, { ...input, password: 'new' });
  assert.equal(repo.get(id).needsPassword, undefined);
  assert.equal((await createRecordersJson(file, { seal })).get(id).password, 'new');
});

test('a lost key: settings backups that no longer open count as none', async (t) => {
  const dir = await folder(t);
  await createSettingsBackupsJson(dir, { seal: key() }).saveChange('aaaa1111', { id: 'x'.repeat(8) });
  const backups = createSettingsBackupsJson(dir, { seal: key() });
  assert.deepEqual(await backups.changes('aaaa1111'), []);
  await backups.saveChange('aaaa1111', { id: 'y'.repeat(8) });
  assert.equal((await backups.changes('aaaa1111')).length, 1);
});
