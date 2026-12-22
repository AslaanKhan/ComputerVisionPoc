// CP Plus play sessions (go2rtc reads them from the loopback server) and the retimer that
// makes another speed play at that speed. Fakes only; no recorder is contacted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  EARLY_STOP_SECS, MAX_BUFFERED_BYTES, bufferAllowance, createPlaybackSessions, stopOf,
} from '../src/cpplus/playback-sessions.js';
import { createStartTrim, packetTime } from '../src/cpplus/start-trim.js';
import { createRetimer, packDate, unpackDate } from '../src/cpplus/retime.js';
import { parseClock } from '../src/recordings/clock.js';
import { cpavPacket } from './helpers/cpplus-mock.js';

const quiet = { info() {}, warn() {}, error() {} };
const at = (text) => parseClock(text);
const NVR = Object.freeze({ id: '0a1b2c3d', name: 'Office', vendor: 'cpplus', host: '192.168.1.5' });
const NAME = 'nvr_0a1b2c3d_pb_1_1766316900_abcdef';

/** A DHAV packet recorded at `secs` with millisecond counter `counter`. */
function dhavAt(secs, counter) {
  const packet = Buffer.from(cpavPacket({ ms: counter }));
  packet.write('DHAV', 0, 'latin1');
  packet.writeUInt32LE(packDate(secs) >>> 0, 16);
  return packet;
}
const sum23 = (dhav) => { let s = 0; for (let i = 0; i < 23; i += 1) s += dhav[i]; return s & 0xff; };

test('DHAV dates pack and unpack (the real 21 Dec 2026 recording time)', () => {
  const secs = at('2026-12-21T11:35:01');
  assert.equal(unpackDate(packDate(secs)), secs);
});

test('a save starts on the last keyframe at or before the moment; packet times far off trim nothing', () => {
  const start = at('2026-12-21T11:40:00');
  const pkt = (secs, keyframe = false) => ({ video: true, keyframe, dhav: dhavAt(secs, 0) });
  assert.equal(packetTime(dhavAt(start, 0)), start);
  assert.equal(packetTime(Buffer.alloc(4)), null);
  const trim = createStartTrim(start);
  assert.deepEqual(trim(pkt(start - 3)), [], 'before any keyframe: dropped');
  const kf = pkt(start - 2, true);
  assert.deepEqual(trim(kf), []);
  const mid = pkt(start - 1);
  assert.deepEqual(trim(mid), []);
  const now = pkt(start);
  assert.deepEqual(trim(now), [kf, mid, now]);
  const after = pkt(start + 1);
  assert.deepEqual(trim(after), [after]);
  const other = createStartTrim(start);
  const offClock = pkt(start - 3600);
  assert.deepEqual(other(offClock), [offClock], 'another clock (an hour off): kept from the first packet');
});

test('the retimer leaves packets untouched at normal speed', () => {
  const retimer = createRetimer();
  const p = dhavAt(at('2026-12-21T11:35:01'), 40393);
  assert.equal(retimer.apply(p), p);
});

test('at 2× the packets are spaced half as far apart; at 1/2 twice as far; the checksum stays consistent', () => {
  const start = at('2026-12-21T11:35:01');
  const retimer = createRetimer();
  const first = retimer.apply(dhavAt(start, 1000));
  retimer.setRate(2);
  const fast = [1067, 1133, 1200].map((c) => retimer.apply(dhavAt(start, c)));
  retimer.setRate(0.5);
  const slow = retimer.apply(dhavAt(start, 1267));
  const ms = [first, ...fast, slow].map((p) => p.readUInt16LE(20));
  assert.deepEqual(ms.slice(1).map((m, i) => m - ms[i]), [34, 33, 33, 134]);
  // Byte 23 keeps its relation to the header (the original's sum plus what changed).
  const original = dhavAt(start, 1067);
  assert.equal((fast[0][23] - sum23(fast[0]) + 0x100) & 0xff, (original[23] - sum23(original) + 0x100) & 0xff);
});

test('the retimer says how far into the video its packets reach, in the video\'s own time', () => {
  const start = at('2026-12-21T11:35:01');
  const retimer = createRetimer();
  assert.equal(retimer.mediaSecs, 0);
  retimer.apply(dhavAt(start, 1000));
  retimer.apply(dhavAt(start, 1500));
  assert.equal(retimer.mediaSecs, 0.5);
  retimer.setRate(4);
  retimer.apply(dhavAt(start + 1, 2500)); // 1 s of recording at 4x
  assert.equal(retimer.mediaSecs, 0.75);
});

test('the retimer carries on over a counter wrap and across seconds', () => {
  const start = at('2026-12-21T11:35:59');
  const retimer = createRetimer();
  retimer.apply(dhavAt(start, 65500));
  retimer.setRate(4);
  const a = retimer.apply(dhavAt(start + 1, 100)); // 136 ms later, wrapped
  assert.equal(a.readUInt16LE(20), 65534, 'the counter moves on by 136 / 4');
  assert.equal(unpackDate(a.readUInt32LE(16)), start, 'still within the first output second');
  const later = Array.from({ length: 14 }, (_, i) => 400 + i * 300).map((c) => retimer.apply(dhavAt(start + 1 + Math.floor(c / 1000), c)));
  assert.equal(unpackDate(later.at(-1).readUInt32LE(16)), start + 1, '4336 ms of recording at 4× is 1084 ms later');
});

/** A fake live-video module: joinRecorded runs the open function at once and feeds the reader. */
function fakeVideo() {
  const joined = [];
  let handler = null;
  return {
    joined,
    serve: (...args) => handler(...args),
    attachRecorded(fn) { handler = fn; },
    recordedLink: () => ({ fake: true }),
    recordedSource: (nvrId, name, { download, audio }) => `ffmpeg:http://127.0.0.1:1/cpplus-playback/${nvrId}/${name}?token=t#input=${download ? 'cpplus' : 'cpplusrec'}#video=copy${audio ? '#audio=aac' : ''}`,
    joinRecorded(nvr, key, open, reader, opts) {
      const entry = { key, opts, reader, upstream: null, left: false };
      joined.push(entry);
      open().then((up) => {
        entry.upstream = up;
        up.on('packet', (p) => reader.onPacket(p));
        up.on('close', (err) => reader.onEnd(err));
      }, (err) => reader.onEnd(err));
      return () => { entry.left = true; };
    },
  };
}

function fakeRes() {
  const res = new EventEmitter();
  Object.assign(res, {
    status: null, chunks: [], ended: false, headersSent: false, writableLength: 0,
    writeHead(code) { this.status = code; this.headersSent = true; return this; },
    write(chunk) { this.chunks.push(chunk); return true; },
    end() { this.ended = true; return this; },
    destroy() { this.ended = true; },
  });
  return res;
}

function fakeUpstream() {
  const up = new EventEmitter();
  up.closed = false;
  up.sent = [];
  up.session = { closed: false, f4Send: (fields) => up.sent.push(fields) };
  up.request = { channel: 0, stream: 0, connectionId: '42' };
  up.stop = () => { up.closed = true; up.emit('close'); };
  return up;
}

const FILE = Object.freeze({ channel: 0, start: at('2026-12-21T11:35:01'), end: at('2026-12-21T12:59:42'), disk: 0, cluster: 7117, partition: 0 });

function setup({ files = [FILE] } = {}) {
  const video = fakeVideo();
  const upstream = fakeUpstream();
  const calls = { find: [], open: [] };
  const sessions = createPlaybackSessions({
    cpplus: { acquire: async () => ({ fake: 'session' }) },
    video,
    logger: quiet,
    find: async (session, q) => { calls.find.push(q); return { files, truncated: false }; },
    open: async (opts) => { calls.open.push(opts); return upstream; },
  });
  return { video, upstream, calls, sessions };
}

const settle = () => new Promise((r) => setImmediate(r));

test('a play session asks nothing until go2rtc reads it, then plays from the moment to the end of its file', async () => {
  const { video, upstream, calls, sessions } = setup();
  const start = at('2026-12-21T12:00:00');
  const source = sessions.create({ nvr: NVR, name: NAME, cameraNo: 1, start, end: start + 3 * 3600 });
  assert.match(source, /#input=cpplusrec#video=copy$/);
  assert.equal(calls.find.length, 0);
  const res = fakeRes();
  video.serve({}, res, NVR, NAME);
  await settle();
  assert.deepEqual(calls.find[0], { channel: 0, from: start, to: start + 3 * 3600 });
  assert.deepEqual([calls.open[0].start, calls.open[0].end, calls.open[0].kind, calls.open[0].file.cluster], [start, FILE.end, 'play', 7117]);
  assert.equal(video.joined[0].opts.lingerMs, 3000);
  // Speed and pause: noted until the recorder sends video, then the recorder is told; the
  // packets are retimed at once.
  const state = sessions.control(NAME, NVR.id, { rate: 8 });
  assert.deepEqual(state, { rate: 8, paused: false, running: true, mediaSecs: 0 }, 'no video sent yet: 8x from its start');
  sessions.control(NAME, NVR.id, { paused: true });
  assert.equal(upstream.sent.length, 0, 'nothing sent before the first packet');
  upstream.emit('packet', { video: true, audio: false, dhav: dhavAt(start, 100) });
  assert.deepEqual([upstream.sent[0].ParameterName.split('.').at(-1), upstream.sent[0].speed, upstream.sent[0].TransactionID], ['CtlSpeed', 8, 0]);
  assert.equal(upstream.sent[1].Pause, 0);
  upstream.emit('packet', { video: true, audio: false, dhav: dhavAt(start + 1, 1100) });
  const second = sessions.control(NAME, NVR.id, { rate: 2 });
  assert.equal(upstream.sent[2].speed, 2, 'sent at once while running');
  assert.equal(second.mediaSecs, 0.125, '1 s of recording at 8x is 0.125 s of video: 2x starts there');
  assert.equal(res.status, 200);
  assert.equal(res.chunks.length, 2);
  assert.equal(sessions.control(NAME, NVR.id, { paused: false }).mediaSecs, undefined, 'only a speed change says where it starts');
  assert.throws(() => sessions.control(NAME, NVR.id, { rate: 3 }), /Unsupported/);
  assert.equal(sessions.control(NAME, 'ffffffff', { rate: 2 }), null, 'another recorder cannot steer it');
});

test('the end of the range ends the session: go2rtc reconnecting gets 410, not a replay', async () => {
  const { video, upstream, sessions } = setup();
  sessions.create({ nvr: NVR, name: NAME, cameraNo: 1, start: FILE.start, end: FILE.start + 600 });
  const res = fakeRes();
  video.serve({}, res, NVR, NAME);
  await settle();
  upstream.emit('packet', { video: true, audio: false, dhav: dhavAt(FILE.start, 0) });
  upstream.emit('endOfData');
  upstream.stop();
  assert.ok(res.ended);
  const again = fakeRes();
  video.serve({}, again, NVR, NAME);
  assert.equal(again.status, 410);
  assert.equal(sessions.info(NAME).ended, true);
});

test('nothing recorded from that moment answers 404 to go2rtc; unknown sessions too', async () => {
  const { video, sessions } = setup({ files: [] });
  sessions.create({ nvr: NVR, name: NAME, cameraNo: 1, start: FILE.start, end: FILE.start + 60 });
  const res = fakeRes();
  video.serve({}, res, NVR, NAME);
  await settle();
  await settle();
  assert.equal(res.status, 404);
  assert.match(sessions.info(NAME).problem, /Nothing was recorded/);
  const other = fakeRes();
  video.serve({}, other, NVR, 'nvr_0a1b2c3d_pb_1_1766316900_000000');
  assert.equal(other.status, 404);
});

test('a download session uses PlayBack.download over the asked range and is never retimed', async () => {
  const { video, upstream, calls, sessions } = setup();
  const start = at('2026-12-21T12:00:00');
  const source = sessions.create({ nvr: NVR, name: NAME, cameraNo: 1, start, end: start + 60, kind: 'download' });
  assert.match(source, /#input=cpplus#video=copy$/);
  const res = fakeRes();
  video.serve({}, res, NVR, NAME);
  await settle();
  assert.deepEqual([calls.find[0].to, calls.open[0].kind, calls.open[0].end], [start + 60, 'download', start + 60]);
  assert.equal(calls.open[0].start, start - 4, 'asked 4 s early, for the keyframe before the moment');
  assert.equal(sessions.control(NAME, NVR.id, { rate: 2 }), null, 'no speed on a download');
  // 11:59:56 (a keyframe, dropped), 11:59:58 (a keyframe, held), then the asked moment.
  const early = { video: true, audio: false, keyframe: true, dhav: dhavAt(start - 4, 1) };
  const kf = { video: true, audio: false, keyframe: true, dhav: dhavAt(start - 2, 2) };
  const p = { video: true, audio: false, keyframe: false, dhav: dhavAt(start - 1, 3) };
  const packet = dhavAt(start, 5);
  [early, kf, p].forEach((x) => upstream.emit('packet', x));
  assert.equal(res.chunks.length, 0, 'held until the asked moment');
  upstream.emit('packet', { video: true, audio: false, keyframe: false, dhav: packet });
  assert.deepEqual(res.chunks, [kf.dhav, p.dhav, packet], 'from the last keyframe before it, never retimed');
  assert.equal(sessions.firstSent(NAME, NVR.id), start - 2, 'the saved video starts with that keyframe');
  assert.equal(sessions.firstSent(NAME, 'ffffffff'), null);
});

test('a save never asks before the start of the recording\'s file, and a file that starts later is kept whole', async () => {
  const { video, upstream, calls, sessions } = setup();
  sessions.create({ nvr: NVR, name: NAME, cameraNo: 1, start: FILE.start + 1, end: FILE.start + 61, kind: 'download' });
  const res = fakeRes();
  video.serve({}, res, NVR, NAME);
  await settle();
  assert.equal(calls.open[0].start, FILE.start);
  const first = dhavAt(FILE.start + 2, 1);
  upstream.emit('packet', { video: true, audio: false, keyframe: false, dhav: first });
  assert.deepEqual(res.chunks, [first]);
});

test('fast playback may fall further behind before go2rtc\'s reader is dropped', () => {
  assert.equal(bufferAllowance({ kind: 'play', rate: 1 }), MAX_BUFFERED_BYTES);
  assert.equal(bufferAllowance({ kind: 'play', rate: 0.125 }), MAX_BUFFERED_BYTES);
  assert.equal(bufferAllowance({ kind: 'play', rate: 2 }), 2 * MAX_BUFFERED_BYTES);
  assert.equal(bufferAllowance({ kind: 'play', rate: 8 }), 32 * 1024 * 1024, 'capped');
  assert.equal(bufferAllowance({ kind: 'download', rate: 8 }), MAX_BUFFERED_BYTES);
});

test('a reader too far behind is dropped and logged with its session; a second start of a session says so', async () => {
  const lines = [];
  const logger = { info: (m) => lines.push(m), warn: (m) => lines.push(m), error() {} };
  const video = fakeVideo();
  const upstream = fakeUpstream();
  const sessions = createPlaybackSessions({
    cpplus: { acquire: async () => ({}) }, video, logger,
    find: async () => ({ files: [FILE], truncated: false }), open: async () => upstream,
  });
  sessions.create({ nvr: NVR, name: NAME, cameraNo: 1, start: FILE.start, end: FILE.start + 600 });
  const res = fakeRes();
  video.serve({}, res, NVR, NAME);
  await settle();
  assert.match(lines[0], new RegExp(`playing camera 1 on Office from 2026-12-21T11:35:01 \\(file 2026-12-21T11:35:01 to 2026-12-21T12:59:42; ${NAME}\\)\\.$`));
  res.writableLength = MAX_BUFFERED_BYTES + 1;
  upstream.emit('packet', { video: true, audio: false, dhav: dhavAt(FILE.start, 0) });
  assert.equal(res.ended, true);
  assert.match(lines[1], /fell 8 MB behind at 1x and was dropped/);
  video.serve({}, fakeRes(), NVR, NAME);
  await settle();
  assert.match(lines[2], /, again \(start 2\)\)\.$/);
});

test('closing a session stops its recording on the recorder; closing a recorder closes all of its sessions', async () => {
  const { video, upstream, sessions } = setup();
  sessions.create({ nvr: NVR, name: NAME, cameraNo: 1, start: FILE.start, end: FILE.start + 60 });
  video.serve({}, fakeRes(), NVR, NAME);
  await settle();
  assert.equal(sessions.close(NAME), true);
  assert.ok(upstream.closed);
  sessions.create({ nvr: NVR, name: NAME, cameraNo: 1, start: FILE.start, end: FILE.start + 60 });
  sessions.closeRecorder(NVR.id);
  assert.equal(sessions.size(), 0);
  assert.throws(() => sessions.create({ nvr: NVR, name: 'bad', cameraNo: 1, start: 1, end: 2 }), /Not a play stream name/);
});

test('speed or pause on a closed session is refused and sends nothing to the recorder', async () => {
  const { video, upstream, sessions } = setup();
  sessions.create({ nvr: NVR, name: NAME, cameraNo: 1, start: FILE.start, end: FILE.start + 600 });
  video.serve({}, fakeRes(), NVR, NAME);
  await settle();
  upstream.emit('packet', { video: true, audio: false, dhav: dhavAt(FILE.start, 0) });
  const sentBefore = upstream.sent.length;
  sessions.close(NAME);
  assert.equal(sessions.control(NAME, NVR.id, { rate: 4 }), null);
  assert.equal(sessions.control(NAME, NVR.id, { paused: true }), null);
  assert.equal(upstream.sent.filter((f) => /CtlSpeed|Pause/.test(f.ParameterName ?? '')).length, 0);
  assert.ok(upstream.sent.length >= sentBefore);
});

test('where a play session stopped: early when the recorder ended it well before the end asked for', () => {
  const playing = { start: FILE.start, end: FILE.end };
  assert.equal(stopOf({ playing: null, lastSecs: null, rate: 1 }), null, 'never started');
  assert.deepEqual(stopOf({ playing, lastSecs: FILE.end - 2, rate: 8 }), { early: false, at: FILE.end - 2, rate: 8 }, 'at the end of its file');
  assert.deepEqual(stopOf({ playing, lastSecs: FILE.end - EARLY_STOP_SECS - 1, rate: 8 }).early, true);
  assert.deepEqual(stopOf({ playing, lastSecs: null, rate: 8 }), { early: true, at: FILE.start, rate: 8 }, 'sent nothing: from its start');
});

test('a fast playback the recorder ends early says where, logs it, and the page can ask', async () => {
  // Seen on NVR001 (22 Dec 2026): at 8x the recorder sent about a second from 17:58:30 and
  // then its end mark, although the file runs on (1x and 2x play there).
  const lines = [];
  const logger = { info: (m) => lines.push(m), warn: (m) => lines.push(m), error() {} };
  const video = fakeVideo();
  const upstream = fakeUpstream();
  const sessions = createPlaybackSessions({
    cpplus: { acquire: async () => ({}) }, video, logger,
    find: async () => ({ files: [FILE], truncated: false }), open: async () => upstream,
  });
  const start = at('2026-12-21T12:00:00');
  sessions.create({ nvr: NVR, name: NAME, cameraNo: 1, start, end: start + 3 * 3600 });
  sessions.control(NAME, NVR.id, { rate: 8 });
  video.serve({}, fakeRes(), NVR, NAME);
  await settle();
  assert.deepEqual(sessions.status(NAME, NVR.id), { running: true, ended: false, rate: 8, stop: null });
  upstream.emit('packet', { video: true, audio: false, dhav: dhavAt(start, 100) });
  upstream.emit('packet', { video: false, audio: true, dhav: dhavAt(start + 5, 200) });
  upstream.emit('packet', { video: true, audio: false, dhav: dhavAt(start + 1, 1100) });
  upstream.emit('endOfData');
  upstream.stop();
  const status = sessions.status(NAME, NVR.id);
  assert.deepEqual(status, { running: false, ended: true, rate: 8, stop: { early: true, at: start + 1, rate: 8 } }, 'sound packets do not count');
  assert.match(lines.at(-1), /stopped sending at 2026-12-21T12:00:01 at 8x, 60 min before the end of its file/);
  assert.equal(sessions.status(NAME, 'ffffffff'), null, 'only its own recorder may ask');
});

test('a play session closed by the page, or that reached the end of its file, is not an early stop', async () => {
  const { video, upstream, sessions } = setup();
  sessions.create({ nvr: NVR, name: NAME, cameraNo: 1, start: FILE.end - 30, end: FILE.end + 3600 });
  video.serve({}, fakeRes(), NVR, NAME);
  await settle();
  upstream.emit('packet', { video: true, audio: false, dhav: dhavAt(FILE.end - 1, 0) });
  upstream.emit('endOfData');
  upstream.stop();
  assert.equal(sessions.status(NAME, NVR.id).stop.early, false);
  const other = setup();
  other.sessions.create({ nvr: NVR, name: NAME, cameraNo: 1, start: FILE.start, end: FILE.start + 600 });
  other.video.serve({}, fakeRes(), NVR, NAME);
  await settle();
  other.upstream.stop(); // no end mark, no error: ours (no reader left)
  assert.equal(other.sessions.status(NAME, NVR.id).stop, null);
  const download = setup();
  download.sessions.create({ nvr: NVR, name: NAME, cameraNo: 1, start: FILE.start, end: FILE.start + 60, kind: 'download' });
  assert.equal(download.sessions.status(NAME, NVR.id), null, 'saves have no status');
});
