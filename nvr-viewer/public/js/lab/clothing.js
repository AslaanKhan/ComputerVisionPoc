// What a person wore, kept with each sighting so outfits can be compared across days later: up to
// five dominant colours each for the upper body, the lower body and (when the feet are in view) the
// shoes, with the share of the part each covers. Colours are grouped in CIE Lab, where a shirt in
// shade and in sunlight differ mostly in lightness: lightness is binned coarsely and colour finely,
// and near bins are merged, so a change of light splits a colour less. Plain arithmetic on RGBA.

const PARTS = { upper: [0.15, 0.5], lower: [0.5, 0.86], shoes: [0.9, 1] }; // of the person's height
const SIDES = [0.25, 0.75]; // of the width: the middle, away from the background
const L_BIN = 25; // lightness 0..100 in 4 bins
const AB_BIN = 12; // a and b (about −128..127) in bins this wide
const MERGE_DE = 14; // bins whose mean colours are this close (ΔE) are one colour
const MAX_COLORS = 5;
const MIN_SHARE = 0.04;
export const MAX_JSON = 1000; // the findings database takes up to 1024 characters

const toLinear = (c) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);

/** sRGB (0..255) to CIE Lab (D65). */
export function rgbToLab(r, g, b) {
  const [R, G, B] = [toLinear(r), toLinear(g), toLinear(b)];
  const x = f((0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047);
  const y = f(0.2126 * R + 0.7152 * G + 0.0722 * B);
  const z = f((0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

const distance = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);

/** Pixels of rows [r0, r1) × the middle columns, grouped into Lab bins with their sums. */
function binsOf(rgba, width, r0, r1) {
  const c0 = Math.floor(SIDES[0] * width);
  const c1 = Math.max(c0 + 1, Math.ceil(SIDES[1] * width));
  const bins = new Map();
  let n = 0;
  for (let y = r0; y < r1; y += 1) {
    for (let x = c0; x < c1; x += 1) {
      const p = (y * width + x) * 4;
      const lab = rgbToLab(rgba[p], rgba[p + 1], rgba[p + 2]);
      const key = `${Math.floor(lab[0] / L_BIN)},${Math.floor(lab[1] / AB_BIN)},${Math.floor(lab[2] / AB_BIN)}`;
      const bin = bins.get(key) ?? { n: 0, lab: [0, 0, 0], rgb: [0, 0, 0] };
      bins.set(key, {
        n: bin.n + 1,
        lab: [bin.lab[0] + lab[0], bin.lab[1] + lab[1], bin.lab[2] + lab[2]],
        rgb: [bin.rgb[0] + rgba[p], bin.rgb[1] + rgba[p + 1], bin.rgb[2] + rgba[p + 2]],
      });
      n += 1;
    }
  }
  return { bins: [...bins.values()], n };
}

/** Bins merged into colours, biggest first: each bin joins the first bigger colour within MERGE_DE. */
function mergeBins(bins) {
  const colors = [];
  for (const b of [...bins].sort((p, q) => q.n - p.n)) {
    const mean = b.lab.map((v) => v / b.n);
    const into = colors.find((c) => distance(c.lab.map((v) => v / c.n), mean) < MERGE_DE);
    if (!into) { colors.push({ ...b }); continue; }
    into.n += b.n;
    into.lab = into.lab.map((v, i) => v + b.lab[i]);
    into.rgb = into.rgb.map((v, i) => v + b.rgb[i]);
  }
  return colors;
}

/**
 * The dominant colours of rows [from, to) (shares of the height) of a person picture.
 * @returns {Array<{ rgb: number[], share: number }>} at most `max`, biggest first
 */
export function dominantColors(rgba, width, height, [from, to], max = MAX_COLORS) {
  const r0 = Math.floor(from * height);
  const r1 = Math.max(r0 + 1, Math.min(height, Math.ceil(to * height)));
  const { bins, n } = binsOf(rgba, width, r0, r1);
  if (!n) return [];
  return mergeBins(bins)
    .map((c) => ({ rgb: c.rgb.map((v) => Math.round(v / c.n)), share: Math.round((c.n / n) * 100) / 100 }))
    .filter((c) => c.share >= MIN_SHARE)
    .slice(0, max);
}

/**
 * A person's outfit from a picture of their whole box.
 * @param {{ withShoes?: boolean }} [options] withShoes: the feet are in view (the box is not cut by the frame)
 * @returns {{ upper: object[], lower: object[], shoes?: object[] }} at most MAX_JSON characters as JSON
 */
export function outfitOf(rgba, width, height, { withShoes = false } = {}) {
  const parts = Object.entries(PARTS).filter(([part]) => withShoes || part !== 'shoes');
  for (let max = MAX_COLORS; max >= 1; max -= 1) {
    const outfit = Object.fromEntries(parts.map(([part, rows]) => [part, dominantColors(rgba, width, height, rows, max)]));
    if (JSON.stringify(outfit).length <= MAX_JSON) return outfit;
  }
  return { upper: [], lower: [] };
}
