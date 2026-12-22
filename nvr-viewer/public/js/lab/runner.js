// The lab without its panel, for unattended watching (tools/lab/watch.html) and for replaying a
// recording: layers 1–3, people, faces and saving, on any playing <video> (a camera's live player or
// a plain <video src="…mp4">, same-site so its pixels can be read). Nothing is drawn here; scene()
// gives what the panel would draw, for a page that wants to draw it (the replay page).
// Every runner on a page shares one detection worker and its models, taking turns fairly
// (lab-shared.js), and one face book, so a person met on one camera is known on the others.
//
//   const runner = await createLabRunner({ video, camera: { nvrId: '69ad3db5', cameraNo: 1, name: 'Service area' } });
//   runner.stats(); runner.stop();
import { createLabCore, DEFAULT_SETTINGS } from './lab-core.js';
import { followFrames } from './follow-frames.js';
import { joinShared } from './lab-shared.js';
import { aiStatus } from './ai-status.js';

const NVR_ID = /^[a-f0-9]{8}$/;
const STATUS_MS = 1000;

const round1 = (v) => Math.round(v * 10) / 10;

/** "<nvrId>:<cameraNo>", or null when either part is not valid (then nothing is saved). */
function cameraKey(nvrId, cameraNo) {
  const no = Number(cameraNo);
  return NVR_ID.test(String(nvrId ?? '')) && Number.isInteger(no) && no >= 0 && no <= 999 ? `${nvrId}:${no}` : null;
}

function statsOf(info, camera, now) {
  const f = info.faces;
  const people = info.people.raw();
  const e = info.everyFrame;
  return {
    camera: camera.key, name: camera.name,
    detector: info.vision.state,
    ai: aiStatus(info.vision),
    framesPerSecond: round1(info.frames.perSecond(now)),
    movingAreas: info.tracks.filter((t) => t.confirmed).length,
    people: { now: people.filter((p) => p.confirmed).length, numbered: info.people.issued() },
    looksPerSecond: round1(info.movers.looks.perSecond(now)),
    quickLooksPerSecond: round1(info.quick.looks.perSecond(now)),
    analysedPerSecond: { people: round1(info.quick.crops.perSecond(now)), heads: round1(info.heads.perSecond(now)) },
    pageMsPerFrame: round1(info.cost.frameMs),
    sharp: { scored: info.sharp.scored, held: info.sharp.held, fromSharper: f.sharpHeads, heads: f.heads, pictures: info.pictures.made },
    everyFrame: { state: e.state, saved: e.saved, dropped: e.dropped, bytes: e.bytes, bytesPerMinute: e.bytesPerMinute, leftMs: e.leftMs, note: e.note || undefined },
    wholePictureLooks: info.movers.crowd,
    roomScans: info.room.state().scans,
    faces: { looks: f.tally.looks ?? 0, seen: f.tally.seen ?? 0, read: f.tally.read ?? 0, models: f.engine ? 'loaded' : 'not loaded yet', paused: f.pausedUntil > now },
    saving: info.storing, store: info.store,
    notes: [info.vision.note, info.room.state().note, f.note, ...info.notes].filter(Boolean),
  };
}

function statusText(s) {
  if (s.detector === 'loading') return `${s.name || s.camera}: loading object identification…`;
  if (s.detector === 'failed') return `${s.name || s.camera}: ${s.notes[0] ?? 'object identification not available'}`;
  const saving = s.saving ? `saving (${s.store.sent} sent)` : 'not saving';
  const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const e = s.everyFrame;
  const test = e.state === 'on' ? `; keeping every frame (${e.saved} saved, ${Math.ceil(e.leftMs / 60000)} min left)`
    : e.note ? `; ${e.note}` : '';
  return `${s.name || s.camera}: ${aiNote(s.ai)}${count(s.people.now, 'person', 'people')}, ${count(s.movingAreas, 'moving area', 'moving areas')}, `
    + `${count(s.faces.read, 'face', 'faces')} read; ${saving}${test}`;
}

/** The AI's state when it is not as it should be (so a stuck lab does not look busy). */
function aiNote(ai) {
  return ai.level === 'down' || ai.level === 'degraded' ? `${ai.text}. ` : '';
}

/**
 * Runs the lab on a video until stopped.
 * @param {{ video: HTMLVideoElement, camera: { nvrId: string, cameraNo: number, name?: string }, store?: boolean,
 *   onStatus?: (text: string, stats: object) => void, wallClock?: () => number, settings?: object }} options
 *   store: save findings to the lab server's database when it answers (default true);
 *   wallClock: the time saved with findings, e.g. a recording's own time when replaying (default Date.now);
 *   settings: lab settings (default: every layer on, as the panel starts); source: "watch", "replay"…
 *   (saved with an every-frame test)
 * @returns {Promise<{ stop: () => void, stats: () => object, scene: () => object, setKeepEveryFrame: (on: boolean) => void }>}
 *   setKeepEveryFrame(on, minutes?): the "keep every frame of each person (test)" switch; a session stops after
 *   `minutes` (15 unless set)
 */
export async function createLabRunner({
  video, camera, store = true, onStatus = () => {}, wallClock, settings = DEFAULT_SETTINGS, source = 'watch',
}) {
  if (!video || typeof video.play !== 'function' || !('videoWidth' in video)) throw new TypeError('createLabRunner needs a <video> element');
  if (!camera || typeof camera !== 'object') throw new TypeError('createLabRunner needs camera: { nvrId, cameraNo, name }');
  const cam = { key: cameraKey(camera.nvrId, camera.cameraNo), name: String(camera.name ?? '').slice(0, 80) };
  const shared = joinShared();
  await shared.ready;
  let current = settings;
  const core = createLabCore({
    video, camera: cam, shared, settings: () => current, store: store && cam.key !== null, source, ...(wallClock ? { wallClock } : {}),
  });
  let lastStatus = '';
  let lastStatusAt = 0;
  let stopped = false;
  const unfollow = followFrames(video, (now) => {
    core.frame(now);
    if (now - lastStatusAt < STATUS_MS) return;
    lastStatusAt = now;
    const s = statsOf(core.info(), cam, now);
    const text = statusText(s);
    if (text !== lastStatus) { lastStatus = text; onStatus(text, s); }
  }, { whenHidden: 'poll' });
  if (store && cam.key === null) onStatus('Camera id not valid (want nvrId of 8 hex digits and a camera number): findings are not saved.', null);

  return Object.freeze({
    stop() {
      if (stopped) return;
      stopped = true;
      unfollow();
      core.stop();
      shared.leave();
    },
    stats: () => statsOf(core.info(), cam, performance.now()),
    /** What the panel would draw now (boxes in 0..1): people, moving areas, faces, the room, motion regions. */
    scene() {
      const now = performance.now();
      const info = core.info();
      return { ...core.scene(now), regions: info.lastFrame?.result.regions ?? [], flow: info.lastFrame?.result.flow ?? [],
        frameWidth: info.lastFrame?.width ?? 0, layers: current.layers };
    },
    setKeepEveryFrame(on, minutes) {
      const everyFrameMinutes = minutes ?? current.everyFrameMinutes;
      if (Boolean(on) !== Boolean(current.everyFrame) || everyFrameMinutes !== current.everyFrameMinutes) {
        current = Object.freeze({ ...current, everyFrame: Boolean(on), everyFrameMinutes });
      }
    },
  });
}
