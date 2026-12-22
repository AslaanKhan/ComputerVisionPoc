import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { countErrors, parseOptions, readArgs, spreadOf, summarize } from '../scripts/load/plan.js';
import {
  createUsageSampler, descendantsOf, parentOf, parseProcStat, parseWindowsProcesses, summarizeUsage,
} from '../scripts/load/process-usage.js';
import { basicAuthFrom } from '../scripts/load/http-get.js';
import { VIEWER_CODECS, playStream } from '../scripts/load/live-viewer.js';
import { serverFrame } from '../src/media/ws-frames.js';

test('options: defaults on this computer, sub streams', () => {
  const { value } = parseOptions(['--url', 'http://127.0.0.1:8787/']);
  assert.equal(value.url, 'http://127.0.0.1:8787');
  assert.deepEqual([value.viewers, value.cameras, value.quality, value.secs, value.recEvery], [2, 2, 'sub', 60, 30]);
});

test('options: another computer needs --allow-remote', () => {
  assert.match(parseOptions(['--url', 'https://3.110.37.141/nvr']).error, /allow-remote/);
  assert.match(parseOptions(['--url', 'http://192.168.1.5:8787']).error, /allow-remote/);
  const { value } = parseOptions(['--url', 'https://3.110.37.141/nvr', '--allow-remote', '--insecure']);
  assert.equal(value.allowRemote, true);
  assert.equal(value.insecure, true);
  assert.equal(parseOptions(['--url', 'http://localhost:8787']).error, undefined);
  assert.equal(parseOptions(['--url', 'http://[::1]:8787']).error, undefined);
});

test('options: limits and bad values are refused with a reason', () => {
  const bad = (...argv) => parseOptions(['--url', 'http://127.0.0.1:1', ...argv]).error;
  assert.match(bad('--viewers', '0'), /viewers/);
  assert.match(bad('--viewers', '51'), /viewers/);
  assert.match(bad('--cameras', '2.5'), /cameras/);
  assert.match(bad('--viewers', '50', '--cameras', '5'), /At most 200/);
  assert.match(bad('--quality', 'best'), /quality/);
  assert.match(bad('--rec-every', '5'), /rec-every/);
  assert.match(bad('--nvr', 'zz'), /nvr/);
  assert.match(bad('--pid', '12,abc'), /pid/);
  assert.match(bad('stray'), /Unexpected/);
  assert.match(bad('--viewer', '3'), /Unknown option --viewer/);
  assert.match(parseOptions([]).error, /--url is required/);
  assert.match(parseOptions(['--url', 'ftp://127.0.0.1']).error, /http/);
  assert.deepEqual(readArgs(['--json', '--secs', '30']).value, { json: true, secs: '30' });
});

test('spread and error counts', () => {
  assert.deepEqual(spreadOf([300, 100, 200, NaN]), { median: 200, p90: 300, max: 300, n: 3 });
  assert.equal(spreadOf([]), null);
  assert.deepEqual(countErrors(['', 'x', 'x', 'y']), { x: 2, y: 1 });
});

test('summary: streams played, failures and per-stream bitrate', () => {
  const ok = { stream: 'a', answerMs: 3, firstVideoMs: 900, bytes: 750_000, frames: 250, longestGapMs: 120, error: '' };
  const failed = { stream: 'b', answerMs: null, firstVideoMs: null, bytes: 0, frames: 0, longestGapMs: 0, error: 'the app answered 404' };
  const sum = summarize({
    live: [ok, ok, failed], secs: 10, usage: null,
    api: [{ path: '/api/status', status: 200, ms: 5, error: '' }, { path: '/api/x', status: 500, ms: 9, error: '' }, { path: '/api/y', status: 0, ms: 0, error: 'ECONNRESET' }],
  });
  assert.equal(sum.live.playing, 2);
  assert.deepEqual(sum.live.errors, { 'the app answered 404': 1 });
  assert.equal(sum.live.kbpsPerStream, 600);
  assert.equal(sum.api.failed, 2);
  assert.deepEqual(sum.api.errors, { 'HTTP 500 /api/x': 1, ECONNRESET: 1 });
  assert.equal(sum.api.ms.n, 2);
  const late = { ...ok, playMs: 5000 }; // started late in the ramp: its rate is over its own 5 s
  assert.equal(summarize({ live: [late], secs: 10, usage: null, api: [] }).live.kbpsPerStream, 1200);
});

test('reads CPU time, memory and parent from /proc', () => {
  const stat = '4242 (node src/server.js) S 1 4242 4242 0 -1 4194560 100 0 0 0 250 50 0 0 20 0 11 0 100 999 888';
  const status = 'Name:\tnode\nVmRSS:\t  102400 kB\n';
  assert.deepEqual(parseProcStat(4242, stat, status), { pid: 4242, name: 'node src/server.js', cpuSecs: 3, rssMb: 100 });
  assert.equal(parentOf(stat), 1);
  assert.equal(parseProcStat(1, 'garbage', status), null);
  const rows = summarizeUsage(new Map([[7, { name: 'go2rtc', cpu: [10, 30], rss: [40, 60, 50] }]]));
  assert.deepEqual(rows, [{ pid: 7, name: 'go2rtc', cpuAvg: 20, cpuMax: 30, rssMaxMb: 60, rssEndMb: 50 }]);
});

test('the app\'s whole process tree is counted, grandchildren too', () => {
  const all = [{ pid: 10, ppid: 1 }, { pid: 11, ppid: 10 }, { pid: 12, ppid: 11 }, { pid: 13, ppid: 1 }, { pid: 14, ppid: 12 }];
  assert.deepEqual([...descendantsOf([10], all)].sort(), [10, 11, 12, 14]);
  assert.deepEqual([...descendantsOf([99], all)], [], 'a process that is gone is not counted');
  const rows = parseWindowsProcesses(JSON.stringify([
    { ProcessId: 10, ParentProcessId: 1, Name: 'node.exe', KernelModeTime: 10_000_000, UserModeTime: 20_000_000, WorkingSetSize: 104857600 },
  ]));
  assert.deepEqual(rows, [{ pid: 10, ppid: 1, name: 'node.exe', cpuSecs: 3, rssMb: 100 }]);
  assert.equal(parseWindowsProcesses(JSON.stringify({ ProcessId: 5, ParentProcessId: 4, Name: 'x' })).length, 1);
});

test('the sampler finds processes started during the run and reads them one sample at a time', async () => {
  let reads = 0;
  let busy = false;
  const readTree = async () => {
    assert.equal(busy, false, 'samples never overlap');
    busy = true;
    reads += 1;
    await new Promise((r) => setTimeout(r, 5));
    busy = false;
    const app = { pid: 10, ppid: 1, name: 'node', cpuSecs: reads * 0.01, rssMb: 50 };
    return reads < 3 ? [app] : [app, { pid: 11, ppid: 10, name: 'ffmpeg', cpuSecs: 0, rssMb: 20 }];
  };
  const sampler = await createUsageSampler([10], { everyMs: 1, readTree });
  sampler.start();
  await new Promise((r) => setTimeout(r, 40));
  const rows = await sampler.stop();
  const after = reads;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(reads, after, 'nothing is read after stop');
  assert.deepEqual(rows.map((r) => r.name).sort(), ['ffmpeg', 'node']);
  assert.ok(rows.find((r) => r.name === 'node').cpuAvg >= 0);
  assert.equal(await createUsageSampler([0, -1]), null);
});

test('Basic login comes from "user:password" only', () => {
  assert.equal(basicAuthFrom('nvradmin:secret'), `Basic ${Buffer.from('nvradmin:secret').toString('base64')}`);
  assert.equal(basicAuthFrom(''), '');
  assert.equal(basicAuthFrom(undefined), '');
});

/** A fake app: answers the /media WebSocket with codecs, an init segment and video frames. */
async function fakeApp({ frames = 5, status = 101 } = {}) {
  const seen = [];
  const sockets = new Set();
  const server = http.createServer();
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    seen.push({ url: req.url, auth: req.headers.authorization ?? '' });
    if (status !== 101) { socket.end(`HTTP/1.1 ${status} Nope\r\n\r\n`); return; }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.once('data', () => {
      socket.write(serverFrame(1, Buffer.from('{"type":"mse"}')));
      for (let i = 0; i <= frames; i += 1) socket.write(serverFrame(2, Buffer.alloc(100)));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}/nvr`, seen, close: () => new Promise((r) => { sockets.forEach((s) => s.destroy()); server.close(r); }) };
}

test('a viewer plays a stream through /media and counts its video', async () => {
  const app = await fakeApp();
  const r = await playStream({ appUrl: app.url, stream: 'nvr_0a1b2c3d_102', holdMs: 50, authorization: 'Basic eDp5' });
  await app.close();
  assert.equal(r.error, '');
  assert.equal(r.frames, 5);
  assert.equal(r.bytes, 600);
  assert.ok(r.firstVideoMs !== null && r.answerMs !== null);
  assert.deepEqual(app.seen, [{ url: '/nvr/media/api/ws?src=nvr_0a1b2c3d_102', auth: 'Basic eDp5' }]);
  assert.ok(r.playMs >= 40, 'play time runs from the first video to the end');
  assert.doesNotMatch(VIEWER_CODECS, /mp4a|opus|flac/, 'video only: no sound conversion for the test');
});

test('a refused stream is an error, not a crash', async () => {
  const app = await fakeApp({ status: 404 });
  const r = await playStream({ appUrl: app.url, stream: 'nvr_0a1b2c3d_102', holdMs: 50 });
  await app.close();
  assert.match(r.error, /answered 404/);
  assert.equal(r.firstVideoMs, null);
});
