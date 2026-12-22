// Evidence packs end to end on disk: a saved recording becomes one zip with the video, its
// SHA-256, a certificate and (when asked) a watermarked copy. ffmpeg is faked; nothing reaches a recorder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createEvidencePacks, MAX_WAITING, PACK_ID_RE, packDownloadName } from '../src/evidence/packs.js';
import { createExportNotes } from '../src/clips/export-notes.js';
import { readZip, tinyMp4 } from './helpers/zip-reader.js';

const CLIP_ID = 'rec_1a2b3c4d_3_20261221T100000_abcdef';
const NVR = Object.freeze({
  id: '1a2b3c4d', name: 'Shop', vendor: 'hikvision', host: '', registrationId: 'J13218363', password: 's3cret-pass', isupKey: 'k3y-secret', username: 'admin',
});
const sha = (b) => createHash('sha256').update(b).digest('hex');

/** ffmpeg drawing the watermark: checks it runs in the work folder with the text and font, writes its output there. */
function fakeWatermark({ fail = false } = {}) {
  const runs = [];
  const spawnFn = (bin, args, opts) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 99;
    runs.push({ args, cwd: opts.cwd });
    (async () => {
      const text = await readFile(path.join(opts.cwd, 'wm.txt'), 'utf8');
      runs.at(-1).text = text;
      if (!fail) await writeFile(path.join(opts.cwd, args.at(-1)), Buffer.concat([tinyMp4({ duration: 300_000 }), Buffer.from('marked')]));
      child.emit('exit', fail ? 1 : 0);
    })();
    return child;
  };
  return { spawnFn, runs };
}

async function setup({
  clipState = 'done', kind = 'rec', fontFile = 'FONT', spawn = fakeWatermark(), ffmpeg = true, maxKept, freeBytes = 1e12, startedAt,
} = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'nvr-evidence-'));
  const clipPath = path.join(root, `${CLIP_ID}.mp4`);
  const video = tinyMp4({ duration: 300_000 });
  await writeFile(clipPath, video);
  const font = path.join(root, 'font.ttf');
  await writeFile(font, 'font-bytes');
  const notes = createExportNotes({ dir: path.join(root, 'notes') });
  await notes.note(CLIP_ID, { cameraNo: 3, start: '2026-12-21T10:00:00', end: '2026-12-21T10:05:00', recorderName: 'Shop', ...(startedAt ? { startedAt } : {}) });
  const clips = {
    status: async (id) => (id === CLIP_ID ? { id, kind, nvrId: '1a2b3c4d', source: 3, state: clipState, size: video.length, meta: {} } : null),
    file: async (id) => (id === CLIP_ID ? { path: clipPath, size: video.length } : null),
    available: async () => ({ available: ffmpeg, reason: '' }),
  };
  const make = (extra = {}) => createEvidencePacks({
    dir: path.join(root, 'evidence'), clips, notes, ffmpegBin: 'ffmpeg-test', fontFile: fontFile === 'FONT' ? font : fontFile,
    appVersion: '0.1.0', now: () => Date.parse('2026-12-22T10:00:00Z'), spawnFn: spawn.spawnFn, setPriority: () => undefined,
    statfsFn: async () => ({ bavail: freeBytes, bsize: 1 }), ...(maxKept ? { maxKept } : {}), ...extra,
  });
  return { root, video, packs: await make(), make, spawn };
}

const request = (over = {}) => ({ clipId: CLIP_ID, watermark: false, exportedBy: 'Jane', cameraName: 'Front gate', nvr: NVR, ...over });

test('a pack without a watermark: the original, its certificate and a checksum list, in one zip', async () => {
  // Arrange
  const { packs, video, spawn } = await setup();

  // Act
  const queued = await packs.create(request());
  await packs.settled();

  // Assert
  assert.match(queued.id, PACK_ID_RE);
  const pack = packs.status(queued.id);
  assert.equal(pack.state, 'done', pack.error);
  assert.equal(spawn.runs.length, 0, 'no re-encode without a watermark');
  const found = await packs.file(pack.id);
  assert.equal(found.name, 'evidence-camera3-20261221T100000.zip');
  const files = readZip(await readFile(found.path));
  assert.deepEqual([...files.keys()], ['camera3-20261221T100000-original.mp4', 'certificate.json', 'certificate.html', 'SHA256SUMS.txt']);
  assert.ok(files.get('camera3-20261221T100000-original.mp4').equals(video), 'the original, byte for byte');
  const cert = JSON.parse(files.get('certificate.json'));
  assert.equal(cert.files[0].sha256, sha(video));
  assert.deepEqual(cert.requested, { start: '2026-12-21T10:00:00', end: '2026-12-21T10:05:00' });
  assert.equal(cert.contained.end, '2026-12-21T10:05:00');
  assert.equal(cert.contained.complete, true);
  assert.equal(cert.exportedBy, 'Jane');
  assert.equal(cert.camera.name, 'Front gate');
  assert.equal(cert.watermark.applied, false);
  const sums = files.get('SHA256SUMS.txt').toString();
  for (const [name, data] of files) if (name !== 'SHA256SUMS.txt') assert.ok(sums.includes(`${sha(data)}  ${name}\n`), name);
});

test('a save whose first picture is noted: the certificate states that range, and the requested one apart', async () => {
  // Arrange: a CP Plus save asked from 10:00:00 that starts on the keyframe at 09:59:58.
  const { packs } = await setup({ startedAt: '2026-12-21T09:59:58' });

  // Act
  const queued = await packs.create(request());
  await packs.settled();

  // Assert
  const files = readZip(await readFile((await packs.file(queued.id)).path));
  const cert = JSON.parse(files.get('certificate.json'));
  assert.deepEqual(cert.requested, { start: '2026-12-21T10:00:00', end: '2026-12-21T10:05:00' });
  assert.deepEqual([cert.contained.start, cert.contained.end, cert.contained.approximate], ['2026-12-21T09:59:58', '2026-12-21T10:04:58', false]);
  assert.equal(cert.contained.complete, true, '2 s short of the end is within the slack');
});

test('with a watermark: both videos and both hashes, made in the work folder at low priority', async () => {
  const { packs, spawn, root } = await setup();
  const queued = await packs.create(request({ watermark: true }));
  await packs.settled();
  assert.equal(packs.status(queued.id).state, 'done', packs.status(queued.id).error);
  assert.equal(spawn.runs.length, 1);
  assert.match(spawn.runs[0].text, /Camera 3 - Front gate \| Recorder: Shop/);
  assert.match(spawn.runs[0].text, /Exported by Jane at 2026-12-22 10:00:00 UTC/);
  const files = readZip(await readFile((await packs.file(queued.id)).path));
  const cert = JSON.parse(files.get('certificate.json'));
  assert.deepEqual(cert.files.map((f) => f.role), ['original', 'watermarked']);
  assert.equal(cert.files[1].sha256, sha(files.get('camera3-20261221T100000-watermarked.mp4')));
  assert.notEqual(cert.files[0].sha256, cert.files[1].sha256);
  assert.deepEqual((await readdir(path.join(root, 'evidence'))).sort(), [`${queued.id}.json`, `${queued.id}.zip`], 'the work folder is gone');
});

test('nothing secret about the recorder ends up anywhere in the pack', async () => {
  const { packs } = await setup();
  const queued = await packs.create(request({ watermark: true }));
  await packs.settled();
  const zip = (await readFile((await packs.file(queued.id)).path)).toString('latin1');
  for (const secret of ['s3cret-pass', 'k3y-secret', 'admin']) assert.ok(!zip.includes(secret), secret);
  assert.ok(zip.includes('J13218363'), 'the Recorder ID identifies the source');
});

test('a failed watermark fails the pack with plain words and leaves nothing behind', async () => {
  const { packs, root } = await setup({ spawn: fakeWatermark({ fail: true }) });
  const queued = await packs.create(request({ watermark: true }));
  await packs.settled();
  const pack = packs.status(queued.id);
  assert.equal(pack.state, 'failed');
  assert.match(pack.error, /watermark could not be added.*without a watermark/);
  assert.equal(await packs.file(queued.id), null);
  assert.deepEqual(await readdir(path.join(root, 'evidence')), [`${queued.id}.json`]);
});

test('packs are made one at a time, in order', async () => {
  const { packs, spawn } = await setup();
  const a = await packs.create(request({ watermark: true }));
  const b = await packs.create(request({ watermark: true }));
  assert.equal(packs.status(b.id).state, 'waiting');
  await packs.settled();
  assert.equal(packs.status(a.id).state, 'done');
  assert.equal(packs.status(b.id).state, 'done');
  assert.equal(spawn.runs.length, 2);
});

test('refusals: not a saved recording, no font, no ffmpeg, too many, a full disk', async () => {
  await assert.rejects((await setup({ clipState: 'recording' })).packs.create(request()), { code: 'NOT_FOUND' });
  await assert.rejects((await setup({ kind: 'live' })).packs.create(request()), { code: 'VALIDATION' });
  await assert.rejects((await setup({ fontFile: null })).packs.create(request({ watermark: true })), { code: 'UNAVAILABLE', message: /font/ });
  await assert.rejects((await setup({ ffmpeg: false })).packs.create(request({ watermark: true })), { code: 'UNAVAILABLE', message: /ffmpeg/ });
  await assert.rejects((await setup({ freeBytes: 10 })).packs.create(request()), { code: 'LIMIT', message: /disk/ });
  const { packs } = await setup({ maxKept: 1 });
  await packs.create(request());
  await assert.rejects(packs.create(request()), { code: 'LIMIT' });
  const waiting = await setup();
  const creates = [];
  for (let i = 0; i <= MAX_WAITING; i += 1) creates.push(await waiting.packs.create(request({ watermark: true })).catch((e) => e));
  await assert.rejects(waiting.packs.create(request()), { code: 'BUSY' });
  await waiting.packs.settled();
});

test('a pack an earlier run did not finish is marked failed after a restart; finished ones stay', async () => {
  const { packs, make, root } = await setup();
  const done = await packs.create(request());
  await packs.settled();
  await writeFile(path.join(root, 'evidence', 'ev_20261222T100500_0badf00d.json'), JSON.stringify({ id: 'x', state: 'building', createdAt: 1 }));
  await writeFile(path.join(root, 'evidence', 'ev_20261222T100500_0badf00d.zip.part'), 'half');
  const again = await make();
  assert.equal(again.status(done.id).state, 'done');
  const unfinished = again.status('ev_20261222T100500_0badf00d');
  assert.equal(unfinished.state, 'failed');
  assert.match(unfinished.error, /restarted/);
  assert.ok(!(await readdir(path.join(root, 'evidence'))).includes('ev_20261222T100500_0badf00d.zip.part'));
});

test('deleting a pack removes its zip and record; unknown or malformed ids are refused', async () => {
  const { packs, root } = await setup();
  const done = await packs.create(request());
  await packs.settled();
  assert.equal(await packs.remove(done.id), true);
  assert.deepEqual(await readdir(path.join(root, 'evidence')), []);
  assert.equal(await packs.remove(done.id), false);
  assert.equal(await packs.remove('../../etc/passwd'), false);
  assert.equal(packs.status('../x'), null);
  assert.equal(await packs.file('ev_bad'), null);
  assert.equal(packDownloadName({ cameraNo: 2, stamp: '20261221T100000' }), 'evidence-camera2-20261221T100000.zip');
});
