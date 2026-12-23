import { test } from 'node:test';
import assert from 'node:assert/strict';
import { L1, L2, S1, S2, startWorld } from './helpers/world.js';

const view = (id, nvrId) => ({ id, name: id, layout: 1, tiles: [{ nvrId, cameraNo: 1 }] });
const listOnServer = (w, items = []) => {
  let state = { views: items, version: 3 };
  w.server.routes['GET /api/views'] = () => [200, state];
  w.server.routes['PUT /api/views'] = ({ body, headers }) => {
    if (headers['if-match'] !== `"${state.version}"`) return [409, { success: false, code: 'STALE' }];
    // As the database gives it back: stamped, with the keys in its own order.
    state = { version: state.version + 1, views: body.views.map(({ tiles, ...v }) => ({ updatedAt: 'now', tiles: tiles.map((x) => ({ cameraNo: x.cameraNo, nvrId: x.nvrId })), ...v })) };
    return [200, state];
  };
  return () => state;
};
const save = (w, views, version) => w.call('PUT', '/api/views', { body: { views }, headers: { 'if-match': `"${version}"` } });

test('a view with a recorder of this PC stays on this PC; the others go to the server', async (t) => {
  const w = await startWorld(t);
  const there = listOnServer(w);
  const first = (await w.call('GET', '/api/views')).data;
  const saved = await save(w, [view('far', S1), view('here', L1)], first.version);
  assert.equal(saved.status, 200);
  assert.deepEqual(there().views.map((v) => v.id), ['far']);
  assert.deepEqual((await w.call('GET', '/api/views')).data.views.map((v) => v.id), ['far', 'here']);
});

test('changing only this PC\'s view needs nothing of the server', async (t) => {
  const w = await startWorld(t);
  listOnServer(w, [view('far', S1)]);
  const a = (await w.call('GET', '/api/views')).data;
  const b = await save(w, [...a.views, view('here', L1)], a.version);
  assert.equal(b.status, 200);
  assert.ok(!w.server.paths().includes('PUT /api/views'));
  const c = await save(w, b.data.views.filter((v) => v.id !== 'here'), b.data.version);
  assert.deepEqual(c.data.views.map((v) => v.id), ['far']);
  assert.ok(!w.server.paths().includes('PUT /api/views'));
});

test('an older version is refused on either side, and nothing is lost', async (t) => {
  const w = await startWorld(t);
  const there = listOnServer(w);
  const old = (await w.call('GET', '/api/views')).data.version;
  await save(w, [view('here', L1)], old);
  assert.equal((await save(w, [view('other', L1)], old)).json.code, 'STALE');
  const now = (await w.call('GET', '/api/views')).data;
  there().version = 9;
  assert.equal((await save(w, [...now.views, view('far', S1)], now.version)).json.code, 'STALE');
  assert.deepEqual((await w.call('GET', '/api/views')).data.views.map((v) => v.id), ['here']);
});

test('a view made before its recorder was matched to the server\'s still opens, and stays on this PC', async (t) => {
  const w = await startWorld(t, { values: { 'pc-views': { items: [view('mine', L2)], version: 1 } } });
  listOnServer(w);
  const { views, version } = (await w.call('GET', '/api/views')).data;
  assert.equal(views[0].tiles[0].nvrId, S2);
  await save(w, [{ ...views[0], name: 'Renamed' }], version);
  assert.ok(!w.server.paths().includes('PUT /api/views'));
  assert.equal((await w.call('GET', '/api/views')).data.views[0].name, 'Renamed');
});

test('a tour may mix a view of this PC with the server\'s, and is checked like any other', async (t) => {
  const w = await startWorld(t, { values: { 'pc-views': { items: [view('mine', L1)], version: 1 } } });
  w.server.routes['GET /api/tours'] = { tours: [], version: 0 };
  const tour = { id: 't1', name: 'Round', secs: 10, skipOffline: true, steps: [{ kind: 'view', id: 'mine' }, { kind: 'recorder', id: S1 }] };
  const put = (tours) => w.call('PUT', '/api/tours', { body: { tours }, headers: { 'if-match': '"0"' } });
  assert.equal((await put([{ ...tour, secs: 1 }])).json.code, 'VALIDATION');
  assert.equal((await put([tour])).status, 200);
  assert.deepEqual((await w.call('GET', '/api/tours')).data.tours.map((x) => x.id), ['t1']);
  assert.ok(!w.server.paths().includes('PUT /api/tours'));
});
