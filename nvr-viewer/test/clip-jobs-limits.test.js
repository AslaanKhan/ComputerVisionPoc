// Saving video as MP4, review fixes: limits that hold when many starts arrive at once, a cap on
// the bytes kept and on how full the disk may get, leftovers from a crash, a bounded shutdown,
// ffmpeg's words redacted and stalled sources timed out. ffmpeg is faked; nothing leaves this machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createMp4Jobs } from '../src/clips/mp4-jobs.js';
import {
  DEFAULT_CLIPS_MAX_GB, isExportSource, liveInputArgs, readClipsMaxGb, recordingInputArgs,
} from '../src/clips/clip-sources.js';
import { fakeFfmpeg, manualTimers } from './helpers/fake-ffmpeg.js';

const NVR_ID = '0a1b2c3d';
const tempDir = () => mkdtemp(path.join(tmpdir(), 'nvr-clip-limits-'));
const plentyFree = async () => ({ bavail: 1e9, bsize: 4096 });

async function jobsWith(extra = {}, ffmpegOpts = {}) {
  const dir = extra.dir ?? (await tempDir());
  const ffmpeg = fakeFfmpeg(ffmpegOpts);
  const timers = manualTimers();
  const warnings = [];
  const jobs = createMp4Jobs({
    dir, ffmpegBin: 'ffmpeg-test', spawnFn: ffmpeg.spawnFn, logger: { warn: (m) => warnings.push(m) },
    setTimer: timers.setTimer, clearTimer: timers.clearTimer, graceMs: 500, statfsFn: plentyFree, ...extra,
  });
  return { dir, ffmpeg, timers, jobs, warnings };
}

const spec = (source = '101', overrides = {}) => ({
  kind: 'live', nvrId: NVR_ID, source, stamp: '20261221T101500',
  inputArgs: liveInputArgs(`nvr_${NVR_ID}_${source}`), maxSecs: 600, wallLimitMs: 660_000, ...overrides,
});

test('twelve starts at once run at most the allowed number of ffmpeg', async () => {
  const { jobs, ffmpeg } = await jobsWith({ maxActive: 4 });
  await jobs.available();
  const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => jobs.start(spec(String(101 + i)))));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 4);
  assert.ok(results.filter((r) => r.status === 'rejected').every((r) => r.reason.code === 'BUSY'));
  assert.equal(ffmpeg.runs.length, 4);
  assert.equal(jobs.running().length, 4);
  await jobs.stopAll();
});

test('a start refused later on gives its place back', async () => {
  let full = true;
  const { jobs, ffmpeg } = await jobsWith({ maxActive: 1, statfsFn: async () => ({ bavail: full ? 0 : 1e9, bsize: 4096 }) });
  await assert.rejects(jobs.start(spec('101')), { code: 'LIMIT' });
  full = false;
  await jobs.start(spec('201'));
  assert.equal(ffmpeg.runs.length, 1);
  await jobs.stopAll();
});

test('the number of kept videos holds with starts at once too', async () => {
  const { jobs, ffmpeg } = await jobsWith({ maxActive: 10, maxKept: 3 });
  await Promise.allSettled(Array.from({ length: 8 }, (_, i) => jobs.start(spec(String(101 + i)))));
  assert.equal(ffmpeg.runs.length, 3);
  await jobs.stopAll();
});

test('saved videos may use at most the configured bytes', async () => {
  const { jobs, ffmpeg, dir } = await jobsWith({ maxBytes: 3000 });
  await writeFile(path.join(dir, `live_${NVR_ID}_101_20261221T101500_aaaaaa.mp4`), Buffer.alloc(3000));
  await assert.rejects(jobs.start(spec()), (err) => err.code === 'LIMIT' && /space|GB|Delete/.test(err.message));
  assert.equal(ffmpeg.runs.length, 0);
});

test('a nearly full disk is refused with a clear message', async () => {
  const { jobs, ffmpeg } = await jobsWith({ statfsFn: async () => ({ bavail: 10, bsize: 4096 }) });
  await assert.rejects(jobs.start(spec()), (err) => err.code === 'LIMIT' && /disk/i.test(err.message));
  assert.equal(ffmpeg.runs.length, 0);
});

test('the byte limit is configurable in GB', () => {
  assert.equal(readClipsMaxGb(undefined), DEFAULT_CLIPS_MAX_GB);
  assert.equal(readClipsMaxGb('5'), 5);
  assert.equal(readClipsMaxGb('0.5'), 0.5);
  assert.equal(readClipsMaxGb('0'), DEFAULT_CLIPS_MAX_GB);
  assert.equal(readClipsMaxGb('abc'), DEFAULT_CLIPS_MAX_GB);
  assert.equal(readClipsMaxGb('-3'), DEFAULT_CLIPS_MAX_GB);
});

test('half-written videos left by a crash are removed at start; other files stay', async () => {
  const dir = await tempDir();
  const part = `live_${NVR_ID}_101_20261221T101500_aaaaaa.mp4.part`;
  const kept = `live_${NVR_ID}_101_20261221T101500_bbbbbb.mp4`;
  await writeFile(path.join(dir, part), 'half');
  await writeFile(path.join(dir, kept), 'whole');
  await writeFile(path.join(dir, 'notes.mp4.part'), 'not ours');
  const { jobs } = await jobsWith({ dir });
  await jobs.list();
  assert.deepEqual((await readdir(dir)).sort(), [kept, 'notes.mp4.part']);
});

test('stopping everything at shutdown ends within the time it is given', async () => {
  const { jobs, ffmpeg, timers } = await jobsWith();
  await jobs.start(spec());
  ffmpeg.runs[0].child.stdin.write = () => undefined; // ignores "q"
  ffmpeg.runs[0].child.kill = () => undefined; // and the hard stop
  let ended = false;
  const stopping = jobs.stopAll({ limitMs: 9_000 }).then(() => { ended = true; });
  await new Promise((r) => setImmediate(r));
  assert.equal(ended, false);
  assert.equal(timers.fire(9_000), 1);
  await stopping;
  assert.equal(ended, true);
});

test('ffmpeg\'s words are redacted piece by piece, before the tail is cut', async () => {
  const secret = 'rtsp://admin:hunter2@10.0.0.2:554/x ';
  const { jobs, warnings } = await jobsWith({}, { bytes: 0, failWith: 1, stderr: `${secret.repeat(40)}http://gw/playback/x?token=abc123` });
  const clip = await jobs.start(spec());
  for (let i = 0; i < 200 && (await jobs.status(clip.id))?.state !== 'failed'; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /hunter2|abc123/);
});

test('a stalled ffmpeg error chunk that splits a password still never logs it', async () => {
  const dir = await tempDir();
  const warnings = [];
  const spawnFn = (bin, args) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { write() {}, on() {} };
    child.kill = () => undefined;
    if (args.includes('-version')) { setImmediate(() => child.emit('exit', 0)); return child; }
    setImmediate(() => {
      // The tail keeps the last 600 characters: this cut lands inside the address, after "rtsp://adm".
      child.stderr.emit('data', Buffer.from('rtsp://admin:hunter2@10.0.0.2/a'));
      child.stderr.emit('data', Buffer.from('y'.repeat(579)));
      child.emit('exit', 1);
    });
    return child;
  };
  const jobs = createMp4Jobs({ dir, ffmpegBin: 'f', spawnFn, logger: { warn: (m) => warnings.push(m) }, statfsFn: plentyFree });
  const clip = await jobs.start(spec());
  for (let i = 0; i < 200 && (await jobs.status(clip.id))?.state !== 'failed'; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /hunter2/);
});

test('a stalled source ends ffmpeg: RTSP inputs carry a socket timeout', () => {
  const live = liveInputArgs(`nvr_${NVR_ID}_101`);
  assert.ok(Number(live[live.indexOf('-timeout') + 1]) >= 5_000_000, 'microseconds');
  assert.ok(live.indexOf('-timeout') < live.indexOf('-i'), 'an input option');
  const rec = recordingInputArgs(`nvr_${NVR_ID}_pb_3_1766311200_abcdef`);
  assert.ok(rec.includes('-timeout'));
});

test('recordings are read back from go2rtc on the loopback: no login or token in ffmpeg\'s arguments', () => {
  const name = `nvr_${NVR_ID}_pb_3_1766311200_abcdef`;
  const args = recordingInputArgs(name);
  assert.equal(args[args.indexOf('-i') + 1], `rtsp://127.0.0.1:8554/${name}`);
  assert.ok(!args.some((a) => /@|token=/.test(a)));
  assert.throws(() => recordingInputArgs('rtsp://u:p@10.0.0.2:554/Streaming/tracks/301'));
  assert.throws(() => recordingInputArgs(`nvr_${NVR_ID}_101`), 'live streams are not recordings');
});

test('only a recorder\'s RTSP playback or the gateway\'s playback may be exported', () => {
  assert.equal(isExportSource('rtsp://u:p@10.0.0.2:554/Streaming/tracks/301?starttime=20261221T100000Z'), true);
  assert.equal(isExportSource('ffmpeg:http://gw:8080/playback/J1/3?start=1&end=2&token=t#input=isuppb#video=copy'), true);
  assert.equal(isExportSource('ffmpeg:http://x#input=cpplus'), false);
  assert.equal(isExportSource('file:///etc/passwd'), false);
  assert.equal(isExportSource(null), false);
});
