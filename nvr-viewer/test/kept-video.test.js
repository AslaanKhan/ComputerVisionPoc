// Kept recordings from the recorder to the browser: a real ffmpeg repackages made-up video, and the
// route judges who may have it. No recorder is contacted. Skipped where there is no ffmpeg.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKeptRecordings } from '../src/kept/index.js';
import { remux, remuxArgs } from '../src/kept/remux.js';
import { keptVideoRoutes } from '../src/web/kept-video-routes.js';
import { createStreamSeats } from '../src/web/stream-seats.js';
import { validateVideoQuery } from '../src/recordings/validate.js';
import { fail } from '../src/web/http-utils.js';
import { T0, madeUpOrigin, packHeader } from './helpers/kept-recorder.js';

const VENDORED = fileURLToPath(new URL('../../desktop/vendor/ffmpeg/ffmpeg.exe', import.meta.url));
const FFMPEG = process.env.NVR_APP_FFMPEG || (existsSync(VENDORED) ? VENDORED : 'ffmpeg');
const skip = spawnSync(FFMPEG, ['-version']).status === 0 ? false : 'no ffmpeg here';
const quiet = { info() {}, warn() {}, error() {} };
const FPS = 5;
const NVR = { id: 'aabbccdd', name: 'Shop' };

/** Real H.264 pictures (one buffer each), a keyframe every two seconds. */
function pictures(secs) {
  const made = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc2=s=160x90:r=${FPS}`, '-t', String(secs),
    '-c:v', 'libx264', '-g', String(FPS * 2), '-keyint_min', String(FPS * 2), '-sc_threshold', '0', '-bf', '0', '-aud', '1',
    '-pix_fmt', 'yuv420p', '-f', 'h264', 'pipe:1'], { maxBuffer: 1 << 26 });
  const AUD = Buffer.from([0, 0, 0, 1, 9]);
  const out = [];
  for (let at = made.stdout.indexOf(AUD); at >= 0;) {
    const next = made.stdout.indexOf(AUD, at + 5);
    out.push(made.stdout.subarray(at + 6, next < 0 ? undefined : next));
    at = next;
  }
  return out;
}

/** The pictures as a Hikvision's program stream; `clockAt(i)` is picture i's second. */
function programStream(list, clockAt) {
  const stamp = (ticks) => { const t = Math.round(ticks); return Buffer.from([0x21 | ((t / 2 ** 29) & 0xe), (t >> 22) & 0xff, ((t >> 14) & 0xfe) | 1, (t >> 7) & 0xff, ((t << 1) & 0xfe) | 1]); };
  return Buffer.concat(list.flatMap((data, i) => {
    const ticks = (clockAt(i) + 100) * 90_000;
    const head = Buffer.from([0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5]);
    head.writeUInt16BE(8 + data.length, 4);
    return [packHeader(ticks), head, stamp(ticks), data];
  }));
}

let dir;
let kept;
let video;
before(async () => {
  if (skip) return;
  dir = mkdtempSync(path.join(tmpdir(), 'kept-video-'));
  kept = await createKeptRecordings({ settings: { enabled: true, dir: path.join(dir, 'kept'), keepMs: 60_000, maxBytes: 1 << 28 }, ffmpegBin: FFMPEG, logger: quiet });
  video = pictures(20);
});
after(async () => { await kept?.stop(); if (dir) rmSync(dir, { recursive: true, force: true }); });

/** A recorder that has the 20 seconds from T0, with a gap of 60 s after the tenth. */
function recorder() {
  const zero = 100 * 90_000;
  const { origin } = madeUpOrigin({ files: [], zero });
  const at = (i) => i / FPS + (i >= 10 * FPS ? 60 : 0);
  const asked = [];
  const request = ({ start, end }, { onInput, onEnd }) => {
    asked.push(start);
    setImmediate(() => {
      const from = video.findIndex((_, i) => i % (FPS * 2) === 0 && T0 + at(i) >= start);
      const list = from < 0 ? [] : video.map((data, i) => ({ data, i })).filter(({ i }) => i >= from && T0 + at(i) < end);
      if (list.length) onInput(programStream(list.map((x) => x.data), (k) => at(list[k].i)));
      onEnd();
    });
    return () => undefined;
  };
  return { origin: { ...origin, request }, asked };
}
const sourceOf = (rec) => ({ key: `${NVR.id}:1:1`, format: 'mpeg', hasSound: false, leadSecs: 0, origin: () => rec.origin });

/** An HTTP server with the route alone; `context` is what the guard would hand it. */
async function serve(t, { service, context = {}, seats, keptIs = kept }) {
  const [route] = keptVideoRoutes({
    findNvr: async (_res, id) => (id === NVR.id ? NVR : null), service, kept: keptIs, seats, logger: quiet,
    sendIsapiError: (res, err) => { if (!res.destroyed) fail(res, err.code === 'NOT_FOUND' ? 404 : 502, err.message, { code: err.code }); },
  });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    route.handler({ req, res, url, params: route.pattern.exec(url.pathname).groups, context: { principal: { kind: 'legacy' }, ...context } });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}/api/nvrs/${NVR.id}/recordings/video`;
  return (query, opts) => fetch(`${base}?${new URLSearchParams(query)}`, opts);
}

/** The seconds of each picture in an MP4, as ffmpeg reads them. */
function pictureTimes(mp4) {
  const file = path.join(dir, `out-${Math.random()}.mp4`);
  writeFileSync(file, mp4);
  const out = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-i', file, '-fps_mode', 'passthrough', '-enc_time_base', '1:1000', '-f', 'framecrc', 'pipe:1']);
  return String(out.stdout).split('\n').filter((l) => /^0,/.test(l)).map((l) => Number(l.split(',')[2]) / 1000);
}

test('the browser gets an MP4 from the keyframe asked for, every picture at its own time', { skip }, async (t) => {
  const rec = recorder();
  const get = await serve(t, { service: { keptSource: async () => sourceOf(rec) } });
  const res = await get({ camera: 1, from: '2026-12-21T10:00:04' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'video/mp4');
  assert.equal(res.headers.get('x-video-start'), '2026-12-21T10:00:04.000');
  const times = pictureTimes(Buffer.from(await res.arrayBuffer()));
  assert.equal(times.length, 16 * FPS, 'all pictures from there on');
  assert.ok(Math.abs(times[1] - 1 / FPS) < 0.01);
  // The minute without recording stays a minute: what is played keeps its real time.
  assert.ok(Math.abs(times[6 * FPS] - times[6 * FPS - 1] - 60.2) < 0.05, `${times[6 * FPS] - times[6 * FPS - 1]}`);
  const converted = pictureTimes(Buffer.from(await (await get({ camera: 1, from: '2026-12-21T10:00:04', as: 'h264' })).arrayBuffer()));
  assert.deepEqual(converted, times, 'converted, the pictures keep their times');
  const asked = rec.asked.length;
  await (await get({ camera: 1, from: '2026-12-21T10:00:06' })).arrayBuffer();
  assert.equal(rec.asked.length, asked, 'the second time it comes from the server');
});

test('refused: no such query, too old, plan full, a recorder that cannot', { skip }, async (t) => {
  const rec = recorder();
  const service = { keptSource: async () => sourceOf(rec) };
  const plain = await serve(t, { service });
  assert.equal((await plain({ camera: 0, from: 'x' })).status, 400);
  assert.equal((await (await serve(t, { service: { keptSource: async () => null } }))({ camera: 1, from: '2026-12-21T10:00:00' })).status, 409);
  assert.equal((await (await serve(t, { service, keptIs: null }))({ camera: 1, from: '2026-12-21T10:00:00' })).status, 409);
  const full = { isFull: () => true, take: () => assert.fail('no place is taken') };
  assert.equal((await (await serve(t, { service, seats: full }))({ camera: 1, from: '2026-12-21T10:00:00' })).status, 429);
  const nothing = await plain({ camera: 1, from: '2026-12-22T10:00:00' });
  assert.equal(nothing.status, 404);
  assert.match((await nothing.json()).error, /Nothing was recorded/);
});

test('a viewer who leaves gives the place back; access that ends closes the video', { skip }, async (t) => {
  const seats = createStreamSeats();
  let taken = 0;
  const counting = { isFull: seats.isFull, take: () => { taken += 1; return () => { taken -= 1; }; } };
  const endless = { ...recorder().origin, request: (part, reader) => { recorder().origin.request(part, { onInput: reader.onInput, onEnd: () => undefined }); return () => undefined; } };
  const service = { keptSource: async () => ({ ...sourceOf({ origin: endless }), key: `${NVR.id}:2:1` }) };
  const get = await serve(t, { service, seats: counting });
  const gone = new AbortController();
  const res = await get({ camera: 1, from: '2026-12-21T10:00:00' }, { signal: gone.signal });
  assert.equal(res.status, 200);
  assert.equal(taken, 1);
  gone.abort();
  await new Promise((r) => { setTimeout(r, 300); });
  assert.equal(taken, 0);

  t.mock.timers.enable({ apis: ['setInterval'] });
  let mayStill = true;
  const watched = await serve(t, { service, seats: counting, context: { recheck: async () => (mayStill ? {} : null) } });
  const open = await watched({ camera: 1, from: '2026-12-21T10:00:00' });
  const read = open.arrayBuffer().then(() => 'whole', () => 'cut');
  t.mock.timers.tick(30_000);
  mayStill = false;
  t.mock.timers.tick(30_000);
  assert.equal(await read, 'cut');
});

test('kept recordings are off when told so, or without ffmpeg', async () => {
  const settings = { enabled: false, dir: 'x', keepMs: 1, maxBytes: 1 };
  assert.equal(await createKeptRecordings({ settings, ffmpegBin: 'x', logger: quiet }), null);
  assert.equal(await createKeptRecordings({ settings: { ...settings, enabled: true }, ffmpegBin: 'no-such-program-here', logger: quiet }), null);
});

test('sound is only asked for where the camera has it, and the pictures are never re-encoded', () => {
  assert.ok(!remuxArgs({ format: 'dhav', hasSound: false }).includes('aac'));
  const args = remuxArgs({ format: 'mpeg', hasSound: true });
  assert.ok(args.includes('aac') && args.includes('0:a:0?'));
  assert.equal(args[args.indexOf('-c:v') + 1], 'copy');
});

test('the query names one camera and a moment', () => {
  const parse = (q) => validateVideoQuery(new URLSearchParams(q));
  assert.deepEqual(parse('camera=3&from=2026-12-21T10:00:00').value, { cameraNo: 3, from: T0, to: T0 + 3 * 3600, isConverted: false });
  assert.equal(parse('camera=3&from=2026-12-21T10:00:00&as=h264').value.isConverted, true);
  for (const bad of ['', 'camera=0&from=2026-12-21T10:00:00', 'camera=1,2&from=2026-12-21T10:00:00', 'camera=1&from=yesterday']) assert.ok(parse(bad).error, bad);
});

test('converting steps back for everything else; repackaging does not, and a refusal is no harm', { skip }, async () => {
  const lowered = [];
  const run = (isConverted, setPriority) => remux({ ffmpegBin: FFMPEG, format: 'mpeg', hasSound: false, isConverted, chunks: (async function* none() { /* nothing recorded */ })(), setPriority });
  const videos = [run(true, (pid) => lowered.push(pid)), run(false, (pid) => lowered.push(pid)), run(true, () => { throw new Error('EPERM'); })];
  videos.forEach((v) => v.output.resume());
  await Promise.all(videos.map((v) => v.done));
  assert.equal(lowered.length, 1);
});
