import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createStateFile, readEngineKey } from '../src/state-file.js';
import { readServerConfig } from '../src/server-config.js';
import { cleanPlaces, pagePath } from '../src/shell/window-places.js';
import { contentPolicy } from '../src/shell/pages.js';
import { createDesktopApi } from '../src/desktop-api.js';
import { isRefreshKey } from '../src/shell/windows.js';
import { createLogFile } from '../src/log-file.js';
import { L2, S2, startWorld } from './helpers/world.js';

const folder = (t) => { const dir = mkdtempSync(path.join(tmpdir(), 'nvr-desk-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
/** Stands in for Windows' own encryption; `lost` is what a password reset does. */
const cipher = (key = 7, lost = false) => ({
  encryptString: (text) => Buffer.from([...Buffer.from(text)].map((b) => b ^ key)),
  decryptString: (data) => { if (lost) throw new Error('cannot decrypt'); return Buffer.from([...data].map((b) => b ^ key)).toString(); },
});

test('what is remembered is encrypted, survives a restart, and an unreadable file is kept aside', (t) => {
  const dir = folder(t);
  const file = path.join(dir, 'deep', 'state.bin');
  createStateFile({ file, cipher: cipher() }).set('cookies', { a: 'session-value' });
  assert.doesNotMatch(readFileSync(file, 'latin1'), /session-value/);
  const again = createStateFile({ file, cipher: cipher() });
  assert.deepEqual(again.get('cookies'), { a: 'session-value' });
  again.set('cookies', undefined);
  assert.equal(createStateFile({ file, cipher: cipher() }).get('cookies'), undefined);
  assert.equal(createStateFile({ file, cipher: cipher(7, true) }).get('x'), undefined);
  assert.ok(readdirSync(path.dirname(file)).some((f) => f.includes('unreadable')));
});

test('the recorder key is made once; when Windows cannot open it the old file is kept', (t) => {
  const file = path.join(folder(t), 'key.bin');
  let made = 0;
  const makeKey = () => { made += 1; return `key-${made}`; };
  assert.deepEqual(readEngineKey({ file, cipher: cipher(), makeKey }), { key: 'key-1', isNew: true });
  assert.deepEqual(readEngineKey({ file, cipher: cipher(), makeKey }), { key: 'key-1', isNew: false });
  assert.deepEqual(readEngineKey({ file, cipher: cipher(7, true), makeKey }), { key: 'key-2', isNew: true });
  assert.equal(readdirSync(path.dirname(file)).length, 2);
});

test('the server setting must be https, with a certificate and never a private key', (t) => {
  const file = path.join(folder(t), 'server.json');
  const read = (value) => { writeFileSync(file, JSON.stringify(value)); return readServerConfig(file); };
  assert.equal(read({ url: 'https://example.test/nvr' }).url, 'https://example.test/nvr/');
  assert.throws(() => read({ url: 'http://example.test/' }), /https/);
  assert.throws(() => read({ url: 'https://example.test/', caPem: 'x' }), /certificate/);
  assert.throws(() => read({ url: 'https://example.test/', caPem: '-----BEGIN CERTIFICATE-----\n-----BEGIN PRIVATE KEY-----' }), /private key/);
  assert.throws(() => readServerConfig(path.join(path.dirname(file), 'none.json')), /no server set/);
});

const HERE = 'http://127.0.0.1:5000';
test('only the app\'s own pages are opened again, never a one-time link', () => {
  assert.equal(pagePath(`${HERE}/popout.html?cam=aaaaaaaa:1`, HERE), '/popout.html?cam=aaaaaaaa:1');
  assert.equal(pagePath(`${HERE}/#/live`, HERE), '/#/live');
  assert.equal(pagePath(`${HERE}/#/setup?token=abc`, HERE), '/');
  for (const url of ['https://evil.example/', 'file:///c:/x', 'javascript:alert(1)', `${HERE}/api/nvrs`]) assert.equal(pagePath(url, HERE), '');
});

test('windows come back where they were; one on a screen that is gone gets the usual place', () => {
  const screens = [{ x: 0, y: 0, width: 1920, height: 1040 }];
  const size = { width: 800, height: 600 };
  const got = cleanPlaces([
    { path: '/popout.html?view=v1', main: false, bounds: { x: 2500, y: 10, ...size } },
    { path: '/#/live', main: true, bounds: { x: 50, y: 60, ...size }, isMaximized: true },
    { path: 'https://evil.example/', main: false, bounds: { x: 1, y: 1, ...size } },
  ], screens, HERE);
  assert.deepEqual(got.map((p) => [p.path, p.main, p.bounds?.x ?? null, p.isMaximized]), [['/#/live', true, 50, true], ['/popout.html?view=v1', false, null, false]]);
  assert.deepEqual(cleanPlaces('nonsense', screens, HERE).map((p) => p.path), ['/']);
});

test('the page policy allows only the scripts in our own pages', () => {
  const code = 'document.title=1';
  const policy = contentPolicy([`<script>${code}</script><script type="module" src="js/app.js"></script>`]);
  assert.ok(policy.includes(`script-src 'self' 'sha256-${createHash('sha256').update(code).digest('base64')}'`));
  assert.doesNotMatch(policy, /unsafe-eval|https:/);
});

test('the app\'s settings: seen without recorders before signing in, changed only after', async (t) => {
  let on = false;
  const api = createDesktopApi({ info: () => ({ version: '1' }), engineState: () => ({ running: true, reason: '' }), login: { get: () => on, set: (v) => { on = v; } }, openWindow: () => {} });
  const w = await startWorld(t);
  const ask = (method, name, { signedIn = true, body = {} } = {}) => api({ req: { method }, url: new URL(`http://x/api/desktop/${name}`), gateway: w.gateway, signedIn, body: async () => body });
  assert.deepEqual((await ask('GET', 'state', { signedIn: false })).json.data.recorders, []);
  const { recorders } = (await ask('GET', 'state')).json.data;
  assert.equal(recorders.find((r) => r.id === L2).serverId, S2);
  assert.equal((await ask('PUT', 'settings', { signedIn: false, body: { startWithWindows: true } })).status, 401);
  assert.equal((await ask('PUT', 'settings', { body: { startWithWindows: 'yes' } })).status, 400);
  assert.equal((await ask('PUT', 'settings', { body: { startWithWindows: true } })).json.data.startWithWindows, true);
  assert.equal(await ask('GET', 'nothing'), null);
});

test('the log starts a new file when it is full', (t) => {
  const file = path.join(folder(t), 'app.log');
  const log = createLogFile(file, { maxBytes: 50 });
  for (let i = 0; i < 4; i += 1) log.info('x'.repeat(40));
  assert.deepEqual(readdirSync(path.dirname(file)).sort(), ['app.log', 'app.log.1']);
});

test('searching this network goes to the engine, only for someone signed in', async () => {
  const asked = [];
  const api = createDesktopApi({ info: () => ({}), engineState: () => ({ running: true, reason: '' }), login: { get: () => false, set() {} }, openWindow() {} });
  const fail = (status) => ({ status });
  const ctx = (signedIn, engine) => ({ req: { method: 'POST' }, url: new URL('http://x/api/desktop/search'), signedIn, body: async () => ({ ranges: ['192.168.3.x'] }), gateway: { ok: (d) => ({ status: 200, json: d }), fail, pairing: {}, engine: () => engine } });
  const engine = { call: async (...a) => { asked.push(a); return { status: 200 }; } };
  assert.equal((await api(ctx(false, engine))).status, 401);
  assert.equal((await api(ctx(true, null))).status, 503);
  assert.equal((await api(ctx(true, engine))).status, 200);
  assert.deepEqual(asked, [['POST', '/api/local-search', { body: { ranges: ['192.168.3.x'] } }]]);
});

test('a file that is locked for a moment does not stop the app, and is written a little later', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nvr-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state.bin');
  mkdirSync(`${file}.new`); // writing fails as with a locked file
  const said = [];
  const state = createStateFile({ file, cipher: cipher(), retryMs: 10, logger: { warn: (text) => said.push(text) } });
  state.set('a', 1);
  assert.equal(state.get('a'), 1);
  assert.equal(said.length >= 1, true);
  rmdirSync(`${file}.new`);
  await new Promise((r) => { setTimeout(r, 80); });
  assert.equal(createStateFile({ file, cipher: cipher() }).get('a'), 1);
});

test('the refresh keys of a browser work, and nothing near them does', () => {
  const key = (k, more = {}) => isRefreshKey({ type: 'keyDown', key: k, control: false, shift: false, alt: false, meta: false, ...more });
  assert.deepEqual([key('F5'), key('F5', { control: true }), key('R', { control: true, shift: true })], [true, true, true]);
  assert.deepEqual([key('r'), key('R', { shift: true }), key('F5', { alt: true }), isRefreshKey({ type: 'keyUp', key: 'F5' })], [false, false, false, false]);
});
