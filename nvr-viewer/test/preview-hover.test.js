import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clockToEpochMs, epochToClock, createPreviewSource, hoverCaption } from '../public/js/recordings/previews.js';
import { parseClock } from '../public/js/recordings/clock.js';

test('a recorder clock time becomes a real instant on this computer\'s clock, and back', () => {
  const secs = parseClock('2026-12-21T10:15:30');
  const ms = clockToEpochMs(secs);
  assert.equal(ms, new Date(2026, 11, 21, 10, 15, 30).getTime());
  assert.equal(epochToClock(ms), secs);
});

const okResponse = (atMs) => ({ ok: true, headers: { get: (h) => (h.toLowerCase() === 'x-preview-at' ? String(atMs) : null) }, blob: async () => ({ size: 10 }) });

test('hovering asks the server for the nearest picture once per minute of the bar', async () => {
  const asked = [];
  const urls = [];
  const secs = parseClock('2026-12-21T10:15:30');
  const source = createPreviewSource({
    fetchFn: async (url) => { asked.push(url); return okResponse(clockToEpochMs(secs) - 40_000); },
    makeUrl: () => { urls.push(`blob:${urls.length}`); return urls.at(-1); },
    dropUrl: () => {},
  });
  const forCam = source.forCamera(() => '0a1b2c3d', () => 3);
  const a = await forCam(secs);
  const b = await forCam(secs + 20); // the same minute
  assert.equal(asked.length, 1);
  assert.equal(a, b);
  assert.equal(a.url, 'blob:0');
  assert.equal(a.at, secs - 40);
  const minute = Math.floor(secs / 60) * 60;
  assert.equal(asked[0], `api/nvrs/0a1b2c3d/previews/3?at=${clockToEpochMs(minute + 30)}`);
});

test('no picture, or no camera picked, gives nothing (asked again later: one may come)', async () => {
  let calls = 0;
  const source = createPreviewSource({ fetchFn: async () => { calls += 1; return { ok: false, headers: { get: () => null } }; }, makeUrl: () => 'x', dropUrl: () => {} });
  const forCam = source.forCamera(() => '0a1b2c3d', () => 3);
  assert.equal(await forCam(1_800_000_000), null);
  assert.equal(await forCam(1_800_000_010), null);
  assert.equal(calls, 2, 'a missing picture is not remembered');
  const noCam = source.forCamera(() => '0a1b2c3d', () => 'all');
  assert.equal(await noCam(1_800_000_000), null);
  assert.equal(calls, 2, 'not asked without a single camera');
  const failing = createPreviewSource({ fetchFn: async () => { throw new Error('offline'); }, makeUrl: () => 'x', dropUrl: () => {} });
  assert.equal(await failing.forCamera(() => '0a1b2c3d', () => 1)(1_800_000_000), null);
});

test('only the latest pictures are kept; older ones give their memory back', async () => {
  const dropped = [];
  let n = 0;
  const source = createPreviewSource({
    fetchFn: async (url) => okResponse(Number(new URL(url, 'http://h').searchParams.get('at'))),
    makeUrl: () => `blob:${(n += 1)}`, dropUrl: (u) => dropped.push(u), maxKept: 2,
  });
  const forCam = source.forCamera(() => '0a1b2c3d', () => 1);
  await forCam(1_800_000_000);
  await forCam(1_800_000_060);
  await forCam(1_800_000_120);
  assert.deepEqual(dropped, ['blob:1']);
  source.clear();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(dropped.sort(), ['blob:1', 'blob:2', 'blob:3']);
});

test('the hover card says when the picture is from another time', () => {
  const secs = parseClock('2026-12-21T10:15:30');
  assert.equal(hoverCaption(secs, { at: secs - 20 }), '10:15:30');
  assert.equal(hoverCaption(secs, { at: secs - 150 }), '10:15:30 · picture from 10:13:00');
  assert.equal(hoverCaption(secs, null), '10:15:30');
});

test('pictures near now are asked again after a minute; older ones are kept', async () => {
  let t = clockToEpochMs(parseClock('2026-12-21T12:00:00'));
  let calls = 0;
  const source = createPreviewSource({
    fetchFn: async (url) => { calls += 1; return okResponse(Number(new URL(url, 'http://h').searchParams.get('at'))); },
    makeUrl: () => `blob:${calls}`, dropUrl: () => {}, now: () => t, recentMs: 10 * 60_000, freshMs: 60_000,
  });
  const forCam = source.forCamera(() => '0a1b2c3d', () => 1);
  const recent = parseClock('2026-12-21T11:58:00');
  const old = parseClock('2026-12-21T09:00:00');
  await forCam(recent); await forCam(old);
  t += 90_000;
  await forCam(recent); await forCam(old);
  assert.equal(calls, 3, 'only the recent minute was asked again');
});

test('after leaving Recordings nothing new is fetched (no picture memory left behind)', async () => {
  let calls = 0;
  const source = createPreviewSource({ fetchFn: async () => { calls += 1; return okResponse(0); }, makeUrl: () => 'x', dropUrl: () => {} });
  source.clear();
  assert.equal(await source.forCamera(() => '0a1b2c3d', () => 1)(1_800_000_000), null);
  assert.equal(calls, 0);
});
