// Browser side of live alerts and talk: alert lines, the per-computer notification choice,
// trigger results, G.711 and the talk socket address.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alertText, isNews, notifyPreference } from '../public/js/alerts/alert-center.js';
import { resultLines } from '../public/js/alerts/live-alerts-dialog.js';
import { decodeMulaw, downsampleTo8k, encodeMulaw, linearToMulaw, mulawToLinear } from '../public/js/talk/g711.js';
import { framer, talkUrl } from '../public/js/talk/talk-dialog.js';

test('alerts read plainly; the end of an alert gives no new message', () => {
  assert.equal(alertText({ recorder: 'Shop', cameraNo: 3, label: 'Motion', state: 'start' }), 'Motion · Shop, camera 3');
  assert.equal(alertText({ recorder: 'Shop', cameraNo: null, label: 'Disk full or disk error', state: 'stop' }), 'Disk full or disk error ended · Shop');
  assert.equal(isNews({ state: 'stop' }), false);
  assert.deepEqual(resultLines([{ trigger: 'VMD-1', status: 'added' }, { trigger: 'VMD-2', status: 'failed', message: 'busy' }]),
    ['VMD-1: now notifies this app', 'VMD-2: could not be changed (busy)']);
});

test('desktop notifications are off until this person turns them on and the browser allows it', async () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  const N = Object.assign(function Notification() {}, { permission: 'default', requestPermission: async () => { N.permission = 'granted'; return 'granted'; } });
  const prefs = notifyPreference(storage, N);
  assert.equal(prefs.on(), false);
  assert.equal(await prefs.turnOn(), true);
  assert.equal(prefs.on(), true);
  prefs.turnOff();
  assert.equal(prefs.on(), false);
  const refused = Object.assign(function Notification() {}, { permission: 'denied', requestPermission: async () => 'denied' });
  assert.equal(await notifyPreference(storage, refused).turnOn(), false);
  assert.equal(notifyPreference(storage, undefined).supported, false);
});

test('G.711 µ-law: known values, a round trip within the codec\'s step, 48 kHz down to 8 kHz', () => {
  assert.equal(linearToMulaw(0), 0xff);
  assert.equal(linearToMulaw(-1), 0x7f);
  assert.equal(mulawToLinear(0xff), 0);
  assert.equal(linearToMulaw(32767), 0x80);
  for (const s of [100, -100, 1000, -5000, 20000, -32000]) {
    const back = mulawToLinear(linearToMulaw(s));
    assert.ok(Math.abs(back - s) <= Math.max(8, Math.abs(s) * 0.07), `${s} -> ${back}`);
  }
  const tone = Float32Array.from({ length: 480 }, (_, i) => Math.sin((2 * Math.PI * 400 * i) / 48000) * 0.5);
  const low = downsampleTo8k(tone, 48000);
  assert.equal(low.length, 80);
  const decoded = decodeMulaw(encodeMulaw(low));
  assert.ok(Math.abs(decoded[20] - low[20] / 32768) < 0.02);
});

test('talk audio goes out in 160-byte frames; the socket is on this app, never the gateway', () => {
  const frames = [];
  const push = framer((f) => frames.push(f.length));
  push(new Uint8Array(100));
  push(new Uint8Array(300));
  assert.deepEqual(frames, [160, 160]);
  assert.equal(talkUrl('c0ffee01', 2, null, 'https://nvr.example/app/'), 'wss://nvr.example/app/api/nvrs/c0ffee01/talk/2');
  assert.equal(talkUrl('c0ffee01', 1, null, 'http://127.0.0.1:8787/'), 'ws://127.0.0.1:8787/api/nvrs/c0ffee01/talk/1');
});
