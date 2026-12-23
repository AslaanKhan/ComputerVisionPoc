// What the web server gives the desktop app: its installer, and the switch that hides adding by address.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDesktopRelease } from '../src/desktop-release.js';
import { createApp } from '../src/app.js';

const INSTALLER = Buffer.from('made-up installer');
const RELEASE = Object.freeze({ version: '1.2.3', file: 'NVR-Viewer-Setup-1.2.3.exe', size: INSTALLER.length, sha256: createHash('sha256').update(INSTALLER).digest('hex') });

async function folder(t, release = RELEASE) {
  const dir = await mkdtemp(path.join(tmpdir(), 'nvr-release-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, RELEASE.file), INSTALLER);
  await writeFile(path.join(dir, 'release.json'), JSON.stringify(release));
  return dir;
}
async function serve(t, deps) {
  const server = createApp({
    store: { list: async () => [], get: async () => null }, service: {}, media: { status: () => ({ running: false }) },
    publicDir: path.join(import.meta.dirname, '..', 'public'), logger: { info() {}, warn() {}, error() {} }, ...deps,
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  t.after(() => server.close());
  return (p) => fetch(`http://127.0.0.1:${server.address().port}${p}`);
}

test('the installer is offered with its version and checksum, and downloads whole', async (t) => {
  const ask = await serve(t, { desktopRelease: createDesktopRelease({ dir: await folder(t) }) });
  assert.deepEqual((await (await ask('/api/desktop-app')).json()).data, { version: '1.2.3', size: INSTALLER.length, sha256: RELEASE.sha256, signature: null });
  const file = await ask('/api/desktop-app/download');
  assert.match(file.headers.get('content-disposition'), /attachment; filename="NVR-Viewer-Setup-1\.2\.3\.exe"/);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), INSTALLER);
});

test('nothing is offered without a folder, or when the folder is not in order', async (t) => {
  const none = await serve(t, {});
  assert.equal((await (await none('/api/desktop-app')).json()).data, null);
  assert.equal((await none('/api/desktop-app/download')).status, 404);
  for (const bad of [{ size: 1 }, { file: '../secret.exe' }, { version: 'new' }, { sha256: 'x' }, { signature: 'x' }]) {
    assert.equal(await createDesktopRelease({ dir: await folder(t, { ...RELEASE, ...bad }) }).current(), null, JSON.stringify(bad));
  }
});

test('the status says whether recorders are added by address here', async (t) => {
  const on = await serve(t, {});
  const off = await serve(t, { localRecorders: false });
  assert.equal((await (await on('/api/status')).json()).data.localRecorders.enabled, true);
  assert.equal((await (await off('/api/status')).json()).data.localRecorders.enabled, false);
});

test('connecting a recorder to the server is not something our own server does', async (t) => {
  const nvr = { id: 'aaaa1111', name: 'Shop', host: '192.168.1.9' };
  const store = { list: async () => [nvr], get: async () => nvr };
  const ask = await serve(t, { store });
  assert.equal((await ask('/api/nvrs/aaaa1111/server-link')).status, 409);
});

test('the signature of the installer is passed on as it is', async (t) => {
  const signature = `${'A'.repeat(86)}==`;
  const ask = await serve(t, { desktopRelease: createDesktopRelease({ dir: await folder(t, { ...RELEASE, signature }) }) });
  assert.equal((await (await ask('/api/desktop-app')).json()).data.signature, signature);
});

test('what is new is passed on with its own signature, and left out when it is not in order', async (t) => {
  const notesSignature = `${'B'.repeat(86)}==`;
  const offer = async (more) => (await (await (await serve(t, { desktopRelease: createDesktopRelease({ dir: await folder(t, { ...RELEASE, ...more }) }) }))('/api/desktop-app')).json()).data;
  assert.deepEqual([(await offer({ notes: '[]', notesSignature })).notes, (await offer({ notes: '[]', notesSignature })).notesSignature], ['[]', notesSignature]);
  for (const bad of [{ notes: '[]' }, { notes: [], notesSignature }, { notes: 'x'.repeat(60_001), notesSignature }]) {
    const got = await offer(bad);
    assert.equal(got.version, RELEASE.version);
    assert.equal('notes' in got, false);
  }
});

test('a recorder still connected to our server is not removed until it is put back, unless forced', async (t) => {
  const nvr = { id: 'aaaa1111', name: 'Shop', host: '192.168.1.9' };
  const gone = [];
  const store = { list: async () => [nvr], get: async () => nvr, remove: async (id) => { gone.push(id); return true; } };
  const serverLink = { hasKept: async () => true, forget: async (id) => { gone.push(`kept ${id}`); } };
  const server = createApp({
    store, serverLink, service: { forget() {} }, media: { status: () => ({ running: false }) },
    publicDir: path.join(import.meta.dirname, '..', 'public'), logger: { info() {}, warn() {}, error() {} },
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  t.after(() => server.close());
  const remove = (more = '') => fetch(`http://127.0.0.1:${server.address().port}/api/nvrs/aaaa1111${more}`, { method: 'DELETE' });
  const refused = await remove();
  assert.deepEqual([refused.status, (await refused.json()).code, gone], [409, 'STILL_CONNECTED', []]);
  await remove('?force=1');
  assert.deepEqual(gone, ['aaaa1111', 'kept aaaa1111']);
});
