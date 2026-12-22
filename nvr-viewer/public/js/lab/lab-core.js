// The lab's work on one video, shared by the panel lab (motion-lab.js) and the unattended runner
// (runner.js). No drawing here: the caller feeds frames in and gets each frame's result back (onFrame).
// 1. Motion, on every frame: change, foreground, moving areas, numbering (layer 1).
// 2. Room inventory, slow: a clean still picture scanned every half minute (core-room.js).
// 3. Moving things and people, often (core-looks.js): close-ups of the numbered moving areas name them,
//    every person found is followed as a person of their own (people.js), and the people followed
//    get quick close-ups of their own several times a second.
// Every frame, each person followed is also scored for sharpness (frame-sampler.js): face reads
// (core-faces.js) and the sighting pictures saved (core-sightings.js) use the person's sharpest frame
// of the last second, not whatever frame is current. With the "keep every frame" test on
// (frame-session.js) each person's crop on every frame is saved, to judge those picks against.
// Reading pixels back from the graphics card is slow (5–20 ms each time), so it is done in a worker
// (frame-worker.js); this thread only makes small ImageBitmaps (well under 1 ms) and runs the arithmetic.
// The detector is shared with every other lab on the page: work waits for a turn (turns.js), and is
// planned when the turn comes, so it always uses the newest frame.
import { analysisSize } from './frames.js';
import { createPipeline } from './pipeline.js';
import { createTracker } from './tracker.js';
import { SHOW_SCORE } from './inventory.js';
import { onlyExpected } from './objects.js';
import { createPeopleTracker } from './people.js';
import { createRoomLayer } from './core-room.js';
import { createFaceLayer } from './core-faces.js';
import { createSightings } from './core-sightings.js';
import { createLooks, createRate, LOOKS_PER_TURN } from './core-looks.js';
import { createFrameLink } from './frame-link.js';
import { createFrameSampler } from './frame-sampler.js';
import { createFrameSession } from './frame-session.js';

export { createRate, LOOKS_PER_TURN };
export const DEFAULT_SETTINGS = Object.freeze({
  sensitivity: 7, showScore: SHOW_SCORE, expectedOnly: true, evenLight: true, everyFrame: false,
  layers: Object.freeze({ regions: true, flow: false, tracks: true, names: true, people: true, inventory: false, faces: true }),
});
const ANALYSIS_WIDTH = 320;
const LEARN_SECONDS = 5; // the background follows a lasting change over about this long
const MAX_STEP_S = 0.5; // after a pause, learn as if only this much time had passed
const MIN_AREA_SHARE = 0.0015;
const MAX_MISSED = 10; // frames a numbered moving area may vanish before its number is let go
const CONFIRM_HITS = 3; // frames a moving area must be seen before it gets a number
const MAX_GRABS = 2; // frames on their way to the worker; past this a frame is skipped
const STALE_MS = 700; // a person not found for this long is drawn dimmed
const CAMERA_KEY = /^[a-f0-9]{8}:\d{1,3}$/;
// The order of turns: faces and quick looks at followed people come round twice as often as the search of
// moving areas (they are what the pictures are made of; a job that is not due passes its turn on).
const JOBS = ['faces', 'people', 'movers', 'faces', 'people'];

const isPlaying = (video) => Boolean(video && video.readyState >= 2 && video.videoWidth);
const centreInside = (a, b) => {
  const cx = a.x + a.w / 2;
  const cy = a.y + a.h / 2;
  return cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h;
};
const thresholdFor = (sensitivity) => 64 - sensitivity * 5;
const ema = (old, value, k = 0.1) => (old ? old + (value - old) * k : value);

/**
 * @param {{ video: HTMLVideoElement, camera: { key: string | null, name: string }, shared: object,
 *   settings?: () => typeof DEFAULT_SETTINGS, store?: boolean, wallClock?: () => number, source?: string,
 *   onFrame?: (result: object, now: number) => void }} options
 *   camera.key: "<nvrId>:<cameraNo>" (findings are saved only with one); shared: joinShared();
 *   wallClock: the time saved with findings (a recording's own time when replaying one);
 *   source: where the lab runs ("panel", "watch", "replay"), saved with an every-frame test
 */
export function createLabCore({
  video, camera, shared, settings = () => DEFAULT_SETTINGS, store = true, wallClock = () => Date.now(), source = 'panel', onFrame = () => {},
}) {
  const filtered = (detections) => (settings().expectedOnly ? onlyExpected(detections) : detections);
  const storing = () => store && CAMERA_KEY.test(camera.key ?? '') && shared.store.isOn();
  const isCurrent = () => !stopped;

  let stopped = false;
  let pipeline = null;
  let lastFrameAt = 0;
  let tracks = [];
  let lastFrame = null;
  let seq = 0;
  const cost = { frameMs: 0, syncMs: 0, pixelsMs: 0, grabMs: 0, skipped: 0, lastError: '' };
  const tracker = createTracker({ maxMissed: MAX_MISSED, minHits: CONFIRM_HITS });
  const people = createPeopleTracker();
  const frames = createRate();
  const vision = { state: 'loading', note: '', detector: null };
  const turn = { ticket: null, running: false, next: 0 };
  const link = createFrameLink({ onSession: (s) => everyFrame.workerStatus(s), onStill: (info) => room.stillAdded(info) });
  const everyFrame = createFrameSession({ link, camera, source });
  const testOn = () => everyFrame.tick();
  const sampler = createFrameSampler({ link, keepEvery: () => (testOn() ? {} : null) });
  const room = createRoomLayer({ showScore: () => settings().showScore, filtered, link });
  const sightings = createSightings({ shared, camera, storing, testing: () => everyFrame.state() === 'on', sampler, link, pick: everyFrame.pick });
  const faces = createFaceLayer({ shared, camera, storing, wallClock, onFaceRead: (read) => sightings.faceRead(read) });
  const looks = createLooks({
    video, settings, filtered, people, room, wallClock, isStopped: () => stopped,
    onSeen: (list, now) => list.filter((t) => t.lastAt === now).forEach((t) => everyFrame.pick(t.id, sampler.lastSeq(t.id), 'look')),
  });
  const heads = createRate();

  Promise.all([shared.detector, shared.ready]).then(([d]) => {
    if (stopped) return;
    Object.assign(vision, { detector: d, state: 'ready', note: d.note ? `${d.note} ` : '' });
  }, (err) => {
    Object.assign(vision, { state: 'failed', note: `Object identification not available: ${err.message}` });
  });

  function cannotRead(err) {
    // A video from another site (without permission to read it) cannot be analysed at all.
    Object.assign(vision, { state: 'failed', note: `This video's picture cannot be read here (${err.name || err.message}); the lab stopped on it.` });
    stop();
  }

  /** The every-frame test follows its switch. */
  function followSwitch() {
    const want = Boolean(settings().everyFrame) && (storing() || (source === 'replay' && CAMERA_KEY.test(camera.key ?? '')));
    const state = everyFrame.state();
    if (want && state === 'off') everyFrame.start(settings().everyFrameMinutes);
    if (!want && (state === 'on' || state === 'starting')) everyFrame.stop('asked');
    if (!want && state === 'ended') everyFrame.reset(); // ended by its time: ticking it again starts a new one
  }

  /** Every new video frame: small pictures are cut now; the pixels come back from the worker (onPixels). */
  function frame(now) {
    if (stopped || !isPlaying(video)) return;
    const start = performance.now();
    if (link.inFlight('grab') >= MAX_GRABS) { cost.skipped += 1; return; }
    const { width, height } = analysisSize(video.videoWidth, video.videoHeight, ANALYSIS_WIDTH);
    seq += 1;
    let shot;
    try {
      shot = createImageBitmap(video, { resizeWidth: width, resizeHeight: height, resizeQuality: 'low' });
    } catch (err) {
      cannotRead(err);
      return;
    }
    followSwitch();
    if (settings().layers.people !== false) {
      sampler.capture(video, people.list(now).filter((p) => p.confirmed), { now, seq, wall: wallClock() });
    }
    const syncMs = performance.now() - start;
    shot.then((bitmap) => link.ask('grab', { bitmap }, [bitmap]))
      .then((r) => onPixels(r, now, syncMs))
      .catch((err) => {
        if (err?.name === 'SecurityError') cannotRead(err);
        else if (!stopped) cost.lastError = err?.message || String(err);
      });
  }

  /** Layer 1 on the frame's pixels, then the rest when their time (and the detector's turn) comes. */
  function onPixels({ rgba, width, height, ms: grabMs }, now, syncMs) {
    if (stopped) return;
    const start = performance.now();
    if (!pipeline || pipeline.width !== width || pipeline.height !== height) pipeline = createPipeline(width, height);
    // Learning by time, not by frame count, so the background behaves the same at any frame rate.
    const step = lastFrameAt ? Math.min(MAX_STEP_S, (now - lastFrameAt) / 1000) : 0;
    lastFrameAt = now;
    const result = pipeline.run(rgba, {
      threshold: thresholdFor(settings().sensitivity), learnRate: 1 - Math.exp(-step / LEARN_SECONDS), minAreaShare: MIN_AREA_SHARE,
    });
    frames.tick(now);
    tracks = tracker.update(result.regions);
    looks.keepAreas(tracks.map((t) => t.id));
    room.addFrame(video, result, width, height, now);
    people.tick(now);
    sampler.keepOnly(new Set(people.raw().map((t) => t.id)));
    sightings.report(people.raw(), people.takeEnded(), now);
    maybeTurn(now);
    lastFrame = { result, width, height };
    const pixelsMs = performance.now() - start;
    Object.assign(cost, {
      syncMs: ema(cost.syncMs, syncMs), pixelsMs: ema(cost.pixelsMs, pixelsMs), frameMs: ema(cost.frameMs, syncMs + pixelsMs), grabMs: ema(cost.grabMs, grabMs),
    });
    onFrame(result, now);
  }

  const facesDue = (now) => settings().layers.faces && faces.due(now);
  // While the detection worker is being replaced, nothing is asked of it (the looks would only fail).
  const detectorOk = () => vision.detector?.health?.().state !== 'restarting';
  const wants = (now) => vision.state === 'ready' && detectorOk()
    && (room.due(now) || looks.moversDue(now, tracks) || looks.peopleDue(now) || facesDue(now));

  function maybeTurn(now) {
    if (turn.ticket || !wants(now)) return;
    const ticket = shared.turns.request();
    turn.ticket = ticket;
    ticket.granted
      .then(() => { turn.running = true; return stopped ? null : runTurn(); })
      .catch((err) => { vision.note = `Lab step failed: ${err?.message || err}`; }) // each job handles its own; this is a bug
      .finally(() => { turn.running = false; turn.ticket = null; ticket.release(); });
  }

  const JOB = {
    faces: (now) => tryFaces(now),
    people: (now) => looks.peopleLook(vision.detector, now, tracks),
    movers: (now) => looks.moversLook(vision.detector, now, tracks),
  };

  /** The turn has come: a due room scan first, then faces, people and moving areas in turn. */
  async function runTurn() {
    if (!isPlaying(video)) return;
    const now = performance.now();
    if (room.due(now)) { await room.scan(vision.detector, settings(), isCurrent); return; }
    for (let k = 0; k < JOBS.length; k += 1) {
      const i = (turn.next + k) % JOBS.length;
      if (await JOB[JOBS[i]](now)) { turn.next = (i + 1) % JOBS.length; return; }
    }
  }

  async function tryFaces(now) {
    if (!facesDue(now)) return false;
    const plan = faces.plan(now, { video, sampler, people: people.list(now).filter((p) => p.confirmed) });
    if (!plan) return false;
    for (const h of plan.heads ?? []) {
      if (h.personId === null) continue;
      everyFrame.pick(h.personId, h.seq, 'face');
      everyFrame.pick(h.personId, h.nowSeq, 'face-now');
    }
    await faces.look(vision.detector, video, plan, people, isCurrent);
    heads.tick(performance.now(), plan.crops.length);
    return true;
  }

  /**
   * What to show: the people followed (each with their own number and path), and the moving areas
   * that hold none of them (things no detector has named as a person).
   */
  function scene(now) {
    const on = settings().layers.people !== false && looks.namesOn() && vision.state === 'ready';
    const shownPeople = !on ? [] : people.list(now).filter((p) => p.confirmed).map((p) => ({
      ...p, stale: now - p.lastAt > STALE_MS, faceName: p.faceGroupId === null ? '' : shared.book.nameOf(p.faceGroupId),
    }));
    const areas = looks.namedAreas(now, tracks, vision.state === 'ready').filter((t) => !shownPeople.some((p) => centreInside(p, t)));
    return { people: shownPeople, areas, faces: faces.state().found, room: room.state().items };
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    // People still in view are saved as seen until now.
    people.endAll();
    sightings.report([], people.takeEnded(), performance.now());
    if (turn.ticket && !turn.running) turn.ticket.release(); // waiting: give the ticket up (a running job lets go itself)
    faces.clearFound();
    everyFrame.stop('asked');
    sampler.stop();
    setTimeout(() => link.close(), 3000); // the worker sends the test's last crops first
  }

  return Object.freeze({
    frame,
    scene,
    stop,
    scanNow: () => room.want(),
    relist: () => room.relist(),
    /** For the panel's numbers and the runner's stats. */
    info: () => ({
      vision: { ...vision, note: [vision.note, looks.movers.note].filter(Boolean).join(' '), health: vision.detector?.health?.() ?? null },
      pipeline, frames, tracker, tracks, movers: looks.movers, quick: looks.quick, heads, room, faces: faces.state(), people, lastFrame,
      cost: { ...cost }, sharp: sampler.stats(), pictures: sightings.stats(), everyFrame: everyFrame.status(),
      storing: storing(), store: shared.store.stats(), notes: [...shared.notes],
    }),
  });
}
