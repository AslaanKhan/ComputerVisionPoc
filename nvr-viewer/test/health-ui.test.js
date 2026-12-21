import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHealthPoller, healthNotice, healthView, HEALTH_INTERVAL_MS } from '../public/js/health.js';

const view = (health) => {
  const { tone, label } = healthView(health);
  return { tone, label };
};

test('each recorder state has a short label and a tone for its dot', () => {
  assert.deepEqual(view({ status: 'idle' }), { tone: 'unknown', label: 'Not checked' });
  assert.deepEqual(view({ status: 'checking' }), { tone: 'checking', label: 'Checking' });
  assert.deepEqual(view({ status: 'online', latencyMs: 182 }), { tone: 'online', label: 'Online' });
  assert.deepEqual(view({ status: 'offline' }), { tone: 'offline', label: 'Not responding' });
  assert.deepEqual(view({ status: 'auth' }), { tone: 'warn', label: 'Wrong password' });
  assert.deepEqual(view({ status: 'error' }), { tone: 'warn', label: 'Needs attention' });
});

test('the online label explains how fast the NVR answered', () => {
  assert.match(healthView({ status: 'online', latencyMs: 182 }).title, /182 ms/);
});

test('no banner while the recorder is fine or not yet checked', () => {
  for (const status of ['idle', 'checking', 'online']) {
    assert.equal(healthNotice({ status }, { name: 'Ubiquity', lastSeenAt: null }), null, status);
  }
});

test('an offline banner says when the NVR last answered and that it retries by itself', () => {
  const seen = new Date(2026, 11, 18, 20, 9, 0).getTime();
  const notice = healthNotice({ status: 'offline' }, { name: 'Ubiquity', lastSeenAt: seen });
  assert.equal(notice.kind, 'error');
  assert.match(notice.text, /Ubiquity is not responding/);
  assert.match(notice.text, /Last answered at/);
  assert.match(notice.text, /every 15 seconds/);
});

test('an offline banner without history tells the user what to check', () => {
  const { text } = healthNotice({ status: 'offline' }, { name: 'Ubiquity', lastSeenAt: null });
  assert.match(text, /same network/);
  assert.doesNotMatch(text, /Last answered/);
});

test('a rejected login says the checks are paused to protect the account', () => {
  const { text } = healthNotice({ status: 'auth' }, { name: 'Ubiquity', lastSeenAt: null });
  assert.match(text, /rejected/);
  assert.match(text, /paused/);
});

test('an error banner carries the NVR message', () => {
  const { text } = healthNotice({ status: 'error', message: 'HTTP 500 from the NVR.' }, { name: 'Ubiquity', lastSeenAt: null });
  assert.match(text, /HTTP 500 from the NVR\./);
});

/** Fake timers: records scheduled callbacks so a test can fire them by hand. */
function fakeClock() {
  const timers = new Map();
  let next = 1;
  return {
    schedule: (fn, ms) => { const id = next++; timers.set(id, { fn, ms }); return id; },
    cancel: (id) => { timers.delete(id); },
    pending: () => [...timers.values()],
    fire: async () => {
      const [id, timer] = [...timers.entries()][0];
      timers.delete(id);
      await timer.fn();
    },
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('checks at once, then again after each interval', async () => {
  const clock = fakeClock();
  const asked = [];
  const results = [];
  const poller = createHealthPoller({
    check: async (id) => { asked.push(id); return { status: 'online' }; },
    onResult: (id, health) => results.push([id, health.status]),
    schedule: clock.schedule, cancel: clock.cancel,
  });
  poller.start('aaaa1111');
  await settle();
  assert.deepEqual(asked, ['aaaa1111']);
  assert.deepEqual(clock.pending().map((t) => t.ms), [HEALTH_INTERVAL_MS]);
  await clock.fire();
  await settle();
  assert.equal(asked.length, 2);
  assert.deepEqual(results, [['aaaa1111', 'online'], ['aaaa1111', 'online']]);
});

test('stops checking after a rejected login, so the NVR never locks the account', async () => {
  const clock = fakeClock();
  const poller = createHealthPoller({
    check: async () => ({ status: 'auth' }), onResult: () => {}, schedule: clock.schedule, cancel: clock.cancel,
  });
  poller.start('aaaa1111');
  await settle();
  assert.equal(clock.pending().length, 0);
});

test('drops a late answer about a recorder the user already left', async () => {
  const clock = fakeClock();
  let release;
  const results = [];
  const poller = createHealthPoller({
    check: (id) => (id === 'aaaa1111' ? new Promise((r) => { release = () => r({ status: 'online' }); }) : Promise.resolve({ status: 'offline' })),
    onResult: (id, health) => results.push([id, health.status]),
    schedule: clock.schedule, cancel: clock.cancel,
  });
  poller.start('aaaa1111');
  poller.start('bbbb2222');
  await settle();
  release();
  await settle();
  assert.deepEqual(results, [['bbbb2222', 'offline']]);
});

test('a failed check is an error result and checking goes on', async () => {
  const clock = fakeClock();
  const results = [];
  const poller = createHealthPoller({
    check: async () => { throw Object.assign(new Error('The NVR Viewer server is not running.'), { code: 'OFFLINE' }); },
    onResult: (id, health) => results.push(health),
    schedule: clock.schedule, cancel: clock.cancel,
  });
  poller.start('aaaa1111');
  await settle();
  assert.equal(results[0].status, 'error');
  assert.equal(results[0].code, 'OFFLINE');
  assert.equal(clock.pending().length, 1);
});

test('check-now runs at once and replaces the waiting timer', async () => {
  const clock = fakeClock();
  const asked = [];
  const poller = createHealthPoller({
    check: async (id) => { asked.push(id); return { status: 'offline' }; }, onResult: () => {},
    schedule: clock.schedule, cancel: clock.cancel,
  });
  poller.start('aaaa1111');
  await settle();
  poller.checkNow();
  await settle();
  assert.equal(asked.length, 2);
  assert.equal(clock.pending().length, 1, 'only one timer is ever waiting');
});

test('stop cancels the waiting timer and later results are ignored', async () => {
  const clock = fakeClock();
  const results = [];
  const poller = createHealthPoller({
    check: async () => ({ status: 'online' }), onResult: (id, h) => results.push(h), schedule: clock.schedule, cancel: clock.cancel,
  });
  poller.start('aaaa1111');
  await settle();
  poller.stop();
  assert.equal(clock.pending().length, 0);
  poller.checkNow();
  await settle();
  assert.equal(results.length, 1);
});
