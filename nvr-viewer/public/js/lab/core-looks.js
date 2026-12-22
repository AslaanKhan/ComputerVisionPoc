// Layer 3's looks with the detector, for lab-core.js:
// - moving areas: close-ups of up to two numbered moving areas name them (movers.js), and every person
//   they show is followed (people.js); a close-up that would be most of the picture becomes one
//   whole-picture look instead;
// - people already followed: their own close-ups, up to four in one batch at 320 × 320 (about 54 ms for
//   four on this PC, against 76 ms for one at 640), keep their boxes fresh several times a second.
// Each look uses the current frame: following people needs where they are now.
import { containment, expandRect, lookedAt } from './objects.js';
import { createMoverNames, pickLooks } from './movers.js';
import { createPause } from './watchdog.js';

export const LOOKS_PER_TURN = 2; // moving areas looked at closely per look
const CROP_WIDTH = 640; // the longest side of a close-up (the model looks at 640 × 640)
const CROWD_SHARE = 0.5; // a close-up covering more of the picture than this: look at the whole picture
const CROWD_WIDTH = 960;
const PERSON_MIN = 0.3; // people found less surely than this are not followed
const MOVING_INSIDE = 0.3; // a person this much inside a moving area counts as moving
const MAX_FAILURES = 3;
const RATE_WINDOW_MS = 2000;
// Quick looks at people already followed.
const PERSON_LOOK_MS = 150; // each person is looked at again after this long (at most; turns set the pace)
const PEOPLE_PER_LOOK = 4;
const PERSON_LOOK_SIZE = 320;
const PERSON_CROP_PX = 480;
const PERSON_MARGIN = 0.3;
const PERSON_MIN_SHARE = 0.12;

/** Counts events over the last two seconds, for "so many a second". */
export function createRate() {
  let times = [];
  return {
    tick(now, n = 1) { times = [...times.filter((t) => now - t < RATE_WINDOW_MS), ...Array(n).fill(now)]; },
    perSecond(now) { return times.filter((t) => now - t < RATE_WINDOW_MS).length / (RATE_WINDOW_MS / 1000); },
  };
}

/**
 * @param {{ video: HTMLVideoElement, settings: () => object, filtered: (d: object[]) => object[], people: object,
 *   room: object, onSeen: (tracks: ReadonlyArray<object>, now: number) => void, wallClock: () => number,
 *   isStopped: () => boolean }} options onSeen: after each look, the person tracks (for marking the frames used)
 */
export function createLooks({ video, settings, filtered, people, room, onSeen, wallClock, isStopped }) {
  const movers = {
    names: createMoverNames(), lastLook: new Map(), ms: 0, looks: createRate(), crowd: 0, nextAt: 0, note: '',
  };
  // Several failed looks in a row (the AI away, or its worker being replaced): naming rests a while, then tries again.
  const pause = createPause({ failures: MAX_FAILURES });
  const quick = { lastLook: new Map(), ms: 0, looks: createRate(), crops: createRate() };

  const namesOn = () => settings().layers.names;
  const moversDue = (now, tracks) => namesOn() && tracks.some((t) => t.confirmed && !t.missed) && now >= movers.nextAt;
  const followed = (now) => people.list(now).filter((p) => p.confirmed);
  const peopleDue = (now) => namesOn() && settings().layers.people !== false
    && followed(now).some((p) => now - (quick.lastLook.get(p.id) ?? -Infinity) >= PERSON_LOOK_MS);

  /** Which moving areas to look at; the whole picture when a close-up would be most of it anyway. */
  function planMovers(now, tracks) {
    const alive = tracks.filter((t) => t.confirmed);
    movers.lastLook = new Map(alive.filter((t) => movers.lastLook.has(t.id)).map((t) => [t.id, movers.lastLook.get(t.id)]));
    const picks = pickLooks(alive, movers.lastLook, LOOKS_PER_TURN);
    if (!picks.length) return null;
    const crowd = picks.some((p) => p.crop.w * p.crop.h > CROWD_SHARE);
    const looked = crowd ? pickLooks(alive, movers.lastLook, alive.length) : picks;
    movers.lastLook = new Map([...movers.lastLook, ...looked.map((p) => [p.id, now])]);
    return { picks: looked, crowd };
  }

  /** Every person this look found, followed as a person of their own. */
  function follow(finds, crops, now, tracks) {
    const wall = wallClock();
    const moving = tracks.filter((t) => t.confirmed && !t.missed);
    const found = finds.filter((d) => d.label === 'person' && d.score >= PERSON_MIN).map((d) => ({
      x: d.x, y: d.y, w: d.w, h: d.h, score: d.score, colors: d.colors ?? null, wall,
      moving: moving.some((t) => containment(d, t) >= MOVING_INSIDE),
    }));
    people.update(found, { now, looked: (box) => !crops || lookedAt(box, crops) });
    onSeen(people.raw(), now);
  }

  async function moversLook(detector, now, tracks) {
    if (!moversDue(now, tracks)) return false;
    const plan = planMovers(now, tracks);
    if (!plan) return false;
    const s = settings();
    try {
      const { detections, ms: took } = await detector.detect(video, plan.crowd
        ? { width: CROWD_WIDTH, crops: [], cropWidth: CROP_WIDTH, evenLight: s.evenLight, whole: true }
        : { crops: plan.picks.map((p) => p.crop), cropWidth: CROP_WIDTH, evenLight: s.evenLight, whole: false });
      if (isStopped()) return true;
      const at = performance.now();
      const finds = filtered(detections);
      movers.names.record(plan.picks, finds, room.state().items, at);
      follow(finds, plan.crowd ? null : plan.picks.map((p) => p.crop), at, tracks);
      movers.ms = movers.ms ? movers.ms + (took - movers.ms) * 0.2 : took;
      movers.looks.tick(at);
      quick.crops.tick(at, plan.crowd ? 1 : plan.picks.length);
      if (plan.crowd) movers.crowd += 1;
      pause.ok();
      movers.note = '';
      movers.nextAt = performance.now();
    } catch (err) {
      if (isStopped()) return true;
      // Only naming rests: the room scan and the motion steps carry on.
      const at = performance.now();
      const restMs = pause.failed(at);
      movers.note = restMs ? `Naming moving things paused (${err.message}); trying again in ${Math.round(restMs / 1000)} s.`
        : `Naming moving things failed (${err.message}); trying again.`;
      movers.nextAt = at + restMs;
    }
    return true;
  }

  /** Quick close-ups of the people followed longest without a look, in one batch. */
  async function peopleLook(detector, now, tracks) {
    if (!peopleDue(now)) return false;
    const due = followed(now).sort((a, b) => (quick.lastLook.get(a.id) ?? -Infinity) - (quick.lastLook.get(b.id) ?? -Infinity))
      .slice(0, PEOPLE_PER_LOOK);
    const crops = due.map((p) => expandRect(p, PERSON_MARGIN, PERSON_MIN_SHARE));
    quick.lastLook = new Map([...[...quick.lastLook].filter(([id]) => people.raw().some((t) => t.id === id)), ...due.map((p) => [p.id, now])]);
    try {
      const { detections, ms: took } = await detector.detect(video, {
        crops, cropWidth: PERSON_CROP_PX, evenLight: settings().evenLight, whole: false, size: PERSON_LOOK_SIZE,
      });
      if (isStopped()) return true;
      const at = performance.now();
      follow(filtered(detections), crops, at, tracks);
      quick.ms = quick.ms ? quick.ms + (took - quick.ms) * 0.2 : took;
      quick.looks.tick(at);
      quick.crops.tick(at, crops.length);
    } catch {
      // A failed quick look changes nothing; the moving-area looks report detector trouble.
    }
    return true;
  }

  /** Numbered moving areas, each with its name once enough looks agree. */
  function namedAreas(now, tracks, ready) {
    const confirmed = tracks.filter((t) => t.confirmed);
    if (!settings().layers.names || !ready) return confirmed;
    return confirmed.map((t) => {
      const n = movers.names.nameOf(t.id, now);
      return n.confirmed ? { ...t, label: n.label, score: n.score, items: n.items } : t;
    });
  }

  return Object.freeze({
    moversDue, peopleDue, moversLook, peopleLook, namedAreas, namesOn,
    keepAreas: (ids) => movers.names.keepOnly(ids),
    movers, quick,
  });
}
