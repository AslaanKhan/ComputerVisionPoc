// The export certificate and the watermark text: what they say, and what they never say.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  buildCertificate, certificateHtml, certificateJson, checksumsText, escapeHtml, localTimeText, recorderFacts,
} from '../src/evidence/certificate.js';
import {
  FONT_CANDIDATES, WATERMARK_FILTER, findFont, runWatermark, watermarkArgs, watermarkLines, watermarkWallMs,
} from '../src/evidence/watermark.js';
import { containedRange } from '../src/evidence/build-pack.js';

const SECRET_RECORDER = Object.freeze({
  id: '1a2b3c4d', name: 'Shop <main>', vendor: 'hikvision', host: '', registrationId: 'J13218363',
  username: 'admin', password: 's3cret-pass', isupKey: 'isup-key-123', updatedAt: 't1',
});
const DIRECT = Object.freeze({ id: '2b3c4d5e', name: 'Depot', vendor: 'cpplus', host: '192.0.2.20', username: 'u', password: 'p4ss-word' });

function sampleCert(overrides = {}) {
  return buildCertificate({
    packId: 'ev_20261222T100000_abcdef01', appVersion: '0.1.0', exportedAt: new Date('2026-12-22T10:00:00.000Z'),
    exportedBy: 'Officer "Jane" <script>', recorder: recorderFacts(SECRET_RECORDER), camera: { number: 3, name: 'Front gate' },
    requested: { start: '2026-12-21T10:00:00', end: '2026-12-21T10:05:00' },
    contained: containedRange('2026-12-21T10:00:00', 299.6),
    files: [
      { name: 'camera3-20261221T100000-original.mp4', role: 'original', size: 1234, sha256: 'a'.repeat(64) },
      { name: 'camera3-20261221T100000-watermarked.mp4', role: 'watermarked', size: 2345, sha256: 'b'.repeat(64) },
    ],
    watermark: { applied: true, lines: ['line one', 'line two'] },
    ...overrides,
  });
}

test('the certificate names the source, both time ranges, every hash, the version and the time in UTC and local', () => {
  const cert = sampleCert();
  assert.equal(cert.recorder.name, 'Shop <main>');
  assert.equal(cert.recorder.brand, 'Hikvision');
  assert.equal(cert.recorder.recorderId, 'J13218363');
  assert.deepEqual(cert.camera, { number: 3, name: 'Front gate' });
  assert.deepEqual(cert.requested, { start: '2026-12-21T10:00:00', end: '2026-12-21T10:05:00' });
  assert.equal(cert.contained.end, '2026-12-21T10:05:00', 'start plus the measured length, rounded');
  assert.equal(cert.contained.durationSecs, 299.6);
  assert.deepEqual(cert.files.map((f) => f.sha256), ['a'.repeat(64), 'b'.repeat(64)], 'the original hash is kept beside the watermarked one');
  assert.equal(cert.appVersion, '0.1.0');
  assert.equal(cert.exportedAt.utc, '2026-12-22T10:00:00.000Z');
  assert.equal(cert.exportedAt.local, localTimeText(new Date('2026-12-22T10:00:00.000Z')));
  assert.match(cert.exportedAt.local, /^2026-12-2\d \d{2}:\d{2}:\d{2} [+-]\d{2}:\d{2}$/);
});

test('no login, password, ISUP key or address ever reaches the certificate', () => {
  for (const nvr of [SECRET_RECORDER, DIRECT]) {
    const cert = sampleCert({ recorder: recorderFacts(nvr) });
    const all = `${certificateJson(cert)}${certificateHtml(cert)}`;
    for (const secret of ['s3cret-pass', 'isup-key-123', 'p4ss-word', 'admin', '192.0.2.20', '"username"', 'password']) {
      assert.ok(!all.includes(secret), `${nvr.id}: ${secret}`);
    }
  }
  assert.equal(recorderFacts(DIRECT).recorderId, null, 'a recorder on this network has no Recorder ID to show');
  assert.equal(recorderFacts(DIRECT).connection, 'On the local network');
});

test('a recorder no longer in the app is described from the note made when the video was saved', () => {
  const facts = recorderFacts(null, 'Old shop');
  assert.equal(facts.name, 'Old shop');
  assert.match(facts.connection, /no longer in this app/);
});

test('the readable page escapes everything and runs no script', () => {
  const html = certificateHtml(sampleCert());
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('Officer &quot;Jane&quot; &lt;script&gt;'));
  assert.ok(html.includes('Shop &lt;main&gt;'));
  assert.ok(html.includes('a'.repeat(64)));
  assert.equal(escapeHtml(`<a href='x'>&`), '&lt;a href=&#39;x&#39;&gt;&amp;');
});

test('the checksum list is in the form sha256sum -c reads', () => {
  assert.equal(checksumsText([{ name: 'a.mp4', sha256: 'f'.repeat(64) }]), `${'f'.repeat(64)}  a.mp4\n`);
});

test('without a known length the contained range says so', () => {
  assert.deepEqual(containedRange('2026-12-21T10:00:00', null), { start: null, end: null, durationSecs: null, complete: null, approximate: null });
});

test('a video short of the requested end is marked incomplete, and the certificate says so', () => {
  const short = containedRange('2026-12-21T10:00:00', 125, '2026-12-21T10:10:00');
  assert.deepEqual(short, { start: '2026-12-21T10:00:00', end: '2026-12-21T10:02:05', durationSecs: 125, complete: false, approximate: true });
  assert.equal(containedRange('2026-12-21T10:00:00', 597, '2026-12-21T10:10:00').complete, true, 'within the slack');
  const cert = sampleCert({ contained: short });
  assert.match(cert.contained.note, /only part of the time asked for/);
  assert.match(certificateHtml(cert), /No, only part of it/);
});

test('a CP Plus save states the range from its first picture, which may be a few seconds early', () => {
  // The VM check of 22 Dec 2026: asked 11:40:00-11:41:00, the video showed 11:39:57-11:41:00
  // (63 s), but the certificate said 11:40:00-11:41:03.
  const range = containedRange('2026-12-21T11:40:00', 63, '2026-12-21T11:41:00', '2026-12-21T11:39:57');
  assert.deepEqual(range, {
    start: '2026-12-21T11:39:57', end: '2026-12-21T11:41:00', durationSecs: 63, complete: true, approximate: false, earlierSecs: 3,
  });
  const cert = sampleCert({ requested: { start: '2026-12-21T11:40:00', end: '2026-12-21T11:41:00' }, contained: range });
  assert.deepEqual(cert.requested, { start: '2026-12-21T11:40:00', end: '2026-12-21T11:41:00' }, 'the requested range stays apart');
  assert.match(cert.contained.note, /3 s before the requested start/);
  const html = certificateHtml(cert);
  assert.match(html, /<td>2026-12-21 11:39:57 to 2026-12-21 11:41:00<\/td>/);
  assert.ok(!html.includes('About 2026-12-21 11:39:57'));
});

test('a first picture that starts late, or is not believable, is handled honestly', () => {
  const late = containedRange('2026-12-21T11:40:00', 50, '2026-12-21T11:41:00', '2026-12-21T11:40:10');
  assert.deepEqual([late.start, late.end, late.complete], ['2026-12-21T11:40:10', '2026-12-21T11:41:00', false], 'starts after the request: not complete');
  const offClock = containedRange('2026-12-21T11:40:00', 60, '2026-12-21T11:41:00', '2026-12-21T09:00:00');
  assert.deepEqual([offClock.start, offClock.approximate], ['2026-12-21T11:40:00', true], 'another clock: counted from the request, approximate');
  assert.equal(containedRange('2026-12-21T11:40:00', 60, '2026-12-21T11:41:00', 'garbage').approximate, true);
});

test('without the first picture\'s time the certificate says the range is approximate', () => {
  const cert = sampleCert({ contained: containedRange('2026-12-21T10:00:00', 299.6, '2026-12-21T10:05:00') });
  assert.equal(cert.contained.approximate, true);
  assert.match(cert.contained.note, /approximate/);
  assert.match(certificateHtml(cert), /About 2026-12-21 10:00:00 to 2026-12-21 10:05:00 \(approximate\)/);
});

test('watermark lines carry camera, recorder, times and who exported, on one line each', () => {
  const lines = watermarkLines({
    cameraNo: 3, cameraName: 'Front\ngate', recorderName: 'Shop', start: '2026-12-21T10:00:00', end: '2026-12-21T10:05:00',
    exportedBy: 'Jane', exportedAtUtc: '2026-12-22T10:00:00.000Z',
  });
  assert.deepEqual(lines, [
    'Camera 3 - Front gate | Recorder: Shop',
    'Recorded 2026-12-21 10:00:00 to 2026-12-21 10:05:00 (recorder clock)',
    'Exported by Jane at 2026-12-22 10:00:00 UTC',
  ]);
});

test('the watermark filter never holds typed text: it reads it from a file, with expansion off', () => {
  assert.match(WATERMARK_FILTER, /textfile=wm\.txt/);
  assert.match(WATERMARK_FILTER, /expansion=none/);
  assert.match(WATERMARK_FILTER, /fontfile=font\.ttf/);
  const args = watermarkArgs('/data/clips/rec_1a2b3c4d_3_20261221T100000_abcdef.mp4');
  assert.equal(args[args.indexOf('-threads') + 1], '1', 'one thread: at most one core');
  assert.equal(args[args.indexOf('-c:a') + 1], 'copy');
  assert.equal(args.at(-1), 'watermarked.mp4');
});

test('the font is the one set when it exists, else the first common one found', () => {
  assert.equal(findFont('/fonts/mine.ttf', (p) => p === '/fonts/mine.ttf'), '/fonts/mine.ttf');
  assert.equal(findFont('/fonts/missing.ttf', () => false), null, 'a font set but missing is not swapped silently');
  assert.equal(findFont('', (p) => p === FONT_CANDIDATES[2]), FONT_CANDIDATES[2]);
  assert.equal(findFont('', () => false), null);
});

test('a long video may take longer to watermark, with a floor', () => {
  assert.equal(watermarkWallMs(10), 5 * 60_000);
  assert.equal(watermarkWallMs(1800), 1800 * 4000);
  assert.equal(watermarkWallMs(null), 5 * 60_000);
});

function fakeChild() {
  const child = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 4242;
  child.kill = () => setImmediate(() => child.emit('exit', null));
  return child;
}

test('a watermark run is put at low priority and fails with a plain message', async () => {
  const priorities = [];
  const child = fakeChild();
  const run = runWatermark({
    ffmpegBin: 'ffmpeg', input: '/x.mp4', cwd: '/tmp', wallMs: 1000, spawnFn: () => child,
    setPriority: (pid, p) => priorities.push([pid, p]),
  });
  child.stderr.emit('data', Buffer.from('No such filter'));
  child.emit('exit', 1);
  await assert.rejects(run, /The watermark could not be added \(No such filter\)/);
  assert.equal(priorities.length, 1);
  assert.equal(priorities[0][0], 4242);
});

test('a watermark run that takes too long is stopped', async () => {
  const child = fakeChild();
  let fire;
  const run = runWatermark({
    ffmpegBin: 'ffmpeg', input: '/x.mp4', cwd: '/tmp', wallMs: 1000, spawnFn: () => child, setPriority: () => { throw new Error('EPERM'); },
    setTimer: (fn) => { fire = fn; return 1; }, clearTimer: () => undefined,
  });
  fire();
  await assert.rejects(run, /took too long/);
});
