// A recorder whose playback stops well before the end asked for (seen on a real Hikvision behind
// the ISUP gateway: a 10-minute export stopped after ~95 s, go2rtc played the range again from
// its start ~25 s later, and the file was kept as if complete). The export now goes on from the
// time reached, in parts, and joins them; or, when the recorder gets no further, keeps what it
// has as "partial". A fake ffmpeg on a simulated clock (helpers/restarting-source.js); nothing
// starts a real process or reaches a recorder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createMp4Jobs } from '../src/clips/mp4-jobs.js';
import { exportWallLimitMs, recordingInputArgs } from '../src/clips/clip-sources.js';
import {
  MAX_PARTS, concatList, isPartial, joinArgs, nextPart,
} from '../src/clips/export-parts.js';
import { restartingSource, simClock } from './helpers/restarting-source.js';

const NVR_ID = '1a2b3c4d';
const playName = (n) => `nvr_${NVR_ID}_pb_1_${1766311200 + n}_abcde${n % 10}`;

/** ffmpeg joining parts: writes the output and remembers the list it was given. */
function withJoin(spawnFn, joins) {
  return (bin, args, opts) => {
    if (!args.includes('concat')) return spawnFn(bin, args, opts);
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    const list = args[args.indexOf('-i') + 1];
    readFile(list, 'utf8').then(async (text) => {
      joins.push({ args, text });
      await writeFile(args.at(-1), Buffer.alloc(4096, 2));
      child.emit('exit', 0);
    });
    return child;
  };
}

async function partsRun({ maxSecs = 600, passSecs = 95, gapMs = 25_000, canContinue = () => true } = {}) {
  const clock = simClock();
  const fake = restartingSource({ clock, secs: passSecs, gapMs });
  const joins = [];
  const dir = await mkdtemp(path.join(tmpdir(), 'nvr-export-parts-'));
  const infos = [];
  const jobs = createMp4Jobs({
    dir, ffmpegBin: 'ffmpeg-test', spawnFn: withJoin(fake.spawnFn, joins), logger: { warn() {}, info: (m) => infos.push(m) },
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, statfsFn: async () => ({ bavail: 1e9, bsize: 4096 }),
  });
  const offsets = [];
  const ends = [];
  const clip = await jobs.start({
    kind: 'rec', nvrId: NVR_ID, source: 1, stamp: '20261221T100000', inputArgs: recordingInputArgs(playName(0)),
    maxSecs, wallLimitMs: exportWallLimitMs(maxSecs), watchEnd: true, onEnd: (v) => ends.push(v),
    continueFrom: async (offset) => {
      offsets.push(offset);
      return canContinue(offsets.length) ? { inputArgs: recordingInputArgs(playName(offsets.length)) } : null;
    },
  });
  /** Runs the simulated clock until the export has ended, letting the file work happen in between. */
  async function runToEnd(limitMs = 3_000_000) {
    for (let t = 0; t < limitMs; t += 500) {
      clock.advance(500);
      await new Promise((r) => setTimeout(r, 1));
      const now = await jobs.status(clip.id);
      if (now.state === 'done' || now.state === 'failed') return now;
    }
    throw new Error(`the export did not end: ${JSON.stringify(await jobs.status(clip.id))}`);
  }
  return { clock, fake, jobs, clip, dir, joins, offsets, ends, infos, runToEnd };
}

test('nextPart: goes on from the whole second reached, and stops when complete or stuck', () => {
  assert.deepEqual(nextPart({ maxSecs: 600, offsetSecs: 0, reachedSecs: 94.96, parts: 0, stalls: 0 }), { cutSecs: 94, nextOffset: 94, stalls: 0 });
  assert.deepEqual(nextPart({ maxSecs: 600, offsetSecs: 94, reachedSecs: 94.96, parts: 1, stalls: 0 }), { cutSecs: 94, nextOffset: 188, stalls: 0 });
  assert.equal(nextPart({ maxSecs: 600, offsetSecs: 564, reachedSecs: 35.96, parts: 6, stalls: 0 }), null, 'complete');
  assert.equal(nextPart({ maxSecs: 600, offsetSecs: 0, reachedSecs: 597, parts: 0, stalls: 0 }), null, 'within the slack');
  assert.deepEqual(nextPart({ maxSecs: 600, offsetSecs: 10, reachedSecs: 1.5, parts: 1, stalls: 0 }), { cutSecs: 1, nextOffset: 11, stalls: 1 });
  assert.equal(nextPart({ maxSecs: 600, offsetSecs: 10, reachedSecs: 1.5, parts: 2, stalls: 1 }), null, 'a second stall in a row');
  assert.equal(nextPart({ maxSecs: 6000, offsetSecs: 10, reachedSecs: 90, parts: MAX_PARTS - 1, stalls: 0 }), null, 'part limit');
  assert.equal(nextPart({ maxSecs: 600, offsetSecs: 0, reachedSecs: null, parts: 0, stalls: 0 }).stalls, 1, 'no media time known is no progress');
});

test('the join list cuts every part but the last where the next starts, by bare name', () => {
  const id = `rec_${NVR_ID}_1_20261221T100000_abcdef`;
  assert.equal(concatList([{ name: `${id}.piece1.mp4`, cutSecs: 94 }, { name: `${id}.piece2.mp4`, cutSecs: null }]),
    `ffconcat version 1.0\nfile '${id}.piece1.mp4'\noutpoint 94.000\nfile '${id}.piece2.mp4'\n`);
  assert.throws(() => concatList([{ name: "../x.mp4' ; evil", cutSecs: null }]), /Not a part name/);
  const args = joinArgs('/d/list.txt', '/d/out.mp4.part');
  assert.equal(args[args.indexOf('-c') + 1], 'copy', 'stream copy only');
  assert.ok(!args.includes('-safe'), 'the concat demuxer keeps its safe mode');
  assert.equal(isPartial(125, 600), true);
  assert.equal(isPartial(597, 600), false);
});

test('a 10-minute export whose playback stops every ~95 s is carried on in parts and saved whole', async () => {
  const { fake, offsets, joins, runToEnd, dir, clip, ends, infos } = await partsRun();
  const done = await runToEnd();
  assert.equal(done.state, 'done');
  assert.equal(done.partial, false);
  assert.ok(done.receivedSecs >= 595 && done.receivedSecs <= 600, `received ${done.receivedSecs} s`);
  assert.deepEqual(offsets, [94, 188, 282, 376, 470, 564], 'each new playback starts where the last one got to');
  for (const run of fake.runs) {
    // ffmpeg writes a few frames of the replay before the restart is seen; the cut below drops them.
    assert.ok(run.written.filter((w) => w.pass > 0).length <= 8, 'at most a report of the replay reaches a part');
  }
  assert.deepEqual(fake.runs.map((r) => Number(r.args[r.args.indexOf('-t') + 1])), [600, 506, 412, 318, 224, 130, 36], 'each part asks only for what is left');
  assert.equal(joins.length, 1, 'the parts are joined once');
  const cuts = [...joins[0].text.matchAll(/outpoint (\S+)/g)].map((m) => Number(m[1]));
  assert.deepEqual(cuts, [94, 94, 94, 94, 94, 94], 'every part but the last ends where the next begins');
  assert.equal((joins[0].text.match(/^file /gm) ?? []).length, 7);
  assert.deepEqual(await readdir(dir), [`${clip.id}.mp4`], 'parts and list are cleaned away');
  assert.equal(ends.length, 1, 'the play stream is closed once, at the very end');
  assert.ok(infos.some((m) => /going on from there/.test(m)));
});

test('a recorder that gets no further: the export is kept as partial and says how much it holds', async () => {
  const { offsets, runToEnd, joins } = await partsRun({ maxSecs: 600, passSecs: 2, gapMs: 5_000 });
  const done = await runToEnd();
  assert.equal(done.state, 'done');
  assert.equal(done.partial, true);
  assert.ok(done.receivedSecs > 2 && done.receivedSecs < 4, `received ${done.receivedSecs} s`);
  assert.deepEqual(offsets, [1], 'one try more, then it stops (two stalls in a row)');
  assert.equal(joins.length, 1);
});

test('when the next part cannot be opened, what arrived is kept as partial', async () => {
  const { offsets, runToEnd } = await partsRun({ canContinue: () => false });
  const done = await runToEnd();
  assert.equal(done.state, 'done');
  assert.equal(done.partial, true);
  assert.equal(done.receivedSecs, 94, 'the part kept ends at the second the next one would have started');
  assert.deepEqual(offsets, [94]);
});

test('Stop pressed by the person ends the export there: no further parts', async () => {
  const { jobs, clip, clock, offsets, fake } = await partsRun();
  clock.advance(30_000);
  const stopping = jobs.stop(clip.id);
  clock.advance(1_000);
  const done = await stopping;
  assert.equal(done.state, 'done');
  assert.equal(done.partial, true);
  assert.deepEqual(offsets, []);
  assert.equal(fake.runs.length, 1);
});

test('while it runs, an export reports how much has arrived and in which part', async () => {
  const { jobs, clip, clock } = await partsRun();
  clock.advance(40_000);
  const now = await jobs.status(clip.id);
  assert.equal(now.state, 'recording');
  assert.equal(now.parts, 1);
  assert.ok(now.receivedSecs > 30 && now.receivedSecs < 40, `received ${now.receivedSecs} s`);
});
