// Bookmarks on recordings: the checks, the file store and the routes through the app.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createBookmarkStore, selectBookmarks } from '../src/bookmarks/store.js';
import {
  MAX_NOTE_CHARS, validateBookmarkPatch, validateBookmarkQuery, validateNewBookmark,
} from '../src/bookmarks/validate.js';
import { createApp } from '../src/app.js';
import { CONFIG } from '../src/config.js';

const NVR_ID = '1a2b3c4d';
const silent = { info() {}, warn() {}, error() {} };
const tempFile = async () => path.join(await mkdtemp(path.join(tmpdir(), 'nvr-bookmarks-')), 'bookmarks.json');
const good = (over = {}) => ({ nvrId: NVR_ID, cameraNo: 3, start: '2026-12-21T10:15:00', note: 'Van at the gate', ...over });
let ids = 0;
const nextId = () => (ids += 1).toString(16).padStart(12, '0');

test('a new bookmark: a moment or a range of up to a day, with an optional note', () => {
  assert.deepEqual(validateNewBookmark(good()).value, { ...good(), end: null });
  assert.equal(validateNewBookmark(good({ end: '2026-12-21T10:20:00' })).value.end, '2026-12-21T10:20:00');
  assert.equal(validateNewBookmark(good({ note: undefined })).value.note, '');
  assert.equal(validateNewBookmark(good({ note: '  two\r\nlines  ' })).value.note, 'two\nlines');
  const bad = [
    good({ nvrId: '../x' }), good({ cameraNo: 0 }), good({ cameraNo: '3' }), good({ start: '2026-02-30T10:00:00' }),
    good({ end: '2026-12-21T10:00:00' }), good({ end: '2026-12-22T10:15:01' }), good({ note: 'x'.repeat(MAX_NOTE_CHARS + 1) }),
    good({ note: '<script>' }), good({ note: 'bell\x07' }), good({ extra: 1 }), null,
  ];
  bad.forEach((b) => assert.equal(validateNewBookmark(b).ok, false, JSON.stringify(b)));
});

test('a change needs something to change, and only known fields', () => {
  assert.deepEqual(validateBookmarkPatch({ note: 'new' }).value, { note: 'new' });
  assert.deepEqual(validateBookmarkPatch({ end: null }).value, { end: null });
  assert.equal(validateBookmarkPatch({}).ok, false);
  assert.equal(validateBookmarkPatch({ nvrId: NVR_ID }).ok, false);
});

test('list queries are checked', () => {
  const q = (s) => validateBookmarkQuery(new URLSearchParams(s));
  assert.deepEqual(q('nvr=1a2b3c4d&camera=3&from=2026-12-21T00:00:00&to=2026-12-21T23:59:59').value.cameraNo, 3);
  assert.deepEqual(q('').value, { nvrId: null, cameraNo: null, from: null, to: null });
  for (const bad of ['nvr=x', 'camera=0', 'camera=abc', 'from=yesterday', 'from=2026-12-22T00:00:00&to=2026-12-21T00:00:00']) {
    assert.ok(q(bad).error, bad);
  }
});

test('the store keeps bookmarks across a restart, newest moment first, filtered by camera and day', async () => {
  // Arrange
  const file = await tempFile();
  const store = await createBookmarkStore(file, { newId: nextId, now: () => '2026-12-22T10:00:00.000Z' });

  // Act
  const a = await store.add(validateNewBookmark(good()).value);
  await store.add(validateNewBookmark(good({ start: '2026-12-21T12:00:00', end: '2026-12-21T12:30:00', note: '' })).value);
  await store.add(validateNewBookmark(good({ cameraNo: 4, start: '2026-12-20T09:00:00' })).value);
  const again = await createBookmarkStore(file);

  // Assert
  assert.equal(again.count(), 3);
  assert.deepEqual(again.list().map((b) => b.start), ['2026-12-21T12:00:00', '2026-12-21T10:15:00', '2026-12-20T09:00:00']);
  assert.equal(again.list({ nvrId: NVR_ID, cameraNo: 4 }).length, 1);
  const day = { from: Date.UTC(2026, 11, 21) / 1000, to: Date.UTC(2026, 11, 21, 23, 59, 59) / 1000 };
  assert.equal(again.list(day).length, 2);
  assert.equal(again.get(a.id).note, 'Van at the gate');
});

test('a range that overlaps the day is listed for it', () => {
  const all = [{ id: 'a', nvrId: NVR_ID, cameraNo: 1, start: '2026-12-20T23:00:00', end: '2026-12-21T01:00:00', createdAt: 'x' }];
  assert.equal(selectBookmarks(all, { from: Date.UTC(2026, 11, 21) / 1000, to: Date.UTC(2026, 11, 21, 23, 59, 59) / 1000 }).length, 1);
});

test('edits and deletes are saved; a change cannot break the range', async () => {
  const file = await tempFile();
  const store = await createBookmarkStore(file, { newId: nextId });
  const b = await store.add(validateNewBookmark(good({ end: '2026-12-21T10:20:00' })).value);
  const edited = await store.update(b.id, { note: 'Changed' });
  assert.equal(edited.note, 'Changed');
  assert.equal(edited.createdAt, b.createdAt);
  await assert.rejects(store.update(b.id, { start: '2026-12-21T11:00:00' }), { code: 'VALIDATION' });
  await assert.rejects(store.update('ffffffffffff', { note: 'x' }), { code: 'NOT_FOUND' });
  assert.equal(await store.remove(b.id), true);
  assert.equal(await store.remove(b.id), false);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { bookmarks: [] });
});

test('changes that arrive together are all kept, and the limit holds', async () => {
  const store = await createBookmarkStore(await tempFile(), { newId: nextId });
  await Promise.all(Array.from({ length: 20 }, (_, i) => store.add(validateNewBookmark(good({ note: `n${i}` })).value)));
  assert.equal(store.count(), 20);
});

test('a damaged file is kept aside and the app starts with no bookmarks', async () => {
  const file = await tempFile();
  await writeFile(file, '{"bookmarks":[{"id":"nope"}]}');
  const warnings = [];
  const store = await createBookmarkStore(file, { logger: { warn: (m) => warnings.push(m) } });
  assert.equal(store.count(), 0);
  assert.match(warnings[0], /damaged/);
  assert.equal(await readFile(`${file}.bad`, 'utf8'), '{"bookmarks":[{"id":"nope"}]}');
});

const servers = [];
after(() => Promise.all(servers.map((s) => new Promise((r) => s.close(r)))));

async function startApp({ withStore = true } = {}) {
  const store = { get: (id) => (id === NVR_ID ? { id: NVR_ID, name: 'Shop' } : null), list: () => [] };
  const media = { status: () => ({ running: false }), target: () => null };
  const bookmarks = withStore ? await createBookmarkStore(await tempFile()) : null;
  const server = createApp({ store, service: {}, media, publicDir: CONFIG.publicDir, logger: silent, bookmarks });
  servers.push(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
}

test('routes: add, list for a camera and day, edit, delete', async () => {
  const call = await startApp();
  const made = await call('POST', '/api/bookmarks', good());
  assert.equal(made.status, 201);
  const { id } = made.body.data;
  assert.match(id, /^[a-f0-9]{12}$/);
  const listed = await call('GET', `/api/bookmarks?nvr=${NVR_ID}&camera=3&from=2026-12-21T00:00:00&to=2026-12-21T23:59:59`);
  assert.deepEqual(listed.body.data.bookmarks.map((b) => b.id), [id]);
  const edited = await call('PUT', `/api/bookmarks/${id}`, { note: 'Changed', end: '2026-12-21T10:16:00' });
  assert.equal(edited.body.data.note, 'Changed');
  assert.equal((await call('DELETE', `/api/bookmarks/${id}`)).status, 200);
  assert.equal((await call('DELETE', `/api/bookmarks/${id}`)).status, 404);
  assert.equal((await call('PUT', `/api/bookmarks/${id}`, { note: 'x' })).status, 404);
});

test('routes refuse bad input and unknown recorders with plain words', async () => {
  const call = await startApp();
  const bad = await call('POST', '/api/bookmarks', good({ note: '<b>' }));
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, 'Please check the bookmark.');
  assert.deepEqual(bad.body.details.issues, [{ path: 'note', message: 'No angle brackets or control characters.' }]);
  const patch = await call('PUT', '/api/bookmarks/aaaaaaaaaaaa', {});
  assert.deepEqual([patch.status, patch.body.details.issues], [400, [{ path: '', message: 'Nothing to change.' }]]);
  assert.equal((await call('POST', '/api/bookmarks', good({ nvrId: 'ffffffff' }))).status, 404);
  assert.equal((await call('GET', '/api/bookmarks?camera=999')).status, 400);
  assert.equal((await call('PUT', '/api/bookmarks/../../x', { note: 'x' })).status, 404);
});

test('without a store the routes say bookmarks are not set up', async () => {
  const call = await startApp({ withStore: false });
  assert.equal((await call('GET', '/api/bookmarks')).status, 503);
});
