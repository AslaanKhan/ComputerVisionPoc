import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  NOTES, RTC_CONNECT_MS, attachLowDelay, codecOfMse, codecOfName, delayBadge, isLowDelayWanted, livePlayerUrl, receiverCodecs, rtcPlan, setLowDelayWanted,
} from '../public/js/live-webrtc.js';

const H265 = 'video/mp4; codecs="hvc1.1.6.L153.B0,mp4a.40.2"';
const H264 = 'video/mp4; codecs="avc1.640029"';
const both = new Set(['h264', 'h265']);
const h264Only = new Set(['h264']);

test('reads the video format from go2rtc\'s MSE answer', () => {
  assert.equal(codecOfMse(H265), 'h265');
  assert.equal(codecOfMse('video/mp4; codecs="hev1.1.6.L93.B0"'), 'h265');
  assert.equal(codecOfMse(H264), 'h264');
  assert.equal(codecOfMse('video/mp4; codecs="mp4a.40.2"'), '');
  assert.equal(codecOfMse(undefined), '');
});

test('lists the WebRTC video formats this browser can receive', () => {
  const caps = { codecs: [{ mimeType: 'video/VP8' }, { mimeType: 'video/H264' }, { mimeType: 'video/H265' }] };
  assert.deepEqual([...receiverCodecs(() => caps)].sort(), ['h264', 'h265']);
  assert.deepEqual([...receiverCodecs(() => ({ codecs: [{ mimeType: 'video/H264' }] }))], ['h264']);
  assert.equal(receiverCodecs(() => null).size, 0);
  assert.equal(receiverCodecs(() => { throw new Error('no WebRTC'); }).size, 0);
});

test('reads the camera\'s own format as the recorder names it', () => {
  assert.equal(codecOfName('H.265'), 'h265');
  assert.equal(codecOfName('HEVC'), 'h265');
  assert.equal(codecOfName('H.264+'), 'h264');
  assert.equal(codecOfName('MJPEG'), '');
  assert.equal(codecOfName(undefined), '');
});

test('tries WebRTC for H.264 on any WebRTC browser', () => {
  assert.deepEqual(rtcPlan(H264, h264Only, { source: 'h264' }), { tryRtc: true, delay: 'trying', note: NOTES.trying });
});

test('never tries WebRTC when MSE plays the server\'s conversion or the camera format is unknown', () => {
  assert.deepEqual(rtcPlan(H264, both, { source: 'h265' }), { tryRtc: false, delay: 'standard', note: NOTES.converted });
  assert.equal(rtcPlan(H264, both, { source: '' }).note, NOTES.format);
  assert.equal(rtcPlan(H264, both).tryRtc, false);
});

test('never asks for WebRTC for H.265 a browser cannot receive (go2rtc would transcode)', () => {
  const plan = rtcPlan(H265, h264Only, { source: 'h265' });
  assert.equal(plan.tryRtc, false);
  assert.equal(plan.delay, 'standard');
  assert.equal(plan.note, NOTES.h265Browser);
  assert.equal(rtcPlan(H265, both, { source: 'h265' }).tryRtc, true);
});

test('unknown formats and earlier failures stay on standard delay', () => {
  assert.equal(rtcPlan('video/mp4; codecs="mp4a.40.2"', both, { source: 'h264' }).note, NOTES.format);
  assert.equal(rtcPlan(H264, new Set(), { source: 'h264' }).tryRtc, false);
  assert.deepEqual(rtcPlan(H264, both, { source: 'h264', failedNote: NOTES.blocked }),
    { tryRtc: false, delay: 'standard', note: NOTES.blocked });
});

test('player address: low-delay page only when the server offers it and the browser wants it', () => {
  const media = { url: '/media', lowLatency: true };
  const sub = { stream: 'nvr_0a1b2c3d_102', codec: 'H.265' };
  assert.equal(livePlayerUrl(media, sub, true), 'live-rtc.html?src=nvr_0a1b2c3d_102&codec=h265');
  assert.equal(livePlayerUrl(media, sub, false), 'media/stream.html?src=nvr_0a1b2c3d_102&mode=mse');
  assert.equal(livePlayerUrl({ url: '/media', lowLatency: false }, sub, true), 'media/stream.html?src=nvr_0a1b2c3d_102&mode=mse');
  assert.equal(livePlayerUrl(media, { stream: 'a&b=c' }, true), 'live-rtc.html?src=a%26b%3Dc&codec=unknown');
});

test('badge words: low, standard with its reason, plain Live while trying', () => {
  assert.deepEqual(delayBadge({ delay: 'low', note: '' }), { text: 'Live · low delay', title: NOTES.low });
  assert.deepEqual(delayBadge({ delay: 'standard', note: NOTES.blocked }), { text: 'Live · standard delay', title: NOTES.blocked });
  assert.deepEqual(delayBadge({ delay: 'trying', note: '' }), { text: 'Live', title: NOTES.trying });
  assert.equal(delayBadge(null), null);
});

test('the preference is kept per browser and survives a broken storage', () => {
  const data = new Map();
  const storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: (k) => data.delete(k) };
  assert.equal(isLowDelayWanted(storage), false);
  setLowDelayWanted(true, storage);
  assert.equal(isLowDelayWanted(storage), true);
  setLowDelayWanted(false, storage);
  assert.equal(isLowDelayWanted(storage), false);
  const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
  assert.equal(isLowDelayWanted(broken), false);
  assert.doesNotThrow(() => setLowDelayWanted(true, broken));
  assert.equal(isLowDelayWanted(null), false);
});

/** A stand-in for go2rtc's <video-stream>: the methods attachLowDelay wraps, recording calls. */
function fakePlayer() {
  const calls = [];
  const proto = {
    onopen() { calls.push('open'); this.onmessage = { mse: () => {} }; return ['mse']; },
    onwebrtc() {
      calls.push('webrtc');
      const pc = Object.assign(new EventEmitter(), { connectionState: 'new', close() { calls.push('close'); } });
      pc.addEventListener = pc.on;
      this.pc = pc;
    },
    onpcvideo(video) {
      calls.push(`pcvideo:${this.mseCodecs || 'none'}`);
      this.pcState = video.srcObject.getVideoTracks().length > 0 || !this.mseCodecs ? 1 : 3;
    },
  };
  const player = Object.create(proto);
  player.pc = null;
  player.mseCodecs = '';
  return { player, calls };
}

const deliver = (player, msg) => Object.values(player.onmessage).forEach((fn) => fn(msg));
const videoWith = (tracks) => ({ srcObject: { getVideoTracks: () => Array.from({ length: tracks }, () => ({})) } });
/** A clock the test moves by hand, for the connect timeout. */
function manualClock() {
  const pending = new Set();
  return {
    later: (fn, ms) => { const t = { fn, ms }; pending.add(t); return t; },
    cancel: (t) => pending.delete(t),
    fireAll: () => { const due = [...pending]; pending.clear(); due.forEach((t) => t.fn()); },
    size: () => pending.size,
  };
}

test('starts WebRTC after MSE names an allowed format, and prefers it once it has video', () => {
  const { player, calls } = fakePlayer();
  const states = [];
  const clock = manualClock();
  attachLowDelay(player, { rtcCodecs: both, source: 'h265', onState: (s) => states.push(s.delay), ...clock });
  assert.equal(player.media, 'video', 'WebRTC never asks for sound (that could start a transcode)');
  player.onopen();
  player.mseCodecs = H265;
  deliver(player, { type: 'mse', value: H265 });
  assert.deepEqual(calls, ['open', 'webrtc']);
  player.pc.connectionState = 'connected';
  player.pc.emit('connectionstatechange');
  assert.equal(clock.size(), 0, 'a connected WebRTC stops its timeout');
  player.onpcvideo(videoWith(1));
  // go2rtc's own rule keeps MSE when it carries sound; the low-delay player clears that.
  assert.deepEqual(calls, ['open', 'webrtc', 'pcvideo:none']);
  assert.deepEqual(states, ['trying', 'low']);
});

test('stays on MSE without asking for WebRTC when the browser lacks H.265', () => {
  const { player, calls } = fakePlayer();
  const states = [];
  attachLowDelay(player, { rtcCodecs: h264Only, source: 'h265', onState: (s) => states.push(s) });
  player.onopen();
  deliver(player, { type: 'mse', value: H265 });
  assert.deepEqual(calls, ['open']);
  assert.deepEqual(states, [{ delay: 'standard', note: NOTES.h265Browser }]);
});

test('WebRTC that drops is tried once more, then the tile stays on standard delay', () => {
  const { player, calls } = fakePlayer();
  const states = [];
  attachLowDelay(player, { rtcCodecs: both, source: 'h264', onState: (s) => states.push(s), ...manualClock() });
  const dropOnce = (state) => {
    player.onopen(); // go2rtc's player reconnects its WebSocket after a failed WebRTC
    deliver(player, { type: 'mse', value: H264 });
    player.pc.connectionState = state;
    player.pc.emit('connectionstatechange');
    player.pc = null;
  };
  dropOnce('disconnected');
  dropOnce('failed');
  assert.deepEqual(states.at(-1), { delay: 'standard', note: NOTES.blocked });
  player.onopen();
  deliver(player, { type: 'mse', value: H264 });
  assert.deepEqual(calls, ['open', 'webrtc', 'open', 'webrtc', 'open']);
  assert.deepEqual(states.at(-1), { delay: 'standard', note: NOTES.blocked });

  const refused = fakePlayer();
  const seen = [];
  attachLowDelay(refused.player, { rtcCodecs: both, source: 'h264', onState: (s) => seen.push(s) });
  refused.player.onopen();
  deliver(refused.player, { type: 'error', value: 'webrtc/offer: codecs not matched' });
  assert.deepEqual(seen, [{ delay: 'standard', note: NOTES.refused }]);
  deliver(refused.player, { type: 'error', value: 'streams: dial tcp: i/o timeout' });
  assert.equal(seen.length, 1);
});

test('WebRTC that has not connected in time is closed; MSE keeps playing', () => {
  const { player, calls } = fakePlayer();
  const states = [];
  const clock = manualClock();
  attachLowDelay(player, { rtcCodecs: both, source: 'h264', onState: (s) => states.push(s), ...clock });
  player.onopen();
  deliver(player, { type: 'mse', value: H264 });
  assert.equal(clock.size(), 1);
  clock.fireAll();
  assert.deepEqual(calls, ['open', 'webrtc', 'close']);
  assert.equal(player.pc, null);
  assert.equal(player.pcState, 3);
  assert.deepEqual(states.at(-1), { delay: 'standard', note: NOTES.blocked });
  assert.ok(RTC_CONNECT_MS >= 10_000);
});

test('WebRTC without video does not take over from MSE', () => {
  const { player, calls } = fakePlayer();
  const states = [];
  attachLowDelay(player, { rtcCodecs: both, source: 'h264', onState: (s) => states.push(s), ...manualClock() });
  player.onopen();
  player.mseCodecs = H264;
  deliver(player, { type: 'mse', value: H264 });
  player.onpcvideo(videoWith(0));
  assert.deepEqual(calls, ['open', 'webrtc', `pcvideo:${H264}`]);
  assert.deepEqual(states.at(-1), { delay: 'standard', note: NOTES.format });
});
