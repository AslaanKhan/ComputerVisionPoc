import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFindingsStore } from '../public/js/lab/findings-store.js';
import { createTurns } from '../public/js/lab/turns.js';

const tick = () => new Promise((r) => setImmediate(r));

/** A fake lab server: records requests, answers from `answer(method, path, body)`. */
function fakeServer(answer) {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    const path = url.replace('/lab-findings/', '');
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path, body, type: init.headers?.['Content-Type'] });
    const [status, data, error] = answer(init.method, path, body);
    return {
      ok: status < 400, status,
      headers: { get: () => 'application/json' },
      json: async () => ({ success: status < 400, data: data ?? null, error: error ?? null }),
    };
  };
  return { calls, fetchFn };
}

const manualTimers = () => {
  const due = [];
  return { setTimer: (fn) => { due.push(fn); }, run: () => due.splice(0).forEach((fn) => fn()) };
};

const group = (dbId = null) => {
  const g = { id: dbId, dbId: () => g.id, bind: (id) => { g.id = id; } };
  return g;
};

test('the store stays off, quietly, when there is no findings database (the real app)', async () => {
  const notes = [];
  const store = createFindingsStore({ fetchFn: async () => ({ ok: false, status: 404, headers: { get: () => 'text/html' } }), onNote: (n) => notes.push(n), setTimer: () => {} });
  assert.equal(await store.check(), false);
  assert.deepEqual(await store.loadGroups(), []);
  assert.equal(store.addSighting({ camera: 'x' }), false);
  assert.deepEqual(notes, []);
});

test('faces are sent in order: a new group is created once, and its next faces use the new id', async () => {
  let made = 0;
  const server = fakeServer((method, path, body) => {
    if (path === 'stats') return [200, {}];
    if (path === 'faces') return [201, { groupId: body.groupId ?? `g_00000000000${++made}`, sampleId: 1 }];
    return [404];
  });
  const timers = manualTimers();
  const store = createFindingsStore({ fetchFn: server.fetchFn, setTimer: timers.setTimer });
  assert.equal(await store.check(), true);
  const g = group();
  store.addFace({ camera: 'abcdef01:1', sizePx: 80 }, g);
  store.addFace({ camera: 'abcdef01:1', sizePx: 90 }, g);
  timers.run();
  await store.flush();
  const faces = server.calls.filter((c) => c.path === 'faces');
  assert.deepEqual(faces.map((c) => c.body.groupId), [null, 'g_000000000001']);
  assert.ok(faces.every((c) => c.type === 'application/json'));
  assert.equal(g.dbId(), 'g_000000000001');
  assert.equal(made, 1);
});

test('a face for a group forgotten in the database starts the group again', async () => {
  const server = fakeServer((method, path, body) => {
    if (path === 'stats') return [200, {}];
    if (path === 'faces') return body.groupId ? [404, null, 'face group not found'] : [201, { groupId: 'g_ffffffffffff' }];
    return [404];
  });
  const store = createFindingsStore({ fetchFn: server.fetchFn, setTimer: () => {} });
  await store.check();
  const g = group('g_aaaaaaaaaaaa');
  store.addFace({}, g);
  await store.flush();
  assert.equal(g.dbId(), 'g_ffffffffffff');
});

test('updates of one sighting waiting in the queue are merged into the newest', async () => {
  const server = fakeServer((method, path) => [path === 'stats' ? 200 : 201, {}]);
  const store = createFindingsStore({ fetchFn: server.fetchFn, setTimer: () => {} });
  await store.check();
  const s = { camera: 'abcdef01:1', trackId: 3, firstAt: 1_700_000_000_000 };
  store.addSighting({ ...s, lastAt: 1 });
  store.addSighting({ ...s, lastAt: 2 });
  store.addSighting({ ...s, trackId: 4, lastAt: 2 });
  assert.equal(store.stats().queued, 2);
  await store.flush();
  assert.deepEqual(server.calls.filter((c) => c.path === 'sightings').map((c) => [c.body.trackId, c.body.lastAt]), [[3, 2], [4, 2]]);
});

test('after repeated server errors writing stops, with one note', async () => {
  const notes = [];
  let up = true;
  const server = fakeServer((method, path) => (path === 'stats' && up ? [200, {}] : [502, null, 'Bad Gateway']));
  const store = createFindingsStore({ fetchFn: server.fetchFn, setTimer: () => {}, onNote: (n) => notes.push(n) });
  await store.check();
  up = false;
  for (let i = 0; i < 6; i += 1) store.addSighting({ camera: 'abcdef01:1', trackId: i, firstAt: 1 });
  await store.flush();
  assert.equal(store.stats().state, 'stopped');
  assert.equal(notes.length, 1);
  assert.match(notes[0], /Saving findings stopped/);
  assert.equal(store.addSighting({ camera: 'abcdef01:1', trackId: 9, firstAt: 1 }), false);
  assert.equal(server.calls.filter((c) => c.path === 'sightings').length, 3);
});

test('a refused write is dropped with one note per kind, and the rest carry on', async () => {
  const notes = [];
  const server = fakeServer((method, path, body) => {
    if (path === 'stats') return [200, {}];
    return body.trackId === 1 ? [400, null, 'box.x must be between 0 and 1'] : [201, {}];
  });
  const store = createFindingsStore({ fetchFn: server.fetchFn, setTimer: () => {}, onNote: (n) => notes.push(n) });
  await store.check();
  store.addSighting({ trackId: 1, firstAt: 1 });
  store.addSighting({ trackId: 1, firstAt: 2 });
  store.addSighting({ trackId: 2, firstAt: 3 });
  await store.flush();
  assert.equal(store.stats().state, 'on');
  assert.equal(store.stats().refused, 2);
  assert.equal(store.stats().sent, 1);
  assert.equal(notes.length, 1);
});

test('the queue is bounded: the oldest sighting gives way', async () => {
  const store = createFindingsStore({ fetchFn: fakeServer(() => [200, {}]).fetchFn, setTimer: () => {}, maxQueue: 3 });
  await store.check();
  for (let i = 0; i < 5; i += 1) store.addSighting({ trackId: i, firstAt: 1 });
  assert.equal(store.stats().queued, 3);
  assert.equal(store.stats().dropped, 2);
});

test('renaming sends the name to the group, or takes it off when empty', async () => {
  const server = fakeServer((method, path) => [200, path === 'stats' ? {} : { groupId: 'g_aaaaaaaaaaaa' }]);
  const store = createFindingsStore({ fetchFn: server.fetchFn, setTimer: () => {} });
  await store.check();
  store.rename(group('g_aaaaaaaaaaaa'), ' Juned ');
  store.rename(group('g_aaaaaaaaaaaa'), '');
  store.rename(group(null), 'Nobody'); // never saved: nothing sent
  await store.flush();
  const puts = server.calls.filter((c) => c.method === 'PUT');
  assert.deepEqual(puts.map((c) => [c.path, c.body]), [['groups/g_aaaaaaaaaaaa', { name: 'Juned' }], ['groups/g_aaaaaaaaaaaa', { personId: null }]]);
});

test('turns: one holder at a time, first come first served, with a rest between turns', async () => {
  let clock = 0;
  const timers = manualTimers();
  const turns = createTurns({ gapMs: 80, now: () => clock, setTimer: timers.setTimer });
  const order = [];
  const a = turns.request();
  const b = turns.request();
  const c = turns.request();
  a.granted.then(() => order.push('a'));
  b.granted.then(() => order.push('b'));
  c.granted.then(() => order.push('c'));
  await tick();
  assert.deepEqual(order, ['a']);
  c.release(); // gave up while waiting
  a.release();
  await tick();
  assert.deepEqual(order, ['a'], 'b waits for the rest after a');
  clock = 100;
  timers.run();
  await tick();
  assert.deepEqual(order, ['a', 'b']);
  assert.equal(turns.busy(), true);
  b.release();
  b.release(); // twice does nothing
  assert.equal(turns.busy(), false);
  assert.equal(turns.waiting(), 0);
});

test('turns go round: a lab asking again waits behind the others', async () => {
  let clock = 0;
  const turns = createTurns({ gapMs: 0, now: () => clock, setTimer: (fn) => fn() });
  const order = [];
  const take = async (name) => { const t = turns.request(); await t.granted; order.push(name); return t; };
  const first = take('A');
  const second = take('B');
  (await first).release();
  const again = take('A');
  (await second).release();
  (await again).release();
  assert.deepEqual(order, ['A', 'B', 'A']);
});
