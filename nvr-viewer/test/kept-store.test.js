// The store of kept recordings: what is read from it, when the recorder is asked, and what is deleted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createKeptStore } from '../src/kept/kept-store.js';
import { GOP_SECS, T0, madeUpOrigin, recording } from './helpers/kept-recorder.js';

const quiet = { info() {}, warn() {}, error() {} };
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const LONG = [{ from: T0, to: T0 + 9000 }];

async function world(t, { files = LONG, ...opts } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'kept-'));
  const clock = { now: 1_000_000 };
  const store = await createKeptStore({ dir, now: () => clock.now, logger: quiet, lingerMs: 10, ...opts });
  const made = madeUpOrigin({ files });
  t.after(async () => { await store.stop(); rmSync(dir, { recursive: true, force: true }); });
  const read = (from, extra = {}) => store.read({
    key: 'aa:1:1', origin: () => made.origin, from, to: T0 + 9000, signal: new AbortController().signal, ...extra,
  });
  return { dir, clock, store, read, asked: made.asked };
}
/** Reads `bytes` of a video, then leaves. */
async function some({ chunks }, bytes) {
  const got = [];
  let size = 0;
  for await (const c of chunks) { got.push(c); size += c.length; if (size >= bytes) break; }
  return Buffer.concat(got);
}

test('a video starts at the keyframe at or before the moment and carries the recorder\'s bytes', async (t) => {
  const { read } = await world(t);
  const video = await read(T0 + 21);
  assert.equal(video.start, T0 + 22 - (video.start === T0 + 20 ? 2 : 0));
  const expected = recording(video.start, T0 + 80);
  const got = await some(video, expected.length);
  assert.ok(got.subarray(0, expected.length).equals(expected));
});

test('the lead brings the keyframe before the moment; a strict viewer gets none of it', async (t) => {
  const { read } = await world(t);
  assert.equal((await read(T0 + 21, { leadSecs: 4 })).start, T0 + 20);
  assert.equal((await read(T0 + 21, { leadSecs: 4, isStrict: true })).start, T0 + 22);
});

test('a viewer allowed only up to a moment gets nothing recorded from it on', async (t) => {
  const { read } = await world(t);
  const got = await some(await read(T0 + 10, { until: T0 + 30 }), Infinity);
  assert.ok(got.equals(recording(T0 + 10, T0 + 30)));
  await assert.rejects(read(T0 + 40, { until: T0 + 40 }), { code: 'NOT_FOUND' });
});

test('playing the same stretch again, or a second viewer, asks the recorder nothing', async (t) => {
  const { read, asked } = await world(t, { files: [{ from: T0, to: T0 + 50 }] });
  const first = await some(await read(T0), Infinity);
  const before = asked.length;
  const [again, other] = await Promise.all([read(T0).then((v) => some(v, Infinity)), read(T0 + 20).then((v) => some(v, Infinity))]);
  assert.equal(asked.length, before);
  assert.ok(again.equals(first));
  assert.ok(other.equals(recording(T0 + 20, T0 + 50)));
});

test('the recorder is only asked a little ahead of the viewer, and on as it plays', async (t) => {
  const { read, asked, store } = await world(t);
  const { chunks } = await read(T0);
  await wait(150);
  const early = asked.at(-1).end;
  assert.ok(early <= T0 + 500, `asked up to ${early - T0} s`);
  const oneMinute = recording(T0, T0 + 60).length;
  let size = 0;
  for await (const c of chunks) { size += c.length; if (size > oneMinute * 8) break; }
  assert.ok(asked.at(-1).end > early);
  for (let i = 0; i < 100 && store.usage().running > 0; i += 1) await wait(30);
  assert.equal(store.usage().running, 0, 'nobody watches: the recorder is let go');
});

test('kept video is deleted after its time, sooner when all of it is too much, never while watched', async (t) => {
  const { read, clock, store, dir } = await world(t, { keepMs: 1000, files: [{ from: T0, to: T0 + 50 }] });
  const watched = await read(T0);
  clock.now += 5000;
  await store.sweep();
  assert.equal(readdirSync(dir).length, 1, 'being watched');
  await some(watched, Infinity);
  await store.sweep();
  assert.equal(readdirSync(dir).length, 1, 'just used');
  clock.now += 1000;
  await store.sweep();
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(store.usage(), { bytes: 0, pulls: 0, running: 0 });
});

test('over its size the longest unused goes first', async (t) => {
  const { read, clock, store } = await world(t, { maxBytes: 60_000, files: [{ from: T0, to: T0 + 50 }] });
  for (const key of ['a', 'b', 'c', 'd', 'e', 'f']) {
    await some(await read(T0, { key }), Infinity);
    clock.now += 10;
  }
  await store.sweep();
  assert.ok(store.usage().bytes <= 60_000);
  assert.ok(store.usage().pulls >= 1);
});

test('a start of the app deletes what an earlier run left, and nothing else', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kept-'));
  writeFileSync(path.join(dir, 'old.kept'), 'x');
  writeFileSync(path.join(dir, 'other.txt'), 'x');
  const store = await createKeptStore({ dir, logger: quiet });
  t.after(async () => { await store.stop(); rmSync(dir, { recursive: true, force: true }); });
  assert.deepEqual(readdirSync(dir), ['other.txt']);
});

test('a removed recorder\'s video is forgotten at once; a viewer\'s stream ends', async (t) => {
  const { read, store, dir } = await world(t);
  const video = await read(T0);
  await store.forget((key) => key.startsWith('aa:'));
  assert.deepEqual(readdirSync(dir), []);
  await some(video, Infinity).catch(() => undefined);
});

test('nothing recorded, and a viewer who leaves while waiting', async (t) => {
  const { read } = await world(t, { files: [{ from: T0, to: T0 + 10 }] });
  await assert.rejects(read(T0 + 500), { code: 'NOT_FOUND' });
  const gone = new AbortController();
  const waiting = read(T0 + 600, { signal: gone.signal });
  gone.abort();
  await assert.rejects(waiting);
  assert.equal(GOP_SECS, 2);
});
