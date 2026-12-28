import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createFindings } from '../tools/lab/findings-db.js';
import { FINDINGS_PREFIX } from '../tools/lab/findings-routes.js';
import { createKeeper, nextDelay } from '../tools/lab/keeper.js';
import { createRecorder, nextBackoff, streamNameOf } from '../tools/lab/recorder.js';
import { appAnswers, createTunnelKeeper, sshArgs, tunnelConfig } from '../tools/lab/tunnel.js';
import { createVideoHandler, isVideoRoute, parseRecordingUpdate } from '../tools/lab/video-routes.js';
import { browserArgs, findBrowser, watchUrl } from '../tools/lab/watch-browser.js';
import { createWatchHandler, WATCH_PREFIX } from '../tools/lab/watch-routes.js';
import { loadWatch, parseHeartbeat, parseStart, parseStop, saveWatch } from '../tools/lab/watch-state.js';
import { createWatchStation } from '../tools/lab/watch-station.js';
import { fragment, fragments, initSegment } from './helpers/fmp4-samples.js';

const CAM = { nvrId: '69ad3db5', cameraNo: 16, name: 'Office Entry', streams: { main: '1601', sub: '1602' } };
const CAM1 = { ...CAM, cameraNo: 1, name: 'Service area', streams: {} };

/** Timers that only move when told to; `advance` runs what falls due, in order. */
function fakeClock(start = 1_800_000_000_000) {
  let now = start;
  let id = 0;
  const due = new Map();
  return {
    now: () => now,
    setTimeout: (fn, ms) => { id += 1; due.set(id, { at: now + ms, fn }); return id; },
    clearTimeout: (i) => { due.delete(i); },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...due.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        due.delete(next[0]);
        now = next[1].at;
        await next[1].fn();
      }
      now = end;
    },
  };
}

/** Lets file writes on the real disk finish (the fake clock does not touch real timers). */
const settle = () => new Promise((r) => { setTimeout(r, 80); });

async function withDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lab-watch-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/* ---------- keeper and tunnel ---------- */

function fakeSpawner() {
  const children = [];
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), { pid: 1000 + children.length });
    children.push(child);
    return child;
  };
  const kill = (child) => { child.emit('exit', null, 'SIGTERM'); };
  return { children, spawn, kill };
}

test('the wait between restarts doubles from 2 s to 60 s and resets after a long run', () => {
  assert.equal(nextDelay(0, 0), 2000);
  assert.equal(nextDelay(2000, 100), 4000);
  assert.equal(nextDelay(32_000, 100), 60_000);
  assert.equal(nextDelay(60_000, 100), 60_000);
  assert.equal(nextDelay(60_000, 61_000), 2000);
  assert.deepEqual([nextBackoff(0), nextBackoff(2000), nextBackoff(40_000)], [2000, 4000, 60_000]);
});

test('the keeper starts a program again when it exits, with backoff, and not after stop', async () => {
  const clock = fakeClock();
  const { children, spawn, kill } = fakeSpawner();
  const keeper = createKeeper({ name: 'test', spawn, kill, now: clock.now, timers: clock });
  keeper.start();
  assert.equal(children.length, 1);
  children[0].emit('exit', 1, null);
  assert.equal(keeper.status().running, false);
  await clock.advance(1999);
  assert.equal(children.length, 1, 'waits 2 s');
  await clock.advance(1);
  assert.equal(children.length, 2);
  children[1].emit('exit', 1, null);
  await clock.advance(3999);
  assert.equal(children.length, 2, 'then 4 s');
  await clock.advance(1);
  assert.equal(children.length, 3);
  await clock.advance(70_000);
  children[2].emit('exit', 0, null);
  await clock.advance(2000);
  assert.equal(children.length, 4, 'a run of over a minute resets the wait to 2 s');
  assert.equal(keeper.status().restarts, 3);
  await keeper.stop();
  assert.equal(keeper.status().running, false);
  await clock.advance(120_000);
  assert.equal(children.length, 4, 'stopped means stopped');
});

test('a program that cannot be started is tried again later', async () => {
  const clock = fakeClock();
  let tries = 0;
  const keeper = createKeeper({ name: 'test', spawn: () => { tries += 1; throw new Error('ENOENT'); }, kill: () => {}, now: clock.now, timers: clock });
  keeper.start();
  await clock.advance(2000 + 4000);
  assert.equal(tries, 3);
  assert.match(keeper.status().lastExit.why, /could not start/);
  await keeper.stop();
});

test('the tunnel keeper restarts ssh when the app stops answering through it', async () => {
  const clock = fakeClock();
  const { children, spawn, kill } = fakeSpawner();
  let answers = true;
  const tunnel = createTunnelKeeper({ spawn, kill, check: async () => answers, timers: clock, now: clock.now, checkEveryMs: 30_000, firstCheckMs: 20_000 });
  tunnel.start();
  assert.equal(children.length, 1);
  await clock.advance(20_000);
  assert.equal(tunnel.status().lastOk, true);
  answers = false;
  await clock.advance(30_000);
  assert.equal(tunnel.status().failures, 1);
  assert.equal(children.length, 1, 'killed; restarts after the usual wait');
  await clock.advance(2000);
  assert.equal(children.length, 2);
  answers = true;
  await clock.advance(30_000);
  assert.equal(children.length, 2, 'no check in the first 20 s after a start');
  await clock.advance(30_000);
  assert.equal(tunnel.status().lastOk, true);
  children[1].emit('exit', 255, null);
  await clock.advance(4000);
  assert.equal(children.length, 3, 'ssh exiting on its own is restarted too');
  await tunnel.stop();
  await clock.advance(200_000);
  assert.equal(children.length, 3);
});

test('ssh is asked for a forward that fails fast and never prompts; the check counts any answer', async () => {
  const args = sshArgs(tunnelConfig({ LAB_TUNNEL_KEY: '~/.ssh/id_rsa' }));
  for (const want of ['BatchMode=yes', 'ExitOnForwardFailure=yes', 'ServerAliveInterval=15', 'ServerAliveCountMax=3', '-N', '8794:127.0.0.1:8787', 'root@test8.logimeter.com']) {
    assert.ok(args.includes(want), want);
  }
  assert.ok(!args[args.indexOf('-i') + 1].startsWith('~'), 'the home folder is filled in');
  assert.equal(await appAnswers('http://x', 10, async () => ({ body: null })), true);
  assert.equal(await appAnswers('http://x', 10, async () => { throw new Error('timeout'); }), false);
});

/* ---------- browser ---------- */

test('the watcher browser prefers Chrome or Brave, runs headless and keeps running when hidden', () => {
  const env = { ProgramFiles: 'P', 'ProgramFiles(x86)': 'X', LOCALAPPDATA: 'L' };
  const brave = path.join('L', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe');
  const edge = path.join('X', 'Microsoft', 'Edge', 'Application', 'msedge.exe');
  assert.equal(findBrowser(env, (p) => p === brave || p === edge), brave);
  assert.equal(findBrowser(env, (p) => p === edge), edge);
  assert.equal(findBrowser({ ...env, LAB_BROWSER: 'C:\\my.exe' }, (p) => p === 'C:\\my.exe' || p === edge), 'C:\\my.exe');
  assert.equal(findBrowser(env, () => false), null);
  const url = watchUrl(8795, ['69ad3db5:16', '69ad3db5:1'], ['main', 'sub']);
  assert.equal(url, 'http://127.0.0.1:8795/nvr/lab-tools/watch.html?cams=69ad3db5:16,69ad3db5:1&streams=main,sub');
  const args = browserArgs({ profileDir: 'D', url });
  for (const flag of ['--user-data-dir=D', '--headless=new', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows', '--autoplay-policy=no-user-gesture-required']) assert.ok(args.includes(flag), flag);
  assert.equal(args.at(-1), url);
  assert.ok(browserArgs({ profileDir: 'D', url, headless: false }).includes(`--app=${url}`));
});

/* ---------- watch state ---------- */

test('start, stop and heartbeat bodies are checked; at most 6 cameras; full quality by default', () => {
  const ok = parseStart({ cameras: [CAM, { ...CAM1, stream: 'sub' }, CAM] });
  assert.deepEqual([ok.cameras.length, ok.record, ok.lab], [2, true, true], 'duplicates dropped, both on');
  assert.deepEqual(ok.cameras.map((c) => c.stream), ['main', 'sub'], 'each camera has its own picture size');
  assert.equal(parseStart({ cameras: [CAM], stream: 'sub' }).cameras[0].stream, 'sub');
  const seven = Array.from({ length: 7 }, (_, i) => ({ nvrId: '69ad3db5', cameraNo: i + 1 }));
  assert.throws(() => parseStart({ cameras: seven }), /At most 6/);
  assert.throws(() => parseStart({ cameras: [] }), /at least one/);
  assert.throws(() => parseStart({ cameras: [{ nvrId: '../x', cameraNo: 1 }] }), /nvrId/);
  assert.throws(() => parseStart({ cameras: [CAM], record: false, lab: false }), /Choose/);
  assert.throws(() => parseStart({ cameras: [{ ...CAM, stream: 'huge' }] }), /stream/);
  assert.deepEqual(parseStart({ cameras: [{ ...CAM, streams: { main: '1601; rm', sub: '1602' } }] }).cameras[0].streams, { sub: '1602' });
  assert.equal(parseStop({ cameras: 'all' }), 'all');
  assert.deepEqual(parseStop({ cameras: [CAM] }), ['69ad3db5:16']);
  assert.throws(() => parseStop({}), /list or "all"/);
  assert.equal(parseHeartbeat({ camera: '69ad3db5:16', state: 'running', stats: { fps: 12 } }).stats.fps, 12);
  assert.throws(() => parseHeartbeat({ camera: '69ad3db5:16', state: 'dancing' }), /state/);
  assert.throws(() => parseHeartbeat({ camera: '69ad3db5:16', state: 'running', stats: { pad: 'x'.repeat(5000) } }), /too large/);
});

test('watch.json round-trips, and a missing or broken file means nothing is watched', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'watch.json');
    assert.equal((await loadWatch(file)).cameras.length, 0);
    await saveWatch(file, parseStart({ cameras: [{ ...CAM, stream: 'sub' }], lab: false }));
    const back = await loadWatch(file);
    assert.deepEqual([back.cameras[0].name, back.cameras[0].stream, back.lab, back.record], ['Office Entry', 'sub', false, true]);
    assert.ok(!existsSync(`${file}.tmp`));
    await writeFile(file, '{ not json');
    assert.equal((await loadWatch(file)).cameras.length, 0);
    await writeFile(file, JSON.stringify({ cameras: [{ nvrId: 'bad' }] }));
    assert.equal((await loadWatch(file)).cameras.length, 0);
  });
});

function fakeRecorder() {
  const calls = [];
  const on = new Map();
  return {
    calls,
    startRecording: async (c, { stream }) => {
      const key = `${c.nvrId}:${c.cameraNo}`;
      if (on.get(key) === stream) return;
      calls.push(['start', key, stream]);
      on.set(key, stream);
    },
    stopRecording: async (c) => { calls.push(['stop', `${c.nvrId}:${c.cameraNo}`]); on.delete(`${c.nvrId}:${c.cameraNo}`); },
    stopAll: async () => { on.clear(); },
    pauseAll: async (why) => { calls.push(['pause', why]); },
    resumeAll: () => { calls.push(['resume']); },
    paused: null,
    recording: () => [...on.keys()],
    busyFiles: () => new Set(),
    status: () => [...on.entries()].map(([camera, stream]) => ({ camera, stream, state: 'recording' })),
  };
}

function fakeBrowser() {
  const calls = [];
  return { calls, open: async (url) => { calls.push(['open', url]); }, close: async () => { calls.push(['close']); }, cleanup: async () => {}, status: () => ({ running: false }) };
}

test('the station carries on from watch.json after a restart, and start/stop change only what differs', async () => {
  await withDir(async (dir) => {
    const findings = createFindings({ dir });
    try {
      await saveWatch(path.join(dir, 'watch.json'), parseStart({ cameras: [CAM], record: true, lab: true }));
      const recorder = fakeRecorder();
      const browser = fakeBrowser();
      const station = createWatchStation({ dir, recordings: findings.recordings, appBase: 'http://127.0.0.1:1/nvr', port: 8795, recorder, browser, env: {} });
      await station.resume();
      assert.deepEqual(recorder.calls, [['start', '69ad3db5:16', 'main']]);
      assert.deepEqual(browser.calls, [['open', watchUrl(8795, ['69ad3db5:16'], ['main'])]]);
      await station.start(parseStart({ cameras: [CAM, { ...CAM1, stream: 'sub' }], record: true, lab: false }));
      assert.deepEqual(recorder.calls.slice(1), [['start', '69ad3db5:1', 'sub']], 'camera 16 carries on untouched');
      assert.deepEqual(browser.calls.at(-1), ['close']);
      assert.ok(station.heartbeat({ camera: '69ad3db5:1', state: 'running', message: null, stats: null }));
      assert.ok(!station.heartbeat({ camera: '69ad3db5:9', state: 'running', message: null, stats: null }), 'not watched');
      await station.stop(['69ad3db5:16']);
      assert.deepEqual(recorder.calls.at(-1), ['stop', '69ad3db5:16']);
      const saved = JSON.parse(await readFile(path.join(dir, 'watch.json'), 'utf8'));
      assert.deepEqual(saved.cameras.map((c) => [c.cameraNo, c.stream]), [[1, 'sub']]);
      assert.equal(station.status().cameras[0].stream, 'sub');
      await station.stop('all');
      assert.equal((await loadWatch(path.join(dir, 'watch.json'))).cameras.length, 0);
      assert.equal(station.status().disk.hours, 48);
      await station.shutdown();
    } finally {
      findings.close();
    }
  });
});

test('housekeeping deletes old video but keeps kept files, and finishes files a crash left open', async () => {
  await withDir(async (dir) => {
    const findings = createFindings({ dir });
    try {
      const old = new Date(2020, 0, 1, 10, 0, 0);
      const camDir = path.join(dir, 'video', '69ad3db5-16');
      await mkdir(camDir, { recursive: true });
      const names = ['20200101-100000.mp4', '20200101-101000.mp4'];
      for (const n of names) await writeFile(path.join(camDir, n), Buffer.alloc(100));
      for (const n of names) await utimes(path.join(camDir, n), old, old);
      for (const n of names) findings.recordings.insert({ camera: '69ad3db5:16', startedAt: old.getTime(), endedAt: old.getTime() + 1000, file: `69ad3db5-16/${n}`, bytes: 100 });
      findings.recordings.mark(2, { kept: true, note: 'agent test' });
      findings.recordings.add({ camera: '69ad3db5:16', startedAt: Date.now(), file: '69ad3db5-16/20991231-000000.mp4' }); // file gone
      const station = createWatchStation({ dir, recordings: findings.recordings, appBase: 'http://127.0.0.1:1/nvr', port: 1, recorder: fakeRecorder(), browser: fakeBrowser(), env: {} });
      await station.resume();
      assert.ok(!existsSync(path.join(camDir, names[0])), 'older than 48 hours: deleted');
      assert.ok(existsSync(path.join(camDir, names[1])), 'kept');
      assert.deepEqual(findings.recordings.list().map((r) => [r.file, r.kept, r.note]), [[`69ad3db5-16/${names[1]}`, true, 'agent test']]);
      assert.deepEqual([station.status().disk.keptFiles, station.status().disk.keptBytes], [1, 100]);
      await station.shutdown();
    } finally {
      findings.close();
    }
  });
});

/* ---------- recorder ---------- */

/** A WebSocket stand-in the test drives by hand. */
function fakeSockets() {
  const all = [];
  class FakeWs {
    constructor(url) { this.url = url; this.sent = []; this.closed = false; all.push(this); }
    send(m) { this.sent.push(m); }
    close() { if (this.closed) return; this.closed = true; this.onclose?.(); }
    open() { this.onopen?.(); }
    text(obj) { this.onmessage?.({ data: JSON.stringify(obj) }); }
    bin(buf) { this.onmessage?.({ data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) }); }
    drop() { this.close(); }
  }
  return { all, FakeWs };
}

function feedVideo(ws, from = 0, count = 6) {
  ws.open();
  ws.text({ type: 'mse', value: 'video/mp4; codecs="hvc1.1.6.L153.B0"' });
  ws.bin(initSegment());
  for (const f of fragments(count, { gop: 5, start: from })) ws.bin(f);
}

function testRecorder(dir, findings, clock, FakeWs, extra = {}) {
  return createRecorder({
    videoDir: path.join(dir, 'video'), recordings: findings.recordings, appBase: 'http://127.0.0.1:8794/nvr',
    now: clock.now, timers: clock, WebSocketImpl: FakeWs, ...extra,
  });
}

test('the recorder writes files and starts each new file on a fresh connection', async () => {
  await withDir(async (dir) => {
    const findings = createFindings({ dir });
    const clock = fakeClock();
    const { all, FakeWs } = fakeSockets();
    const recorder = testRecorder(dir, findings, clock, FakeWs, { segmentMs: 600_000 });
    try {
      assert.equal(streamNameOf(CAM, 'main'), 'nvr_69ad3db5_1601');
      assert.equal(streamNameOf({ nvrId: '69ad3db5', cameraNo: 3 }, 'sub'), 'nvr_69ad3db5_302');
      await recorder.startRecording(CAM, { stream: 'main' });
      assert.equal(all[0].url, 'ws://127.0.0.1:8794/nvr/media/api/ws?src=nvr_69ad3db5_1601');
      all[0].open();
      assert.deepEqual(JSON.parse(all[0].sent[0]), { type: 'mse', value: 'avc1.640029,avc1.64002A,avc1.640033,hvc1.1.6.L153.B0' });
      all[0].text({ type: 'mse', value: 'video/mp4; codecs="hvc1.1.6.L153.B0"' });
      all[0].bin(initSegment());
      all[0].bin(fragment({ seq: 1, time: 0, key: false }));
      await settle();
      assert.equal(recorder.status()[0].state, 'starting', 'waits for a keyframe');
      for (const f of fragments(6, { gop: 5 })) all[0].bin(f);
      await settle();
      const st = recorder.status()[0];
      assert.deepEqual([st.state, st.codec, st.width, st.height], ['recording', 'hvc1.1.6.L153.B0', 640, 360]);
      const first = st.file;

      for (let i = 0; i < 60; i += 1) { // ten minutes of video, a fragment every 10 s
        all[0].bin(fragment({ seq: 10 + i, time: (10 + i) * 3600 }));
        await clock.advance(10_000);
      }
      assert.equal(all.length, 2, 'a new connection for the next file');
      feedVideo(all[1], 100);
      await settle();
      assert.ok(all[0].closed, 'the old connection is closed once the new file has its keyframe');
      assert.notEqual(recorder.status()[0].file, first);
      for (let i = 0; i < 200 && findings.recordings.list()[0]?.endedAt == null; i += 1) await settle(); // the disk may be busy
      const rows = findings.recordings.list();
      assert.equal(rows.length, 2);
      assert.ok(rows[0].endedAt !== null && rows[0].bytes > 0);
      assert.equal(rows[0].mediaMs, 70 * 40, 'video time from the first keyframe to the end of the last fragment');
      await recorder.stopAll();
      assert.equal(recorder.status().length, 0);
      assert.ok(findings.recordings.list().every((r) => r.endedAt !== null), 'every file is finished');
      assert.equal(all.filter((w) => !w.closed).length, 0, 'no connection left open');
    } finally {
      await recorder.stopAll();
      findings.close();
    }
  });
});

test('the recorder waits for the connection and tries again 2 s, 4 s … later', async () => {
  await withDir(async (dir) => {
    const findings = createFindings({ dir });
    const clock = fakeClock();
    const { all, FakeWs } = fakeSockets();
    const recorder = testRecorder(dir, findings, clock, FakeWs);
    try {
      await recorder.startRecording(CAM);
      feedVideo(all[0]);
      await settle();
      all[0].drop();
      await settle();
      assert.deepEqual([recorder.status()[0].state, recorder.status()[0].lastError], ['waiting', 'connection closed']);
      await clock.advance(1999);
      assert.equal(all.length, 1);
      await clock.advance(1);
      assert.equal(all.length, 2, 'tries again after 2 s');
      all[1].drop();
      await clock.advance(3999);
      assert.equal(all.length, 2);
      await clock.advance(1);
      assert.equal(all.length, 3, 'then after 4 s');
      await clock.advance(61_000);
      assert.match(recorder.status()[0].lastError, /no answer/, 'a connection that never answers is given up after a minute');
      await clock.advance(8000);
      assert.equal(all.length, 4, 'and tried again 8 s later');
      assert.equal(findings.recordings.list().length, 1, 'the file from before the drop is kept');
    } finally {
      await recorder.stopAll();
      findings.close();
    }
  });
});

test('a recording paused for a full disk stops its connection and starts again on resume', async () => {
  await withDir(async (dir) => {
    const findings = createFindings({ dir });
    const clock = fakeClock();
    const { all, FakeWs } = fakeSockets();
    const recorder = testRecorder(dir, findings, clock, FakeWs);
    try {
      await recorder.startRecording(CAM);
      feedVideo(all[0]);
      await settle();
      await recorder.pauseAll('disk nearly full');
      assert.deepEqual([recorder.status()[0].state, recorder.status()[0].lastError, all[0].closed], ['paused', 'disk nearly full', true]);
      await clock.advance(120_000);
      assert.equal(all.length, 1, 'no reconnecting while paused');
      recorder.resumeAll();
      assert.equal(all.length, 2);
    } finally {
      await recorder.stopAll();
      findings.close();
    }
  });
});

/* ---------- HTTP ---------- */

async function withServer(handlers, fn) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://local');
    if (url.pathname.startsWith(WATCH_PREFIX)) return handlers.watch(req, res, url.pathname.slice(WATCH_PREFIX.length), url);
    const rest = url.pathname.slice(FINDINGS_PREFIX.length);
    return isVideoRoute(rest) ? handlers.video(req, res, rest, url) : res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, rel, body, headers = {}) => {
    const res = await fetch(base + rel, {
      method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const type = res.headers.get('content-type') ?? '';
    return { status: res.status, headers: res.headers, body: type.startsWith('application/json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
  call.base = base;
  try {
    await fn(call);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

function statusWithHost(url, host) {
  return new Promise((resolve, reject) => {
    http.get(url, { headers: { host } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
}

async function withVideoFixture(fn) {
  await withDir(async (dir) => {
    const findings = createFindings({ dir });
    const videoDir = path.join(dir, 'video');
    await mkdir(path.join(videoDir, '69ad3db5-16'), { recursive: true });
    const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));
    await writeFile(path.join(videoDir, '69ad3db5-16', '20261221-090507.mp4'), bytes);
    const id = findings.recordings.insert({ camera: '69ad3db5:16', startedAt: 1_800_000_000_000, endedAt: 1_800_000_600_000, file: '69ad3db5-16/20261221-090507.mp4', bytes: 1000 });
    try {
      await fn({ findings, videoDir, bytes, id });
    } finally {
      findings.close();
    }
  });
}

test('the watch endpoints refuse other sites, wrong types, big bodies and bad input', async () => {
  const started = [];
  const station = { status: () => ({ cameras: [] }), start: async (s) => { started.push(s); return { ok: true }; }, stop: async () => {}, heartbeat: () => true };
  await withServer({ watch: createWatchHandler(station), video: () => {} }, async (call) => {
    assert.equal((await call('GET', '/lab-watch/status')).status, 200);
    assert.equal((await call('POST', '/lab-watch/start', { cameras: [CAM] })).status, 200);
    assert.equal(started.length, 1);
    assert.equal((await call('POST', '/lab-watch/start', { cameras: [CAM] }, { 'content-type': 'text/plain' })).status, 415);
    assert.equal((await call('POST', '/lab-watch/start', { cameras: [CAM] }, { origin: 'http://evil.example' })).status, 403);
    assert.equal(await statusWithHost(`${call.base}/lab-watch/status`, 'evil.example'), 403);
    assert.equal((await call('POST', '/lab-watch/start', JSON.stringify({ pad: 'x'.repeat(600 * 1024) }))).status, 413);
    assert.equal((await call('POST', '/lab-watch/start', { cameras: Array.from({ length: 7 }, (_, i) => ({ ...CAM, cameraNo: i + 1 })) })).status, 400);
    assert.equal((await call('POST', '/lab-watch/start', '{oops')).status, 400);
    assert.equal((await call('GET', '/lab-watch/start')).status, 405);
    assert.equal((await call('GET', '/lab-watch/nope')).status, 404);
    assert.equal((await call('POST', '/lab-watch/heartbeat', { camera: '69ad3db5:16', state: 'running' })).body.data.known, true);
    assert.equal(started.length, 1, 'nothing refused reached the station');
  });
  await withServer({ watch: createWatchHandler(null), video: createVideoHandler({ recordings: null, videoDir: os.tmpdir() }) }, async (call) => {
    assert.equal((await call('GET', '/lab-watch/status')).status, 503);
    assert.equal((await call('GET', '/lab-findings/recordings')).status, 503);
  });
});

test('video is listed and served with Range; names are strict; other sites are refused', async () => {
  await withVideoFixture(async ({ findings, videoDir, bytes }) => {
    await withServer({ watch: () => {}, video: createVideoHandler({ recordings: findings.recordings, videoDir }) }, async (call) => {
      const list = await call('GET', '/lab-findings/recordings?camera=69ad3db5:16');
      assert.deepEqual([list.status, list.body.data.length, list.body.data[0].url], [200, 1, '/lab-findings/video/69ad3db5-16/20261221-090507.mp4']);
      assert.equal((await call('GET', '/lab-findings/recordings?from=1800000700000')).body.data.length, 0);
      assert.equal((await call('GET', '/lab-findings/recordings?camera=..%2Fx')).status, 400);
      const file = '/lab-findings/video/69ad3db5-16/20261221-090507.mp4';
      const whole = await call('GET', file);
      assert.deepEqual([whole.status, whole.headers.get('accept-ranges'), whole.headers.get('content-type'), whole.body.equals(bytes)], [200, 'bytes', 'video/mp4', true]);
      const part = await call('GET', file, undefined, { range: 'bytes=100-199' });
      assert.deepEqual([part.status, part.headers.get('content-range'), part.body.equals(bytes.subarray(100, 200))], [206, 'bytes 100-199/1000', true]);
      assert.equal((await call('GET', file, undefined, { range: 'bytes=5000-' })).status, 416);
      for (const bad of ['..%2F..%2Ffindings.db', '69ad3db5-16/..%2F..%2Ffindings.db', '69ad3db5-16%2F20261221-090507.mp4%00', '%E0%A4%A', '69ad3db5-16/20261221-090508.mp4']) {
        assert.equal((await call('GET', `/lab-findings/video/${bad}`)).status, 404, bad);
      }
      assert.equal(await statusWithHost(`${call.base}${file}`, 'evil.example'), 403);
      assert.equal((await call('GET', file, undefined, { origin: 'http://evil.example' })).status, 403);
      assert.equal((await call('POST', file, {})).status, 405);
    });
  });
});

test('a recording can be kept with a note; the change is validated', async () => {
  await withVideoFixture(async ({ findings, videoDir, id }) => {
    await withServer({ watch: () => {}, video: createVideoHandler({ recordings: findings.recordings, videoDir }) }, async (call) => {
      const rel = `/lab-findings/recordings/${id}`;
      const kept = await call('PUT', rel, { kept: true, note: 'agent test' });
      assert.deepEqual([kept.status, kept.body.data.kept, kept.body.data.note], [200, true, 'agent test']);
      assert.equal((await call('PUT', rel, { kept: 'yes' })).status, 400);
      assert.equal((await call('PUT', rel, { note: 'x'.repeat(201) })).status, 400);
      assert.equal((await call('PUT', rel, { note: 'a\u0000b' })).status, 400);
      assert.equal((await call('PUT', rel, {})).status, 400);
      assert.equal((await call('PUT', rel, { kept: false }, { 'content-type': 'text/plain' })).status, 415);
      assert.equal((await call('PUT', rel, { kept: false }, { origin: 'http://evil.example' })).status, 403);
      assert.equal((await call('PUT', rel, JSON.stringify({ note: 'x'.repeat(600 * 1024) }))).status, 413);
      assert.equal((await call('PUT', '/lab-findings/recordings/999', { kept: true })).status, 404);
      assert.equal((await call('PUT', '/lab-findings/recordings/abc', { kept: true })).status, 404);
      assert.equal((await call('DELETE', rel)).status, 405);
      const cleared = await call('PUT', rel, { note: null });
      assert.deepEqual([cleared.body.data.kept, cleared.body.data.note], [true, null], 'only the note changed');
    });
  });
  assert.deepEqual(parseRecordingUpdate({ kept: false }), { kept: false });
});

test('an older findings database gains the recordings table and its newer columns', async () => {
  await withDir(async (dir) => {
    const old = new DatabaseSync(path.join(dir, 'findings.db'));
    old.exec('CREATE TABLE recordings (id INTEGER PRIMARY KEY, camera_key TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, file TEXT NOT NULL UNIQUE, bytes INTEGER NOT NULL DEFAULT 0, codec TEXT, width INTEGER, height INTEGER)');
    old.exec("INSERT INTO recordings (camera_key, started_at, file) VALUES ('69ad3db5:16', 1800000000000, '69ad3db5-16/20261221-090507.mp4')");
    old.close();
    const findings = createFindings({ dir });
    try {
      const [row] = findings.recordings.list();
      assert.deepEqual([row.kept, row.note, row.mediaMs], [false, null, null]);
    } finally {
      findings.close();
    }
  });
});

test('recordings from a test folder are copied in as kept, once, without overwriting', async () => {
  const { importRecordings } = await import('../tools/lab/import-recordings.js');
  await withDir(async (root) => {
    const from = path.join(root, 'from');
    const to = path.join(root, 'to');
    const src = createFindings({ dir: from });
    await mkdir(path.join(from, 'video', '69ad3db5-16'), { recursive: true });
    await writeFile(path.join(from, 'video', '69ad3db5-16', '20261221-090507.mp4'), 'video');
    src.recordings.insert({ camera: '69ad3db5:16', startedAt: 1, endedAt: 2, file: '69ad3db5-16/20261221-090507.mp4', bytes: 5, mediaMs: 1 });
    src.recordings.add({ camera: '69ad3db5:16', startedAt: 3, file: '69ad3db5-16/20261221-090508.mp4' }); // unfinished, no file
    src.close();
    const first = await importRecordings({ from, to, note: 'agent test, 2026-12-21' });
    assert.deepEqual([first.copied, first.skipped], [['69ad3db5-16/20261221-090507.mp4'], ['69ad3db5-16/20261221-090508.mp4']]);
    assert.equal(await readFile(path.join(to, 'video', '69ad3db5-16', '20261221-090507.mp4'), 'utf8'), 'video');
    const again = await importRecordings({ from, to, note: 'x' });
    assert.equal(again.copied.length, 0, 'already there');
    const dest = createFindings({ dir: to });
    try {
      assert.deepEqual(dest.recordings.list().map((r) => [r.kept, r.note, r.mediaMs]), [[true, 'agent test, 2026-12-21', 1]]);
    } finally {
      dest.close();
    }
    await assert.rejects(importRecordings({ from, to: from, note: 'x' }), /same/);
  });
});
