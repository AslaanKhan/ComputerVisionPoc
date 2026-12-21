// Saving video as MP4 with ffmpeg (parity plan steps 0.3 and 0.4): the job store, its limits and
// its file names, against a fake ffmpeg. Nothing here starts a real process or reaches a recorder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  CLIP_ID_RE, ClipError, FFMPEG_MISSING, createMp4Jobs, makeClipId, mp4OutputArgs, parseClipId,
} from '../src/clips/mp4-jobs.js';
import {
  DEFAULT_CLIP_MAX_SECS, MAX_EXPORT_SECS, liveInputArgs, localStamp, readClipMaxSecs, recordingInputArgs,
  validateExportRequest,
} from '../src/clips/clip-sources.js';
import { parseRange } from '../src/web/send-file.js';
import { fakeFfmpeg, manualTimers } from './helpers/fake-ffmpeg.js';

const NVR_ID = '0a1b2c3d';
const quiet = { warn() {}, info() {} };
const tempDir = () => mkdtemp(path.join(tmpdir(), 'nvr-clips-'));

async function jobsWith(ffmpegOpts = {}, extra = {}) {
  const dir = await tempDir();
  const ffmpeg = fakeFfmpeg(ffmpegOpts);
  const timers = manualTimers();
  const warnings = [];
  const jobs = createMp4Jobs({
    dir, ffmpegBin: 'ffmpeg-test', spawnFn: ffmpeg.spawnFn, logger: { warn: (m) => warnings.push(m) },
    setTimer: timers.setTimer, clearTimer: timers.clearTimer, graceMs: 500, ...extra,
  });
  return { dir, ffmpeg, timers, jobs, warnings };
}

/** Waits until a job has ended on its own. */
async function settled(jobs, id) {
  for (let i = 0; i < 200; i += 1) {
    const now = await jobs.status(id);
    if (now && now.state !== 'recording' && now.state !== 'stopping') return now;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('the job did not end');
}

const liveSpec = (overrides = {}) => ({
  kind: 'live', nvrId: NVR_ID, source: '101', stamp: '20261221T101500',
  inputArgs: liveInputArgs(`nvr_${NVR_ID}_101`), maxSecs: 600, wallLimitMs: 660_000, ...overrides,
});

test('clip ids follow one pattern, and nothing else is accepted', () => {
  const id = makeClipId('live', NVR_ID, 101, '20261221T101500', 'abc123');
  assert.equal(id, `live_${NVR_ID}_101_20261221T101500_abc123`);
  assert.deepEqual(parseClipId(id), { kind: 'live', nvrId: NVR_ID, source: 101, stamp: '20261221T101500' });
  for (const bad of ['../etc/passwd', `live_${NVR_ID}_101_20261221T101500_abc123/../x`, `x_${NVR_ID}_1_20261221T101500_abc123`, '', null]) {
    assert.equal(parseClipId(bad), null, String(bad));
  }
  assert.throws(() => makeClipId('live', '../..', 1, '20261221T101500'), ClipError);
  assert.match(makeClipId('rec', NVR_ID, 7, '20261221T101500'), CLIP_ID_RE);
});

test('ffmpeg copies the picture, turns sound into AAC and stops at the limit', () => {
  const args = mp4OutputArgs(600, 'out.mp4.part');
  assert.deepEqual(args.slice(args.indexOf('-c:v'), args.indexOf('-c:v') + 2), ['-c:v', 'copy']);
  assert.equal(args[args.indexOf('-t') + 1], '600');
  assert.equal(args[args.indexOf('-f') + 1], 'mp4');
  assert.equal(args.at(-1), 'out.mp4.part');
  assert.ok(args.includes('0:a:0?'), 'a camera without sound still works');
});

test('live input reads the stream back from go2rtc on the loopback only', () => {
  assert.deepEqual(liveInputArgs(`nvr_${NVR_ID}_102`), [
    '-rtsp_transport', 'tcp', '-timeout', '30000000', '-i', `rtsp://127.0.0.1:8554/nvr_${NVR_ID}_102`,
  ]);
  assert.throws(() => liveInputArgs('rtsp://evil/x'));
  assert.throws(() => liveInputArgs(`nvr_${NVR_ID}_pb_1_1766300000_abcdef`), 'play sessions are not recorded');
});

test('recording input: a play stream go2rtc serves; never the recorder or the gateway directly', () => {
  const name = `nvr_${NVR_ID}_pb_3_1766311200_abcdef`;
  assert.deepEqual(recordingInputArgs(name), ['-rtsp_transport', 'tcp', '-timeout', '30000000', '-i', `rtsp://127.0.0.1:8554/${name}`]);
  assert.throws(() => recordingInputArgs(null));
  assert.throws(() => recordingInputArgs('ffmpeg:http://x#input=cpplus'));
  assert.throws(() => recordingInputArgs('file:///etc/passwd'));
});

test('export requests: a camera and a time range of at most 30 minutes', () => {
  const ok = validateExportRequest({ camera: 3, start: '2026-12-21T10:00:00', end: '2026-12-21T10:05:00' });
  assert.deepEqual(ok.value, { cameraNo: 3, start: ok.value.start, end: ok.value.start + 300, stamp: '20261221T100000' });
  assert.match(validateExportRequest({ camera: 0, start: '2026-12-21T10:00:00', end: '2026-12-21T10:05:00' }).error, /camera/);
  assert.match(validateExportRequest({ camera: true, start: '2026-12-21T10:00:00', end: '2026-12-21T10:05:00' }).error, /camera/);
  assert.match(validateExportRequest({ camera: 3, start: '2026-12-21T10:05:00', end: '2026-12-21T10:00:00' }).error, /after/);
  assert.match(validateExportRequest({ camera: 3, start: '2026-12-21T10:00:00', end: '2026-12-21T11:00:00' }).error, /30 minutes/);
  assert.match(validateExportRequest({ camera: 3, start: 'yesterday', end: '2026-12-21T11:00:00' }).error, /times like/);
  assert.equal(MAX_EXPORT_SECS, 1800);
});

test('the longest live clip is configurable within bounds', () => {
  assert.equal(readClipMaxSecs(undefined), DEFAULT_CLIP_MAX_SECS);
  assert.equal(readClipMaxSecs('120'), 120);
  assert.equal(readClipMaxSecs('5'), DEFAULT_CLIP_MAX_SECS);
  assert.equal(readClipMaxSecs('99999'), DEFAULT_CLIP_MAX_SECS);
  assert.equal(readClipMaxSecs('1e3'), DEFAULT_CLIP_MAX_SECS);
  assert.equal(localStamp(new Date(2026, 11, 5, 9, 4, 3)), '20261205T090403');
});

test('byte ranges for seeking in a saved video', () => {
  assert.equal(parseRange(undefined, 100), null);
  assert.deepEqual(parseRange('bytes=0-9', 100), { start: 0, end: 9 });
  assert.deepEqual(parseRange('bytes=90-', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=50-500', 100), { start: 50, end: 99 });
  assert.equal(parseRange('bytes=100-', 100), 'invalid');
  assert.equal(parseRange('bytes=5-1', 100), 'invalid');
  assert.equal(parseRange('bytes=0-1,5-6', 100), 'invalid');
  assert.equal(parseRange('items=0-1', 100), 'invalid');
});

test('without ffmpeg, saving video reports itself unavailable instead of failing', async () => {
  const { jobs, ffmpeg } = await jobsWith({ present: false });
  assert.deepEqual(await jobs.available(), { available: false, reason: FFMPEG_MISSING });
  await assert.rejects(jobs.start(liveSpec()), (err) => err instanceof ClipError && err.code === 'UNAVAILABLE');
  assert.equal(ffmpeg.runs.length, 0);
});

test('a live clip records until stopped, then is kept as <id>.mp4', async () => {
  const { jobs, ffmpeg, dir } = await jobsWith();
  const clip = await jobs.start(liveSpec());
  assert.equal(clip.state, 'recording');
  assert.equal(ffmpeg.runs.length, 1);
  assert.equal(ffmpeg.runs[0].bin, 'ffmpeg-test');
  assert.ok(ffmpeg.runs[0].args.includes(`rtsp://127.0.0.1:8554/nvr_${NVR_ID}_101`));
  assert.equal(ffmpeg.runs[0].output, path.join(dir, `${clip.id}.mp4.part`));
  assert.ok(!ffmpeg.runs[0].args.includes('-progress'), 'a live clip has no end to watch for');
  assert.equal(await jobs.file(clip.id), null, 'not downloadable while recording');

  const done = await jobs.stop(clip.id);
  assert.deepEqual(ffmpeg.runs[0].stdin, ['q'], 'ffmpeg is asked to finish the file');
  assert.equal(done.state, 'done');
  assert.equal(done.size, 2048);
  assert.deepEqual(await readdir(dir), [`${clip.id}.mp4`]);
  assert.deepEqual(await jobs.file(clip.id), { path: path.join(dir, `${clip.id}.mp4`), size: 2048 });
  assert.equal((await jobs.status(clip.id)).state, 'done');
  const listed = await jobs.list();
  assert.deepEqual(listed.map((c) => c.id), [clip.id]);
});

test('a clip that gets no video fails, leaves no file and logs ffmpeg\'s words without tokens', async () => {
  const { jobs, dir, warnings } = await jobsWith({ bytes: 0, failWith: 1, stderr: 'http://gw/playback/x?token=SECRET: 404' });
  const clip = await jobs.start(liveSpec());
  const failed = await settled(jobs, clip.id);
  assert.equal(failed.state, 'failed');
  assert.match(failed.error, /No video arrived/);
  assert.deepEqual(await readdir(dir), []);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /SECRET/);
  assert.equal(await jobs.file(clip.id), null);
});

test('a source that never ends is stopped at its time limit; ffmpeg that hangs is stopped hard', async () => {
  const { jobs, ffmpeg, timers } = await jobsWith();
  const clip = await jobs.start(liveSpec({ wallLimitMs: 660_000 }));
  ffmpeg.runs[0].child.stdin.write = (d) => ffmpeg.runs[0].stdin.push(d); // ignores "q"
  assert.equal(timers.fire(660_000), 1);
  assert.deepEqual(ffmpeg.runs[0].stdin, ['q']);
  assert.equal((await jobs.status(clip.id)).state, 'stopping');
  assert.equal(timers.fire(500), 1, 'the grace period ends');
  const after = await jobs.stop(clip.id);
  assert.equal(ffmpeg.runs[0].child.killedWith, 'SIGKILL');
  assert.equal(after.state, 'failed', 'a killed ffmpeg leaves no usable MP4');
});

test('limits: videos saved at once, and videos kept', async () => {
  const { jobs } = await jobsWith({}, { maxActive: 2, maxKept: 3 });
  const a = await jobs.start(liveSpec({ source: '101' }));
  await jobs.start(liveSpec({ source: '201' }));
  await assert.rejects(jobs.start(liveSpec({ source: '301' })), { code: 'BUSY' });
  await jobs.stopAll();
  await jobs.start(liveSpec({ source: '401' }));
  await assert.rejects(jobs.start(liveSpec({ source: '501' })), { code: 'LIMIT' });
  await assert.rejects(jobs.remove(jobs.running()[0].id), { code: 'BUSY' });
  assert.equal(await jobs.remove(a.id), true);
  assert.equal(await jobs.remove(a.id), false);
});

test('only files named like clips are listed, served or deleted', async () => {
  const { jobs, dir } = await jobsWith();
  await writeFile(path.join(dir, 'notes.mp4'), 'x');
  await writeFile(path.join(dir, `live_${NVR_ID}_101_20261221T101500_abcdef.mp4`), 'xyz');
  const listed = await jobs.list();
  assert.deepEqual(listed.map((c) => c.id), [`live_${NVR_ID}_101_20261221T101500_abcdef`]);
  assert.equal(await jobs.file('notes'), null);
  assert.equal(await jobs.file('../notes'), null);
  assert.equal(await jobs.remove('notes'), false);
  assert.deepEqual((await readdir(dir)).sort(), [`live_${NVR_ID}_101_20261221T101500_abcdef.mp4`, 'notes.mp4']);
});

test('ffmpeg is looked for once, not on every request', async () => {
  const { jobs, ffmpeg } = await jobsWith();
  await jobs.available();
  await jobs.available();
  await jobs.start(liveSpec());
  assert.equal(ffmpeg.probes.length, 1);
  await jobs.stopAll();
});
