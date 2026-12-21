// Making sense of identified objects for the Motion lab, kept free of the browser so it can be tested:
// - which parts of the picture deserve a closer look (the moving areas and the people already seen),
// - putting boxes found in a close-up back into whole-picture coordinates,
// - merging the whole-picture look with the close-ups (the same thing found twice counts once),
// - what each person has with them, and a count of everything in view.
// All boxes are in 0..1 of the whole picture.

import { overlap } from './tracker.js';

/** @typedef {{ x: number, y: number, w: number, h: number }} Rect */
/** @typedef {Rect & { label: string, score: number }} Detection */
/** @typedef {Detection & { items: ReadonlyArray<string> }} Described */

const CROP_MARGIN = 0.2; // a close-up shows 20% more on each side than the area itself
const MIN_CROP_SHARE = 0.18; // a close-up covers at least this much of the picture's width and height
const MAX_CROP_SHARE = 0.6; // anything bigger is seen well enough by the whole-picture look
const SAME_THING = 0.5; // boxes of one kind overlapping this much (IoU) are the same thing
const INSIDE = 0.7; // or when this share of the smaller box lies inside the larger one
const EDGE = 0.02; // a box this close to a close-up's cut edge is probably cut in half
const PERSON = 'person';
// In a close-up, a non-person thing filling much of the picture is usually a part of something bigger
// seen without its surroundings (a person under a blanket becomes a "cat"): such guesses are ignored.
const MAX_CLOSEUP_SHARE = 0.35;
const LOOKALIKE = 0.8; // another kind covering this much of a person, and at least half its size, is the person

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const area = (b) => b.w * b.h;

/** The smallest box holding both. */
export function union(a, b) {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

/** Share of the smaller box that lies inside the other (1: one holds the other). */
export function containment(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  return (w * h) / Math.min(area(a), area(b));
}

/** A box grown by the margin and to the minimum size, kept inside the picture. */
export function expandRect(r, margin = CROP_MARGIN, minShare = MIN_CROP_SHARE) {
  const grow = (start, size) => {
    const want = Math.min(1, Math.max(size * (1 + 2 * margin), minShare));
    const from = clamp01(start + size / 2 - want / 2);
    return [Math.min(from, 1 - want), want];
  };
  const [x, w] = grow(r.x, r.w);
  const [y, h] = grow(r.y, r.h);
  return { x, y, w, h };
}

/**
 * The parts of the picture to look at closely: moving areas and people, grown a little, overlapping
 * ones joined, biggest first. Areas too big to gain from a close-up are left to the whole-picture look.
 * @param {Rect[]} areas
 * @param {number} count how many close-ups at most
 * @returns {Rect[]}
 */
export function pickCrops(areas, count) {
  const fits = (c) => c.w <= MAX_CROP_SHARE || c.h <= MAX_CROP_SHARE;
  let crops = areas.map((a) => expandRect(a)).filter(fits);
  let joined = true;
  while (joined) {
    joined = false;
    for (let i = 0; i < crops.length && !joined; i += 1) {
      for (let j = i + 1; j < crops.length && !joined; j += 1) {
        if (containment(crops[i], crops[j]) > 0.3) {
          crops = [...crops.filter((_, k) => k !== i && k !== j), union(crops[i], crops[j])];
          joined = true;
        }
      }
    }
  }
  return crops
    .filter(fits)
    .sort((a, b) => area(b) - area(a))
    .slice(0, count);
}

/** A box found in a close-up, in whole-picture coordinates. `box` is 0..1 of the close-up. */
export function fromCrop(box, crop) {
  return { ...box, x: crop.x + box.x * crop.w, y: crop.y + box.y * crop.h, w: box.w * crop.w, h: box.h * crop.h };
}

/** True when the close-up's cut (not the picture's own edge) runs through the box. */
export function touchesCut(box, crop) {
  const cutLeft = crop.x > 0 && box.x < EDGE;
  const cutTop = crop.y > 0 && box.y < EDGE;
  const cutRight = crop.x + crop.w < 1 && box.x + box.w > 1 - EDGE;
  const cutBottom = crop.y + crop.h < 1 && box.y + box.h > 1 - EDGE;
  return cutLeft || cutTop || cutRight || cutBottom;
}

/**
 * Close-up findings in whole-picture coordinates, minus things cut in half by the close-up's edge.
 * @param {Detection[]} found 0..1 of the close-up
 * @param {Rect} crop
 * @param {{ keepCutPeople?: boolean }} [options] keep people the edge cuts: when a close-up is all
 *   there is (no whole-picture look), a seated person larger than the close-up must still count
 */
export function mapCropDetections(found, crop, { keepCutPeople = false } = {}) {
  return found
    .filter((d) => (keepCutPeople && d.label === PERSON) || !touchesCut(d, crop))
    .filter((d) => d.label === PERSON || area(d) <= MAX_CLOSEUP_SHARE)
    .map((d) => fromCrop(d, crop));
}

/** Removes other-kind guesses that cover most of a person: the model's second guess at the same body. */
export function dropLookalikes(detections) {
  const people = detections.filter((d) => d.label === PERSON);
  return detections.filter((d) => d.label === PERSON
    || !people.some((p) => containment(d, p) > LOOKALIKE && area(d) > area(p) / 2));
}

/**
 * Kinds that are almost always a mistake on an indoor camera (a blanket fold read as a donut, a room
 * read as a train): animals, food, sports kit, toys, musical instruments, trains, boats and planes.
 * Names from both detectors (D-FINE's 366 kinds and EfficientDet's 80), lower-cased.
 */
export const UNLIKELY_INDOORS = Object.freeze(new Set([
  // animals
  'bird', 'wild bird', 'cat', 'dog', 'horse', 'sheep', 'cow', 'elephant', 'bear', 'zebra', 'giraffe', 'duck',
  'pigeon', 'deer', 'goose', 'penguin', 'swan', 'goldfish', 'other fish', 'pig', 'camel', 'crab', 'parrot',
  'seal', 'butterfly', 'donkey', 'lion', 'dolphin', 'jellyfish', 'monkey', 'rabbit', 'yak', 'chicken',
  'shrimp', 'lobster', 'scallop', 'oyster', 'antelope',
  // food
  'banana', 'apple', 'sandwich', 'orange', 'orange/tangerine', 'broccoli', 'carrot', 'hot dog', 'pizza',
  'donut', 'cake', 'bread', 'tomato', 'green vegetables', 'pumpkin', 'dessert', 'lemon', 'strawberry',
  'pepper', 'pie', 'cookies', 'grape', 'potato', 'sausage', 'egg', 'candy', 'cucumber', 'pear', 'hamburger',
  'onion', 'green beans', 'watermelon', 'ice cream', 'french fries', 'cabbage', 'peach', 'rice', 'pineapple',
  'mango', 'corn', 'lettuce', 'garlic', 'green onion', 'nuts', 'plum', 'kiwi fruit', 'sushi', 'cheese',
  'cherry', 'pasta', 'avocado', 'hamimelon', 'mushroom', 'eggplant', 'coconut', 'chips', 'steak',
  'pomegranate', 'meat ball', 'papaya', 'grapefruit', 'egg tart', 'radish', 'baozi', 'spring rolls',
  'red cabbage', 'asparagus', 'noddles', 'dumpling', 'durian', 'okra', 'french',
  // sports kit and toys
  'frisbee', 'skis', 'snowboard', 'sports ball', 'kite', 'baseball bat', 'baseball glove', 'skateboard',
  'surfboard', 'tennis racket', 'teddy bear', 'stuffed toy', 'hockey stick', 'paddle', 'soccer', 'skiboard',
  'skating and skiing shoes', 'other balls', 'baseball', 'basketball', 'golf club', 'american football',
  'tennis', 'volleyball', 'golf ball', 'hurdle', 'fishing rod', 'billiards', 'cue', 'curling', 'table tennis',
  'table tennis paddle', 'target', 'swing', 'slide', 'game board', 'poker card', 'balloon', 'gun',
  // musical instruments
  'drum', 'guitar', 'cymbal', 'piano', 'violin', 'saxophone', 'cello', 'trumpet', 'flute', 'trombone', 'tuba',
  // vehicles that do not come indoors, and outdoor street things
  'train', 'airplane', 'boat', 'sailboat', 'ship', 'helicopter', 'hot-air balloon', 'formula 1', 'fire truck',
  'crane', 'machinery vehicle', 'carriage', 'rickshaw', 'bus', 'truck', 'heavy truck', 'fire hydrant',
  'stop sign', 'parking meter', 'traffic light', 'traffic sign', 'crosswalk sign', 'speed limit sign', 'tent',
  'lifesaver',
  // bathroom things (no cameras there) and other usual mistakes
  'toilet', 'urinal', 'bathtub', 'showerhead', 'toothbrush', 'hair drier', 'hair dryer', 'tie', 'bow tie',
]));

/** Without the kinds unlikely indoors. */
export const onlyExpected = (detections) => detections.filter((d) => !UNLIKELY_INDOORS.has(d.label));

// Only things this big are trusted to be seen by the whole-picture look; anything smaller counts as
// looked at only when a close-up held it (on a dim camera the whole picture misses chairs, even people).
const WHOLE_LOOK_SHARE = 0.25;

/**
 * Whether a look covered a thing well enough that not finding it counts against it: very big things
 * are covered by every look, others only when a close-up of the look held their centre.
 * @param {Rect} thing
 * @param {Rect[]} crops the close-ups of that look
 */
export function lookedAt(thing, crops) {
  if (area(thing) >= WHOLE_LOOK_SHARE) return true;
  const cx = thing.x + thing.w / 2;
  const cy = thing.y + thing.h / 2;
  return crops.some((c) => cx >= c.x && cx <= c.x + c.w && cy >= c.y && cy <= c.y + c.h);
}

/** The same kind of thing in about the same place. */
const sameThing = (a, b) => a.label === b.label && (overlap(a, b) > SAME_THING || containment(a, b) > INSIDE);

/**
 * One list from several looks: the same kind of thing in about the same place is kept once, as the
 * box the detector was surest about. (Keeping the larger box instead made boxes grow from look to
 * look until they swallowed their neighbours.)
 * @param {Detection[]} detections
 * @returns {Detection[]}
 */
export function mergeDetections(detections) {
  const kept = [];
  for (const d of [...detections].sort((a, b) => b.score - a.score)) {
    if (!kept.some((k) => sameThing(k, d))) kept.push(d);
  }
  return kept;
}

/**
 * Each detection with the things a person has with them: other objects whose centre is inside the
 * person's box and that are smaller than the person. Other kinds get an empty list.
 * @param {Detection[]} detections
 * @returns {Described[]}
 */
export function describeCarried(detections) {
  return detections.map((d) => {
    if (d.label !== PERSON) return Object.freeze({ ...d, items: Object.freeze([]) });
    const items = detections
      .filter((o) => o.label !== PERSON && area(o) < area(d))
      .filter((o) => {
        const cx = o.x + o.w / 2;
        const cy = o.y + o.h / 2;
        return cx >= d.x && cx <= d.x + d.w && cy >= d.y && cy <= d.y + d.h;
      })
      .map((o) => o.label);
    return Object.freeze({ ...d, items: Object.freeze([...new Set(items)]) });
  });
}

/**
 * How many of each kind are in view, most first, with the best score of each.
 * @param {Detection[]} detections
 * @returns {Array<{ label: string, count: number, best: number }>}
 */
export function inventory(detections) {
  const byLabel = new Map();
  for (const d of detections) {
    const seen = byLabel.get(d.label) ?? { label: d.label, count: 0, best: 0 };
    byLabel.set(d.label, { ...seen, count: seen.count + 1, best: Math.max(seen.best, d.score) });
  }
  return [...byLabel.values()].sort((a, b) => (b.count - a.count) || (b.best - a.best));
}
