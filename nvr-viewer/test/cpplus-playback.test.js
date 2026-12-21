// CP Plus recordings over the private protocol: the requests KVMS sent to the real recorder
// (capture of 21 Dec 2026), against a fake recorder on the loopback only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectDirect } from '../src/cpplus/session.js';
import { directSubChannel, passiveLink } from '../src/cpplus/media.js';
import { buildF4 } from '../src/cpplus/f4.js';
import { createSubChannelParser } from '../src/cpplus/cpav.js';
import { openRecorded, playbackControls } from '../src/cpplus/playback.js';
import {
  playbackDownload, playbackGeneral, playbackPause, playbackSpeed, playbackStop, playbackTime,
} from '../src/cpplus/playback-f4.js';
import { fileAt, findFiles, findTime, parseFileInfo } from '../src/cpplus/media-find.js';
import { parseClock } from '../src/recordings/clock.js';
import { cpavPacket, startMockRecorder } from './helpers/cpplus-mock.js';

const quiet = { info() {}, warn() {}, error() {} };
const at = (text) => parseClock(text);

/** One infos[] entry exactly as the real recorder answered findNextFile (15:55:44). */
const REAL_INFO = Object.freeze({
  Channel: 0, Cluster: 7117, CutLength: 636293120, Disk: 0, EndTime: '2026-12-21 12:59:42',
  FilePath: '/mnt/dvr/2026-12-21/0/dav/11/0/0/7117/11.35.01-12.59.42[R][0@0][0].dav', Flags: ['Timing'],
  Length: 636293120, Partition: 0, StartTime: '2026-12-21 11:35:01', Type: 'dav', VideoStream: 'Main',
});

/** Wraps a payload in one bb (recorded video) transport frame; channel is 1-based in byte 8. */
function bbFrame(payload, channel = 1) {
  const header = Buffer.alloc(32);
  header[0] = 0xbb;
  header[1] = 0x11;
  header.writeUInt32LE(payload.length, 4);
  header[8] = channel;
  return Buffer.concat([header, payload]);
}

const waitFor = async (check, ms = 2000) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
};

test('playback times use the "&" form without zero padding', () => {
  assert.equal(playbackTime(at('2026-12-21T11:35:01')), '2026&12&21&11&35&1');
  assert.equal(playbackTime(at('2026-12-21T14:00:00')), '2026&12&21&14&0&0');
  assert.equal(findTime(at('2026-12-21T09:05:07')), '2026-12-21 09:05:07');
});

test('PlayBack.General is the captured request minus cipher/salt, with a 1-based channel and no closing blank line', () => {
  const file = parseFileInfo(REAL_INFO);
  const fields = playbackGeneral({ channel: 0, connectionId: '4442303', start: file.start, end: file.end, file });
  const body = buildF4({ TransactionID: 154, ...fields }).subarray(32).toString('latin1');
  assert.equal(body, 'TransactionID:154\r\nMethod:GetParameterNames\r\nParameterName:Dahua.Device.Network.PlayBack.General\r\n'
    + 'channel:1\r\nConnectionID:4442303\r\nStartTime:2026&12&21&11&35&1\r\nEndTime:2026&12&21&12&59&42\r\n'
    + 'DriveNo:0\r\nClusterNo:7117\r\nHint:0\r\nType:0\r\nIFrames:0\r\nIsTime:1\r\nOffLength:0\r\nDirection:0\r\nRecordStream:0\r\n');
  assert.doesNotMatch(body, /cipher|salt/);
});

test('PlayBack.download matches the capture (Ukey empty, no IFrames/Direction, no blank line)', () => {
  const file = { disk: 0, cluster: 7444, partition: 0 };
  const fields = playbackDownload({ channel: 1, connectionId: '7913558', start: at('2026-12-21T13:36:04'), end: at('2026-12-21T13:37:08'), file });
  const body = buildF4({ TransactionID: 472, ...fields }).subarray(32).toString('latin1');
  assert.equal(body, 'TransactionID:472\r\nMethod:GetParameterNames\r\nParameterName:Dahua.Device.Network.PlayBack.download\r\n'
    + 'channel:2\r\nConnectionID:7913558\r\nStartTime:2026&12&21&13&36&4\r\nEndTime:2026&12&21&13&37&8\r\n'
    + 'DriveNo:0\r\nClusterNo:7444\r\nHint:0\r\nType:0\r\nIsTime:1\r\nOffLength:0\r\nRecordStream:0\r\nUkey:\r\n');
  assert.match(buildF4({ TransactionID: 1, ...playbackStop({ channel: 0, connectionId: 5 }) }).toString('latin1'), /ConnectionID:5\r\n\r\n$/);
});

test('speed maps to speed/speedMode as KVMS sent it, and Pause:0 pauses while Pause:1 resumes', () => {
  const ids = { channel: 0, connectionId: '9930751' };
  const pick = (rate) => { const f = playbackSpeed({ ...ids, rate }); return [f.TransactionID, f.speed, f.speedMode, f.position]; };
  assert.deepEqual(pick(8), [0, 8, 0, 0]);
  assert.deepEqual(pick(1), [0, 1, 0, 0]);
  assert.deepEqual(pick(0.5), [0, 2, 1, 0]);
  assert.deepEqual(pick(0.125), [0, 8, 1, 0]);
  assert.throws(() => playbackSpeed({ ...ids, rate: 3 }), /Unsupported/);
  assert.equal(playbackPause({ ...ids, paused: true }).Pause, 0);
  assert.equal(playbackPause({ ...ids, paused: false }).Pause, 1);
  assert.equal(buildF4(playbackPause({ ...ids, paused: true })).subarray(32).toString('latin1'),
    'TransactionID:0\r\nMethod:GetParameterNames\r\nParameterName:Dahua.Device.Network.PlayBack.Pause\r\nchannel:1\r\nConnectionID:9930751\r\nPause:0\r\n\r\n');
});

test('the real findNextFile entry parses, and fileAt picks the file that holds a moment', () => {
  const file = parseFileInfo(REAL_INFO);
  assert.equal(file.start, at('2026-12-21T11:35:01'));
  assert.equal(file.end, at('2026-12-21T12:59:42'));
  assert.deepEqual([file.disk, file.cluster, file.partition, file.type, file.videoStream], [0, 7117, 0, 'continuous', 'Main']);
  assert.equal(parseFileInfo({ StartTime: 'garbage' }), null);
  assert.equal(parseFileInfo({ ...REAL_INFO, Flags: ['Event'], Events: ['VideoMotion'] }).type, 'motion');
  const second = parseFileInfo({ ...REAL_INFO, StartTime: '2026-12-21 13:01:29', EndTime: '2026-12-21 14:00:00', Cluster: 7443 });
  assert.equal(fileAt([file, second], at('2026-12-21T13:29:30')).cluster, 7443);
  assert.equal(fileAt([file, second], at('2026-12-21T13:00:00')).cluster, 7443, 'a gap plays from the next file');
  assert.equal(fileAt([file], at('2026-12-21T15:00:00')), null);
});

test('findFiles sends the KVMS sequence and condition, reads every page, then closes and destroys', async () => {
  const sent = [];
  const page = (n) => Array.from({ length: n }, (_, i) => ({ ...REAL_INFO, StartTime: `2026-12-21 10:${String(i).padStart(2, '0')}:00`, EndTime: `2026-12-21 10:${String(i).padStart(2, '0')}:30` }));
  let pages = 0;
  const session = {
    rpc: async (method, params, extra) => {
      sent.push({ method, params, object: extra?.object });
      if (method === 'mediaFileFind.factory.create') return { result: 1273685840 };
      if (method === 'mediaFileFind.findFile') return { result: true };
      if (method === 'mediaFileFind.findNextFile') { pages += 1; return { result: true, params: { found: pages === 1 ? 32 : 3, infos: page(pages === 1 ? 32 : 3) } }; }
      return { result: true };
    },
  };
  const found = await findFiles(session, { channel: 0, from: at('2026-12-21T00:00:00'), to: at('2026-12-21T23:59:59') });
  assert.equal(found.files.length, 35);
  assert.equal(found.truncated, false);
  assert.deepEqual(sent.map((s) => s.method), ['mediaFileFind.factory.create', 'mediaFileFind.findFile', 'mediaFileFind.findNextFile',
    'mediaFileFind.findNextFile', 'mediaFileFind.close', 'mediaFileFind.destroy']);
  assert.deepEqual(sent[1].params, { condition: { Channel: 0, EndTime: '2026-12-21 23:59:59', Flags: ['*'], StartTime: '2026-12-21 00:00:00', Types: ['dav'], VideoStream: 'Main' } });
  assert.equal(sent[1].object, 1273685840);
  assert.deepEqual(sent[2].params, { count: 32, object: 1273685840, this: 1273685840 });
  assert.deepEqual(sent[4].params, { this: 1273685840 });
  assert.equal(sent[5].params, null);
});

test('"no record" (285409284) is an empty day: only destroy follows, as KVMS did', async () => {
  const sent = [];
  const session = {
    rpc: async (method) => {
      sent.push(method);
      if (method === 'mediaFileFind.factory.create') return { result: 5 };
      if (method === 'mediaFileFind.findFile') return { error: { code: 285409284, message: '' }, result: false };
      return { result: true };
    },
  };
  assert.deepEqual(await findFiles(session, { channel: 1, from: 0, to: 60 }), { files: [], truncated: false });
  assert.deepEqual(sent, ['mediaFileFind.factory.create', 'mediaFileFind.findFile', 'mediaFileFind.destroy']);
  const failing = { rpc: async (m) => (m === 'mediaFileFind.findFile' ? { error: { code: 1 }, result: false } : { result: 5 }) };
  await assert.rejects(findFiles(failing, { channel: 0, from: 0, to: 60 }), /couldn't search its recordings/);
});

test('recorded video arrives in bb frames, and an empty bb frame ends the range', () => {
  const packets = [];
  let ended = 0;
  const parser = createSubChannelParser({ mediaCmd: 0xbb, onPacket: (p) => packets.push(p), onEndOfData: () => { ended += 1; } });
  const stream = Buffer.concat([cpavPacket({ frameNo: 1, data: Buffer.alloc(40_000, 1) }), cpavPacket({ type: 0xfc, frameNo: 2 })]);
  parser.push(Buffer.concat([bbFrame(stream.subarray(0, 32736)), bbFrame(stream.subarray(32736)), bbFrame(Buffer.alloc(0))]));
  assert.deepEqual(packets.map((p) => p.frameNo), [1, 2]);
  assert.equal(ended, 1);
  // A live parser ignores bb frames altogether.
  const live = [];
  createSubChannelParser({ onPacket: (p) => live.push(p) }).push(bbFrame(stream));
  assert.equal(live.length, 0);
});

async function loggedIn(mock) {
  const session = await connectDirect({ host: '127.0.0.1', port: mock.port, timeoutMs: 3000, logger: quiet });
  await session.login('user', 'not-a-real-password');
  return session;
}

test('a playback binds its media connection, starts with Stop+General under one TransactionID, and stops with Stop then DeleteObject', async (t) => {
  // Arrange
  const mock = await startMockRecorder();
  const session = await loggedIn(mock);
  t.after(async () => { session.close(); await mock.close(); });
  const link = passiveLink(directSubChannel({ host: '127.0.0.1', port: mock.port }), { release: true });
  const file = parseFileInfo(REAL_INFO);
  // Act
  const stream = await openRecorded({ session, link, channel: 0, file, start: at('2026-12-21T12:00:00'), end: file.end, logger: quiet });
  const got = [];
  stream.on('packet', (p) => got.push(p.frameNo));
  const general = mock.calls.find((c) => c.ParameterName?.endsWith('PlayBack.General'));
  const firstStop = mock.calls.find((c) => c.ParameterName?.endsWith('PlayBack.Stop'));
  const controls = playbackControls(stream);
  assert.equal(controls.setRate(4), false, 'noted, not sent: no video yet');
  assert.equal(controls.setPaused(true), false);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!mock.calls.some((c) => /PlayBack\.(CtlSpeed|Pause)$/.test(c.ParameterName ?? '')), 'KVMS never steers a playback before its video');
  mock.push(general.ConnectionID, bbFrame(cpavPacket({ frameNo: 7 })));
  await waitFor(() => got.length === 1);
  await waitFor(() => mock.calls.some((c) => c.ParameterName?.endsWith('PlayBack.Pause')));
  assert.equal(controls.isRunning(), true);
  mock.push(general.ConnectionID, bbFrame(Buffer.alloc(0)));
  await waitFor(() => mock.calls.some((c) => c.Method === 'DeleteObject'));
  // Assert
  assert.equal(firstStop.TransactionID, general.TransactionID, 'Stop and General share a TransactionID');
  assert.notEqual(general.TransactionID, '0');
  assert.deepEqual([general.channel, general.StartTime, general.ClusterNo], ['1', '2026&12&21&12&0&0', '7117']);
  assert.ok(mock.rawF4.some((raw) => raw.includes('PlayBack.General') && raw.endsWith('RecordStream:0\r\n')));
  assert.ok(!mock.rawF4.some((raw) => /cipher|salt/.test(raw)), 'no cipher/salt is sent');
  const speed = mock.calls.find((c) => c.ParameterName?.endsWith('PlayBack.CtlSpeed'));
  assert.deepEqual([speed.TransactionID, speed.speed, speed.speedMode], ['0', '4', '0']);
  assert.equal(mock.calls.find((c) => c.ParameterName?.endsWith('PlayBack.Pause')).Pause, '0');
  const tail = mock.calls.filter((c) => c.Method && c.TransactionID !== '9999').slice(-2);
  assert.deepEqual(tail.map((c) => [c.ParameterName?.split('.').at(-1), c.TransactionID === '0']), [['Stop', true], ['Passive', false]]);
  assert.equal(tail[1].ConnectionID, general.ConnectionID);
  assert.ok(stream.closed);
});

test('a download sends PlayBack.download and a refused start fails the stream', async (t) => {
  const mock = await startMockRecorder({ refuseStart: false });
  const session = await loggedIn(mock);
  t.after(async () => { session.close(); await mock.close(); });
  const link = passiveLink(directSubChannel({ host: '127.0.0.1', port: mock.port }), { release: true });
  const file = parseFileInfo(REAL_INFO);
  const stream = await openRecorded({ session, link, channel: 2, file, start: file.start, end: file.start + 60, kind: 'download', logger: quiet });
  const download = mock.calls.find((c) => c.ParameterName?.endsWith('PlayBack.download'));
  assert.deepEqual([download.channel, download.IsTime, download.Ukey], ['3', '1', '']);
  assert.ok(!mock.calls.some((c) => c.ParameterName?.endsWith('PlayBack.General')));
  stream.stop();
  await assert.rejects(openRecorded({ session, link, channel: 0, file, start: 10, end: 5, logger: quiet }), /end must be after/);
});
