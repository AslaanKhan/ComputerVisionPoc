// Layer 3: what the moving things are. The motion steps number each moving area every frame; this
// part looks closely (a close-up cut from the full-size video) at one or two of them at a time and
// builds up evidence for what each one is. Evidence over time fits here, unlike in a still room: a
// moving thing looks a little different in every frame, so the looks are close to independent.
// Things the room inventory already lists (a chair behind a walking person) are not credited to the
// moving area, and furniture is never counted as something a person carries.
import { addMiss, addSighting, certainty, MIN_SIGHTINGS, SHOW_AT, strongest } from './evidence.js';
import { containment, expandRect } from './objects.js';
import { overlap } from './tracker.js';

export const LOOK_MARGIN = 0.6; // a close-up shows this much more on each side: a moving arm's person fits
export const LOOK_MIN_SHARE = 0.25; // and covers at least this much of the picture's width and height
const INSIDE = 0.5; // a find counts for a moving area when this much of the smaller one lies in the other
const SIZE_RATIO = 4; // and, unless it is a person, its size is within 4× of the area's either way
const SAME_PLACE = 0.5; // a find this close (IoU) to a listed room item of its kind is that item
const CARRY_SHARE = 0.5; // a carried thing is smaller than half the person
const CARRY_SCORE = 0.45; // and the detector is fairly sure of it
const CARRY_LOOKS = 2; // in at least this many looks
const CARRY_MS = 5000; // shown while seen within the last few seconds
const PERSON = 'person';
// What a person may be shown carrying. Only things people carry: weak guesses at clothing and jewellery
// ("bracelet", "high heels") came up on almost every look, and furniture behind a person is not carried.
const CARRIABLE = new Set([
  'backpack', 'handbag/satchel', 'luggage', 'briefcase', 'wallet/purse', 'cell phone', 'laptop', 'tablet',
  'cup', 'bottle', 'umbrella', 'book', 'folder', 'notepaper', 'key', 'head phone', 'earphone', 'helmet',
]);
// Things that never move by themselves, so never the name of a moving area: when one is all a look
// finds there, the mover is someone it hides (a person sitting behind a desk), not the desk.
const FIXED = new Set([
  'desk', 'dining table', 'table', 'monitor/tv', 'cabinet/shelf', 'carpet', 'picture/frame', 'potted plant',
  'lamp', 'trash bin can', 'storage box', 'computer box', 'keyboard', 'mouse', 'telephone', 'radiator',
]);
// Parts of a person: never the name of a moving area (moving feet are a person, not "sneakers").
const WORN = new Set([
  'sneakers', 'other shoes', 'leather shoes', 'boots', 'slippers', 'high heels', 'skating and skiing shoes',
  'hat', 'glasses', 'bracelet', 'necklace', 'ring', 'belt', 'watch', 'tie', 'bow tie', 'gloves', 'mask',
]);

const area = (r) => r.w * r.h;
const centreIn = (o, r) => {
  const cx = o.x + o.w / 2;
  const cy = o.y + o.h / 2;
  return cx >= r.x && cx <= r.x + r.w && cy >= r.y && cy <= r.y + r.h;
};

/**
 * Which moving areas to look at next: never-looked ones first, then the longest since their last look.
 * @param {Array<{ id: number, x: number, y: number, w: number, h: number }>} tracks confirmed moving areas
 * @param {ReadonlyMap<number, number>} lastLook track id → time of its last look
 * @param {number} count
 * @returns {Array<{ id: number, box: object, crop: object }>}
 */
export function pickLooks(tracks, lastLook, count) {
  return tracks
    .filter((t) => !t.missed) // an area gone this frame: its close-up would show where it was
    .sort((a, b) => (lastLook.get(a.id) ?? -Infinity) - (lastLook.get(b.id) ?? -Infinity) || area(b) - area(a))
    .slice(0, count)
    .map((t) => ({ id: t.id, box: { x: t.x, y: t.y, w: t.w, h: t.h }, crop: expandRect(t, LOOK_MARGIN, LOOK_MIN_SHARE) }));
}

/**
 * True when a find is one of the listed room items (same kind, same place): not the moving thing.
 * Never for people: a seated person is listed by the room scan and is still what moves when they do.
 */
const isRoomItem = (d, room) => d.label !== PERSON && room.some((it) => it.label === d.label && overlap(it, d) >= SAME_PLACE);

/** The find that best explains a moving area: a person first, then the surest of a fitting size. */
function bestFor(box, finds) {
  const fitting = finds.filter((d) => {
    if (WORN.has(d.label) || FIXED.has(d.label) || containment(d, box) < INSIDE) return false;
    if (d.label === PERSON) return true;
    const ratio = area(d) / area(box);
    return ratio >= 1 / SIZE_RATIO && ratio <= SIZE_RATIO;
  });
  const people = fitting.filter((d) => d.label === PERSON);
  const pool = people.length ? people : fitting;
  return pool.reduce((best, d) => (!best || d.score > best.score ? d : best), null);
}

/** What a person has with them in this look: smaller finds centred inside them, furniture excepted. */
function carriedBy(person, finds) {
  return finds.filter((d) => CARRIABLE.has(d.label) && d.score >= CARRY_SCORE
    && area(d) < area(person) * CARRY_SHARE && centreIn(d, person)).map((d) => d.label);
}

/** Carried things with how many looks saw them and when last; ones not seen for a while start over. */
function addCarried(carried, labels, now) {
  const fresh = Object.fromEntries(Object.entries(carried).filter(([, c]) => now - c.at <= CARRY_MS));
  for (const label of new Set(labels)) fresh[label] = { looks: (fresh[label]?.looks ?? 0) + 1, at: now };
  return fresh;
}

/** Names for the numbered moving areas, built up look by look. */
export function createMoverNames() {
  let byId = new Map();

  /**
   * One look's answers.
   * @param {Array<{ id: number, box: object }>} looked the moving areas this look covered
   * @param {Array<{ label: string, score: number, x: number, y: number, w: number, h: number }>} detections
   * @param {Array<{ label: string, x: number, y: number, w: number, h: number }>} room listed room items
   * @param {number} now
   */
  function record(looked, detections, room, now) {
    const finds = detections.filter((d) => !isRoomItem(d, room));
    const next = new Map(byId);
    for (const { id, box } of looked) {
      const was = byId.get(id) ?? { evidence: {}, sightings: 0, carried: {} };
      const found = bestFor(box, finds);
      if (!found) { next.set(id, { ...was, evidence: addMiss(was.evidence) }); continue; }
      const carried = found.label === PERSON ? addCarried(was.carried, carriedBy(found, finds), now) : was.carried;
      next.set(id, { evidence: addSighting(was.evidence, found.label, found.score), sightings: was.sightings + 1, carried });
    }
    byId = next;
  }

  /** What moving area `id` is, so far: label and certainty, whether that is sure enough to show, and what it carries. */
  function nameOf(id, now) {
    const state = byId.get(id);
    if (!state || !state.sightings) return { label: '', score: 0, confirmed: false, items: [] };
    const best = strongest(state.evidence);
    const confirmed = state.sightings >= MIN_SIGHTINGS && best.total >= SHOW_AT;
    const items = best.label === PERSON
      ? Object.entries(state.carried).filter(([, c]) => c.looks >= CARRY_LOOKS && now - c.at <= CARRY_MS).map(([label]) => label)
      : [];
    return { label: best.label, score: certainty(best.total), confirmed, items };
  }

  /** Lets go of moving areas the motion steps no longer follow. */
  function keepOnly(ids) {
    const alive = new Set(ids);
    byId = new Map([...byId].filter(([id]) => alive.has(id)));
  }

  return Object.freeze({ record, nameOf, keepOnly, size: () => byId.size, reset: () => { byId = new Map(); } });
}
