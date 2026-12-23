import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { buildGo2rtcConfig, createMediaServer, envWithFfmpeg, redactUrls } from '../src/media/go2rtc.js';

const quiet = { info() {}, warn() {}, error() {} };
const API = 'http://127.0.0.1:1984';
const CREDS = Object.freeze({ username: 'u1', password: 'p1' });
const BASIC = `Basic ${Buffer.from('u1:p1').toString('base64')}`;
const fakeChild = () => Object.assign(new EventEmitter(), {
  stdout: new EventEmitter(), stderr: new EventEmitter(), kill() { this.killed = true; },
});
const fakeBinary = async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'go2rtc-'));
  const bin = path.join(dir, 'go2rtc.exe');
  await writeFile(bin, '');
  return { dir, bin };
};

test('config keeps the API on localhost, password protected, and turns other listeners off', () => {
  const yaml = buildGo2rtcConfig('127.0.0.1:1984', CREDS);
  assert.match(yaml, /listen: "127\.0\.0\.1:1984"/);
  assert.match(yaml, /username: "u1"\n {2}password: "p1"\n {2}local_auth: true/);
  // RTSP only on the container's loopback: the H.264 fallback reads the stream back from it.
  assert.match(yaml, /rtsp:\n {2}listen: "127\.0\.0\.1:8554"/);
  assert.match(yaml, /ffmpeg:\n {2}isup: ".*-f mpeg .*-i \{input\}"/);
  assert.match(yaml, /webrtc:\n {2}listen: ""/);
});

test('attaches to an already running go2rtc without spawning', async () => {
  let spawned = false;
  const media = createMediaServer({
    binPath: 'missing', apiUrl: API, configPath: 'unused', logger: quiet,
    request: async () => ({ status: 200 }), spawnFn: () => { spawned = true; },
  });
  assert.equal((await media.start()).running, true);
  assert.equal(spawned, false);
});

test('reports a clear reason when the binary is missing', async () => {
  const media = createMediaServer({
    binPath: path.join(tmpdir(), 'no-such-go2rtc'), apiUrl: API, configPath: 'unused', logger: quiet,
    request: async () => { throw new Error('down'); },
  });
  const status = await media.start();
  assert.equal(status.running, false);
  assert.match(status.reason, /npm run setup/);
  assert.equal(await media.registerStream('a', 'rtsp://x'), false);
});

test('spawns go2rtc, waits for its API and registers streams with its password', async () => {
  const { dir, bin } = await fakeBinary();
  let pings = 0;
  const calls = [];
  const child = fakeChild();
  const media = createMediaServer({
    binPath: bin, apiUrl: API, configPath: path.join(dir, 'go2rtc.yaml'), logger: quiet, credentials: CREDS,
    spawnFn: (file, args) => { calls.push({ file, args }); return child; },
    request: async ({ method = 'GET', url, headers }) => {
      assert.equal(headers.Authorization, BASIC);
      if (method === 'PUT') { calls.push({ url }); return { status: 200 }; }
      pings += 1;
      if (pings < 3) throw new Error('not yet');
      return { status: 200 };
    },
  });
  const status = await media.start();
  assert.equal(status.running, true);
  assert.equal(status.url, '/media', 'browsers use the proxy, never go2rtc directly');
  assert.deepEqual({ ...media.target() }, { apiUrl: API, authorization: BASIC });
  assert.equal(calls[0].file, bin);
  assert.ok(await media.registerStream('nvr_1_101', 'rtsp://u:p@h:554/Streaming/Channels/101'));
  assert.match(calls[1].url, /\/api\/streams\?name=nvr_1_101&src=rtsp%3A%2F%2Fu%3Ap%40h/);
  assert.ok(await media.registerStream('nvr_1_102', ['rtsp://a', 'ffmpeg:nvr_1_102#video=h264']));
  assert.match(calls[2].url, /name=nvr_1_102&src=rtsp%3A%2F%2Fa&src=ffmpeg%3Anvr_1_102%23video%3Dh264$/);

  child.emit('exit', 1);
  assert.equal(media.status().running, false);
  assert.equal(media.target(), null);
  media.stop();
});

test('a go2rtc that cannot be spawned is reported, not a crash', async () => {
  const { dir, bin } = await fakeBinary();
  const child = fakeChild();
  const errors = [];
  const media = createMediaServer({
    binPath: bin, apiUrl: API, configPath: path.join(dir, 'go2rtc.yaml'), credentials: CREDS,
    logger: { ...quiet, error: (m) => errors.push(m) },
    spawnFn: () => { setImmediate(() => child.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }))); return child; },
    request: async () => { throw new Error('down'); },
  });
  const started = Date.now();
  const status = await media.start();
  assert.equal(status.running, false);
  assert.match(status.reason, /could not run \(EACCES\)/);
  assert.ok(Date.now() - started < 1500, 'stops waiting once the process failed');
  assert.equal(errors.length, 1);
});

test('go2rtc output has camera passwords removed before logging', async () => {
  assert.equal(redactUrls('dial rtsp://admin:S3cret!pass@10.0.0.2:554/x failed'), 'dial rtsp://***@10.0.0.2:554/x failed');
  assert.equal(redactUrls('no url here'), 'no url here');
  const { dir, bin } = await fakeBinary();
  const child = fakeChild();
  const lines = [];
  const spawned = createMediaServer({
    binPath: bin, apiUrl: API, configPath: path.join(dir, 'go2rtc.yaml'), credentials: CREDS,
    logger: { info: (m) => lines.push(m), warn: (m) => lines.push(m), error() {} },
    spawnFn: () => child,
    request: (() => { let n = 0; return async () => { n += 1; if (n === 1) throw new Error('down'); return { status: 200 }; }; })(),
  });
  await spawned.start();
  child.stderr.emit('data', Buffer.from('error rtsp://admin:pw@1.2.3.4/x'));
  assert.ok(lines.some((l) => l.includes('rtsp://***@1.2.3.4')));
  assert.ok(!lines.some((l) => l.includes('pw@')));
});

test('go2rtc finds the ffmpeg this app brings along, also in a folder with spaces', () => {
  const bin = path.resolve('some folder', 'ffmpeg.exe');
  assert.deepEqual(envWithFfmpeg(bin, { Path: 'X', A: '1' }), { Path: `${path.dirname(bin)}${path.delimiter}X`, A: '1' });
  assert.equal(envWithFfmpeg('ffmpeg', { PATH: 'X' }), undefined, 'the one on the PATH is used as before');
  assert.equal(envWithFfmpeg('', {}), undefined);
});

test('a still picture of a running stream comes from go2rtc, small, with its password', async () => {
  const asked = [];
  const jpegBytes = Buffer.from([0xff, 0xd8, 1, 2, 0xff, 0xd9]);
  const media = createMediaServer({
    binPath: 'missing', apiUrl: API, configPath: 'unused', logger: quiet, credentials: CREDS,
    request: async (opts) => {
      asked.push(opts);
      if (opts.url.endsWith('/api')) return { status: 200 };
      return opts.url.includes('src=nvr_0a1b2c3d_102') ? { status: 200, body: jpegBytes } : { status: 500, body: Buffer.from('no') };
    },
  });
  assert.equal(await media.frameJpeg('nvr_0a1b2c3d_102', { width: 320 }), null, 'nothing before go2rtc runs');
  await media.start();
  assert.deepEqual(await media.frameJpeg('nvr_0a1b2c3d_102', { width: 320 }), jpegBytes);
  const call = asked.at(-1);
  assert.equal(call.url, `${API}/api/frame.jpeg?src=nvr_0a1b2c3d_102&width=320`);
  assert.equal(call.headers.Authorization, BASIC);
  assert.equal(await media.frameJpeg('nvr_0a1b2c3d_202', { width: 320 }), null, 'a failed answer gives nothing');
});
