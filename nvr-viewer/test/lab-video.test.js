import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createIndexer, indexBytes, mergeGroups, readBoxes, readFragment, readInit, RESERVED_BYTES } from '../tools/lab/fmp4.js';
import { parseRange } from '../tools/lab/http-range.js';
import { openSegment, repairSegment } from '../tools/lab/segment-file.js';
import {
  diskAllows, GB, HOUR_MS, isCameraDir, isSegmentName, listVideoFiles, pickForDeletion, segmentName, segmentTime, videoLimits, videoPath,
} from '../tools/lab/video-files.js';
import { findMoment, nearby, timeAt, viewRange, wallRate, DAY_MS } from '../tools/lab/replay-time.js';
import { fragments, initSegment } from './helpers/fmp4-samples.js';

async function withDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lab-video-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The sidx entries of a finished file: [{ size, duration }] plus its first offset. */
function readSidx(buf) {
  const sidx = readBoxes(buf).find((b) => b.type === 'sidx');
  if (!sidx) return null;
  const count = buf.readUInt16BE(sidx.start + 38);
  const refs = Array.from({ length: count }, (_, i) => ({
    size: buf.readUInt32BE(sidx.start + 40 + i * 12) & 0x7fffffff,
    duration: buf.readUInt32BE(sidx.start + 44 + i * 12),
  }));
  return { at: sidx.start, size: sidx.size, timescale: buf.readUInt32BE(sidx.start + 16), firstOffset: Number(buf.readBigUInt64BE(sidx.start + 28)), refs };
}

test('segment names are local times, checked strictly, and read back', () => {
  const t = new Date(2026, 11, 21, 9, 5, 7).getTime();
  assert.equal(segmentName(t), '20261221-090507.mp4');
  assert.equal(segmentName(t, 2), '20261221-090507-2.mp4');
  assert.equal(segmentTime('20261221-090507.mp4'), t);
  assert.equal(segmentTime('20260231-090507.mp4'), null, 'no 31 February');
  for (const bad of ['../findings.db', '20261221-090507.mp4.part', '20261221-0905.mp4', '20261221-090507.MP4', 'x20261221-090507.mp4', null]) {
    assert.equal(isSegmentName(bad), false, String(bad));
  }
  assert.ok(isCameraDir('69ad3db5-16'));
  assert.ok(!isCameraDir('69ad3db5-16/..') && !isCameraDir('..') && !isCameraDir('69AD3DB5-1'));
});

test('video paths only reach files the recorder makes', () => {
  const base = path.join(os.tmpdir(), 'v');
  assert.equal(videoPath(base, '69ad3db5-16/20261221-090507.mp4'), path.join(base, '69ad3db5-16', '20261221-090507.mp4'));
  for (const bad of ['../x/20261221-090507.mp4', '69ad3db5-16/../../findings.db', '69ad3db5-16\\..\\x.mp4', '69ad3db5-16/a/20261221-090507.mp4', '69ad3db5-16/', '']) {
    assert.equal(videoPath(base, bad), null, bad);
  }
});

test('retention deletes past the hours and beyond the gigabytes, oldest first, never busy or kept files', () => {
  const now = 100 * HOUR_MS;
  const file = (name, hoursAgo, gb) => ({ file: name, startedAt: now - hoursAgo * HOUR_MS, endedAt: now - (hoursAgo - 0.2) * HOUR_MS, bytes: gb * GB });
  const files = [file('a', 60, 1), file('b', 50, 1), file('c', 10, 1), file('d', 5, 1), file('e', 1, 1)];
  const limits = { now, maxAgeMs: 48 * HOUR_MS, maxBytes: 100 * GB };
  assert.deepEqual(pickForDeletion(files, limits), ['a', 'b'], 'older than 48 hours');
  assert.deepEqual(pickForDeletion(files, { ...limits, maxBytes: 2 * GB }), ['a', 'b', 'c'], 'down to 2 GB');
  assert.deepEqual(pickForDeletion(files, { ...limits, busy: new Set(['a']) }), ['b'], 'a file being written stays');
  assert.deepEqual(pickForDeletion(files, { ...limits, maxBytes: 3 * GB, kept: new Set(['a', 'c']) }), ['b', 'd'], 'kept files stay but still count');
  assert.deepEqual(pickForDeletion([], limits), []);
});

test('recording pauses below 10 GB free and starts again above 11 GB; limits come from the environment', () => {
  const limits = videoLimits({});
  assert.deepEqual([limits.hours, limits.gb], [48, 60]);
  assert.equal(diskAllows(9 * GB, true, limits), false);
  assert.equal(diskAllows(10.5 * GB, false, limits), false, 'not back on just above the floor');
  assert.equal(diskAllows(10.5 * GB, true, limits), true);
  assert.equal(diskAllows(12 * GB, false, limits), true);
  assert.equal(diskAllows(null, true, limits), true, 'unknown free space changes nothing');
  const env = videoLimits({ LAB_VIDEO_HOURS: '12', LAB_VIDEO_GB: '5' });
  assert.deepEqual([env.hours, env.gb, env.maxBytes], [12, 5, 5 * GB]);
  const bad = videoLimits({ LAB_VIDEO_HOURS: '-1', LAB_VIDEO_GB: 'lots' });
  assert.deepEqual([bad.hours, bad.gb], [48, 60]);
});

test('Range headers: start-end, open end, suffix, and the unsatisfiable ones', () => {
  assert.equal(parseRange(undefined, 100), null);
  assert.deepEqual(parseRange('bytes=0-9', 100), { start: 0, end: 9 });
  assert.deepEqual(parseRange('bytes=90-', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=95-500', 100), { start: 95, end: 99 });
  assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-500', 100), { start: 0, end: 99 });
  assert.equal(parseRange('bytes=100-', 100), 'unsatisfiable');
  assert.equal(parseRange('bytes=9-3', 100), 'unsatisfiable');
  assert.equal(parseRange('bytes=-0', 100), 'unsatisfiable');
  assert.equal(parseRange('bytes=0-1,5-9', 100), null, 'several ranges: the whole file');
  assert.equal(parseRange('items=0-9', 100), null);
});

test('init and fragment headers are read like go2rtc writes them', () => {
  assert.deepEqual(readInit(initSegment({ width: 1920, height: 1080 })), { timescale: 90000, width: 1920, height: 1080 });
  assert.equal(readInit(Buffer.from('not a video')), null);
  const [first, second] = fragments(2);
  assert.deepEqual(readFragment(first, readBoxes(first)[0]), { baseTime: 0, duration: 3600, isKey: true });
  assert.deepEqual(readFragment(second, readBoxes(second)[0]), { baseTime: 3600, duration: 3600, isKey: false });
});

test('the index groups fragments by keyframe and merges groups to fit its room', () => {
  const ix = createIndexer();
  [0, 1, 2, 3].forEach((i) => ix.add({ offset: 1000 + i * 10, size: 10, baseTime: i * 100, duration: 100, isKey: i % 2 === 0 }));
  assert.deepEqual(ix.groups(), [{ offset: 1000, size: 20, time: 0, duration: 200 }, { offset: 1020, size: 20, time: 200, duration: 200 }]);
  assert.equal(ix.duration, 400);
  const merged = mergeGroups(ix.groups(), 1);
  assert.deepEqual(merged, [{ offset: 1000, size: 40, time: 0, duration: 400 }]);
  const bytes = indexBytes(ix.groups(), { timescale: 1000, at: 1000 - RESERVED_BYTES, reserved: RESERVED_BYTES });
  assert.equal(bytes.length, RESERVED_BYTES);
  const boxes = readBoxes(bytes);
  assert.deepEqual(boxes.map((b) => b.type), ['sidx', 'free']);
  assert.equal(boxes[0].size + boxes[1].size, RESERVED_BYTES);
});

test('a segment file starts with its init, is indexed on close, and its index points at each keyframe group', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, '20261221-090507.mp4');
    const init = initSegment();
    const seg = await openSegment(file, init);
    const frags = fragments(12, { gop: 5 });
    for (const f of frags) seg.append(f);
    const done = await seg.close();
    const buf = await readFile(file);
    assert.equal(done.bytes, buf.length);
    assert.equal(done.durationMs, 480, '12 frames of 40 ms');
    assert.ok(buf.subarray(0, init.length).equals(init));
    const sidx = readSidx(buf);
    assert.equal(sidx.at, init.length);
    assert.equal(sidx.timescale, 90000);
    assert.deepEqual(sidx.refs.map((r) => r.duration), [5 * 3600, 5 * 3600, 2 * 3600]);
    const firstMoof = init.length + RESERVED_BYTES;
    assert.equal(sidx.at + sidx.size + sidx.firstOffset, firstMoof);
    assert.equal(firstMoof + sidx.refs.reduce((n, r) => n + r.size, 0), buf.length, 'the groups cover the rest of the file');
    await assert.rejects(openSegment(file, init), /EEXIST/, 'never overwrites a file');
  });
});

test('a file left open by a crash is indexed again; other files are left alone', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, '20261221-090507.mp4');
    const seg = await openSegment(file, initSegment());
    for (const f of fragments(7, { gop: 5 })) seg.append(f);
    await seg.close();
    const good = await readFile(file);
    // Pretend the index was never written and the last fragment was cut short.
    const crashed = Buffer.concat([good.subarray(0, readSidx(good).at), Buffer.alloc(RESERVED_BYTES), good.subarray(readSidx(good).at + RESERVED_BYTES, good.length - 20)]);
    crashed.writeUInt32BE(RESERVED_BYTES, readSidx(good).at);
    crashed.write('free', readSidx(good).at + 4, 'latin1');
    await writeFile(file, crashed);
    const fixed = await repairSegment(file);
    assert.equal(fixed.durationMs, 240, 'the cut fragment is not counted');
    assert.deepEqual(readSidx(await readFile(file)).refs.map((r) => r.duration), [5 * 3600, 3600]);
    const other = path.join(dir, '20261221-100000.mp4');
    await writeFile(other, 'hello');
    assert.equal(await repairSegment(other), null);
  });
});

test('the video folder is listed with camera, size and times', async () => {
  await withDir(async (dir) => {
    await mkdir(path.join(dir, '69ad3db5-16'));
    await writeFile(path.join(dir, '69ad3db5-16', '20261221-090507.mp4'), Buffer.alloc(10));
    await writeFile(path.join(dir, '69ad3db5-16', 'notes.txt'), 'x');
    await mkdir(path.join(dir, 'other'));
    const files = await listVideoFiles(dir);
    assert.equal(files.length, 1);
    assert.deepEqual([files[0].file, files[0].camera, files[0].bytes], ['69ad3db5-16/20261221-090507.mp4', '69ad3db5:16', 10]);
    assert.equal(files[0].endedAt, (await stat(path.join(dir, '69ad3db5-16', '20261221-090507.mp4'))).mtimeMs);
  });
});

test('replay finds the file and second for a moment, in proportion when the link was slow', () => {
  const recs = [
    { id: 1, startedAt: 1000_000, endedAt: 1600_000, mediaMs: 300_000 }, // 10 minutes holding 5 minutes of video
    { id: 2, startedAt: 2000_000, endedAt: null, mediaMs: null },
  ];
  assert.equal(wallRate(recs[0]), 2);
  assert.deepEqual(findMoment(recs, 1300_000), { rec: recs[0], offset: 150, gap: false });
  assert.equal(timeAt(recs[0], 150), 1300_000);
  assert.deepEqual(findMoment(recs, 1700_000, 3000_000), { rec: recs[1], offset: 0, gap: true });
  assert.deepEqual(findMoment(recs, 2500_000, 3000_000), { rec: recs[1], offset: 500, gap: false }, 'still recording: plain seconds');
  assert.equal(findMoment(recs, 4000_000, 3000_000), null);
  const day = 0;
  assert.deepEqual(viewRange(day, 1440, 5000), { from: 0, to: DAY_MS });
  assert.deepEqual(viewRange(day, 20, 60_000), { from: 0, to: 20 * 60_000 }, 'kept inside the day');
  assert.deepEqual(viewRange(day, 20, 3600_000), { from: 3000_000, to: 4200_000 });
  const items = [{ kind: 'face', at: 1000 }, { kind: 'sighting', firstAt: 400_000, at: 900_000 }, { kind: 'face', at: 200_000 }];
  assert.deepEqual(nearby(items, 0).map((i) => i.at), [1000, 200_000]);
});
