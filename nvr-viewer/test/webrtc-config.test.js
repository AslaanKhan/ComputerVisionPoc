import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_WEBRTC_LISTEN, readWebrtcSettings, webrtcYaml } from '../src/media/webrtc-config.js';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { buildGo2rtcConfig, createMediaServer } from '../src/media/go2rtc.js';

const CREDS = Object.freeze({ username: 'u1', password: 'p1' });
const quiet = { info() {}, warn() {}, error() {} };
const fakeChild = () => Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
const fakeBinary = async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'go2rtc-webrtc-'));
  const bin = path.join(dir, 'go2rtc.exe');
  await writeFile(bin, '');
  return { dir, bin };
};

test('WebRTC is off unless NVR_APP_WEBRTC is exactly 1', () => {
  assert.equal(readWebrtcSettings({}).enabled, false);
  assert.equal(readWebrtcSettings({ NVR_APP_WEBRTC: 'yes' }).enabled, false);
  assert.equal(readWebrtcSettings({ NVR_APP_WEBRTC: ' 1 ' }).enabled, true);
});

test('the listen address is ":port" or "ip:port", else the default', () => {
  assert.equal(readWebrtcSettings({}).listen, DEFAULT_WEBRTC_LISTEN);
  assert.equal(readWebrtcSettings({ NVR_APP_WEBRTC_LISTEN: ':9555' }).listen, ':9555');
  assert.equal(readWebrtcSettings({ NVR_APP_WEBRTC_LISTEN: '127.0.0.1:28555' }).listen, '127.0.0.1:28555');
  for (const bad of [':0', ':70000', 'host:8555', '8555', ':8555"\napi:', '']) {
    assert.equal(readWebrtcSettings({ NVR_APP_WEBRTC_LISTEN: bad }).listen, DEFAULT_WEBRTC_LISTEN, bad);
  }
});

test('candidates keep valid host:port entries only, once each, at most four', () => {
  const { candidates } = readWebrtcSettings({
    NVR_APP_WEBRTC_CANDIDATES: '3.110.37.141:8555, nvr.example.com:443,3.110.37.141:8555,bad, x:0,"a":1,[2001:db8::1]:8555,a.b:1,c.d:2',
  });
  assert.deepEqual(candidates, ['3.110.37.141:8555', 'nvr.example.com:443', '[2001:db8::1]:8555', 'a.b:1']);
});

test('off: go2rtc gets no fixed WebRTC port (as before)', () => {
  assert.deepEqual(webrtcYaml(null), ['webrtc:', '  listen: ""']);
  assert.deepEqual(webrtcYaml(readWebrtcSettings({ NVR_APP_WEBRTC_CANDIDATES: '1.2.3.4:8555' })), ['webrtc:', '  listen: ""']);
});

test('on: go2rtc listens, announces the public address and asks no outside STUN server', () => {
  const settings = readWebrtcSettings({ NVR_APP_WEBRTC: '1', NVR_APP_WEBRTC_CANDIDATES: '3.110.37.141:8555' });
  const yaml = buildGo2rtcConfig('127.0.0.1:1984', CREDS, { webrtc: settings });
  assert.match(yaml, /webrtc:\n {2}listen: ":8555"\n {2}candidates:\n {4}- "3\.110\.37\.141:8555"\n {2}ice_servers: \[\]\nffmpeg:/);
  // The API stays private and password protected.
  assert.match(yaml, /api:\n {2}listen: "127\.0\.0\.1:1984"/);
  assert.match(yaml, /local_auth: true/);
});

test('on without candidates: no candidates block', () => {
  const yaml = webrtcYaml(readWebrtcSettings({ NVR_APP_WEBRTC: '1' })).join('\n');
  assert.doesNotMatch(yaml, /candidates/);
  assert.match(yaml, /ice_servers: \[\]/);
});

test('status says lowLatency only for a go2rtc this app started with WebRTC on', async () => {
  const { dir, bin } = await fakeBinary();
  const on = readWebrtcSettings({ NVR_APP_WEBRTC: '1' });
  const start = async (webrtc, { attach = false } = {}) => {
    let pings = 0;
    const media = createMediaServer({
      binPath: bin, apiUrl: 'http://127.0.0.1:1984', configPath: path.join(dir, 'go2rtc.yaml'), logger: quiet, webrtc,
      // attach: go2rtc already answers the first ping; else it answers once spawned
      request: async () => { pings += 1; if (!attach && pings === 1) throw new Error('down'); return { status: 200 }; },
      spawnFn: () => fakeChild(),
    });
    assert.equal(media.status().lowLatency, false); // not started yet
    return (await media.start()).lowLatency;
  };
  assert.equal(await start(on), true);
  assert.equal(await start(null), false);
  // A go2rtc that was already running keeps its own config: WebRTC may not be set up there.
  assert.equal(await start(on, { attach: true }), false);
});

test('a "stun:" candidate is refused: no outside STUN server is asked', () => {
  assert.deepEqual(readWebrtcSettings({ NVR_APP_WEBRTC_CANDIDATES: 'stun:8555,STUN:3478,1.2.3.4:8555' }).candidates, ['1.2.3.4:8555']);
});
