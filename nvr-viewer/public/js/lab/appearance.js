// What a person looks like, cheaply: a small colour histogram of the upper body (shirt) and of the
// lower body (trousers, skirt). Enough to tell two people apart for a few seconds when their boxes
// cross or merge. (What is saved about clothes is richer: clothing.js.)
// Plain arithmetic on RGBA pixels, so it runs in the detection worker and in tests alike.

const GREYS = ['black', 'dark grey', 'grey', 'white'];
const HUES = [ // upper bound of each hue band, in degrees
  [15, 'red'], [45, 'orange'], [70, 'yellow'], [160, 'green'], [200, 'cyan'], [255, 'blue'], [290, 'purple'], [345, 'pink'], [360, 'red'],
];
const HUE_NAMES = ['red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'pink'];
export const BINS = GREYS.length + 2 * HUE_NAMES.length; // greys, then each hue dark and light
const DARK = 0.22; // below this brightness everything is black
const GREY_SATURATION = 0.2; // below this saturation a colour counts as grey
const DARK_HUE = 0.5; // a hue below this brightness is "dark blue", above it "blue"
// Which part of the person box is the upper and the lower body; the sides are left out (background).
const UPPER = [0.15, 0.5];
const LOWER = [0.5, 0.9];
const SIDES = [0.2, 0.8];

/** The histogram bin of one pixel. */
export function colorBin(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const v = max / 255;
  const s = max ? (max - min) / max : 0;
  if (v < DARK) return 0;
  if (s < GREY_SATURATION) return v < 0.5 ? 1 : v < 0.78 ? 2 : 3;
  const d = max - min;
  let h;
  if (max === r) h = ((g - b) / d + 6) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  const deg = h * 60;
  const name = HUES.find(([upTo]) => deg < upTo)?.[1] ?? 'red';
  return GREYS.length + HUE_NAMES.indexOf(name) * 2 + (v < DARK_HUE ? 0 : 1);
}

export const binName = (i) => (i < GREYS.length
  ? GREYS[i]
  : `${(i - GREYS.length) % 2 === 0 ? 'dark ' : ''}${HUE_NAMES[Math.floor((i - GREYS.length) / 2)]}`);

function histogram(rgba, width, rows, cols) {
  const bins = new Array(BINS).fill(0);
  let n = 0;
  for (let y = rows[0]; y < rows[1]; y += 1) {
    for (let x = cols[0]; x < cols[1]; x += 1) {
      const p = (y * width + x) * 4;
      bins[colorBin(rgba[p], rgba[p + 1], rgba[p + 2])] += 1;
      n += 1;
    }
  }
  return n ? bins.map((c) => c / n) : bins;
}

/**
 * Upper- and lower-body colour histograms (each sums to 1) of a person picture.
 * @param {Uint8ClampedArray} rgba the person's box, width × height pixels
 * @returns {{ upper: number[], lower: number[] }}
 */
export function bodyColors(rgba, width, height) {
  const at = (share, size) => Math.round(share * size);
  const cols = [at(SIDES[0], width), Math.max(at(SIDES[0], width) + 1, at(SIDES[1], width))];
  const part = ([a, b]) => [at(a, height), Math.max(at(a, height) + 1, at(b, height))];
  return { upper: histogram(rgba, width, part(UPPER), cols), lower: histogram(rgba, width, part(LOWER), cols) };
}

/** Bhattacharyya coefficient of two histograms: 1 for the same colours, 0 for none in common. */
export function overlapOf(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += Math.sqrt(a[i] * b[i]);
  return sum;
}

/** How alike two people's colours are (0..1), or null when either is unknown. */
export function colorSimilarity(a, b) {
  if (!a || !b) return null;
  return (overlapOf(a.upper, b.upper) + overlapOf(a.lower, b.lower)) / 2;
}

/** A running average: `next` counts for `weight`. */
export function blendColors(old, next, weight = 0.3) {
  if (!old) return next;
  if (!next) return old;
  const mix = (p, q) => p.map((v, i) => v + (q[i] - v) * weight);
  return { upper: mix(old.upper, next.upper), lower: mix(old.lower, next.lower) };
}

/** The top colours of a histogram, as [{ c: 'dark blue', p: 0.42 }]. */
export function topColors(hist, count = 3, minShare = 0.08) {
  return hist.map((p, i) => ({ c: binName(i), p: Math.round(p * 100) / 100 }))
    .filter((x) => x.p >= minShare)
    .sort((x, y) => y.p - x.p)
    .slice(0, count);
}

/** "blue top, black bottom" (the strongest colour of each). */
export function colorWords(colors) {
  if (!colors) return '';
  const top = topColors(colors.upper, 1)[0]?.c;
  const bottom = topColors(colors.lower, 1)[0]?.c;
  return [top && `${top} top`, bottom && `${bottom} bottom`].filter(Boolean).join(', ');
}
