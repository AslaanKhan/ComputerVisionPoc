// "Same outfit as" hints for the Findings page: a person's sightings grouped by day, and each day's
// clothes compared with the earlier days. Plain arithmetic, no browser needed.
// How it decides, in words: each sighting has the main colour of the top (upper body) and of the
// bottom (lower body). A day's outfit is the sighting most like the day's other sightings. Two days
// match when both the top and the bottom colours are close in CIE Lab, where a distance of about 10
// is "clearly similar" and 2 is "barely different to the eye". Camera light changes colours, so it
// is a hint, not proof.
import { rgbToLab } from './clothing.js';

export const SAME_OUTFIT_AT = 15; // top and bottom both closer than this (Lab distance): the same outfit
const isRgb = (v) => Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n));

const mainOf = (part) => {
  const first = Array.isArray(part) ? [...part].sort((a, b) => (b?.share ?? 0) - (a?.share ?? 0))[0] : null;
  return isRgb(first?.rgb) ? first.rgb : null;
};

/**
 * The main top and bottom colours of a sighting's `colors` ({ upper: [{ rgb, share }], lower, shoes? }),
 * or null when either is missing.
 * @returns {{ upper: number[], lower: number[], upperLab: number[], lowerLab: number[] } | null}
 */
export function mainColours(colors) {
  const upper = mainOf(colors?.upper);
  const lower = mainOf(colors?.lower);
  if (!upper || !lower) return null;
  return { upper, lower, upperLab: rgbToLab(...upper), lowerLab: rgbToLab(...lower) };
}

const labDistance = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);

/** How different two outfits are: the larger of the top and bottom colour distances. */
export function outfitDistance(a, b) {
  return Math.max(labDistance(a.upperLab, b.upperLab), labDistance(a.lowerLab, b.lowerLab));
}

/** The day's outfit: the one most like the day's others (so one odd sighting does not decide). */
export function dayOutfit(outfits) {
  const known = outfits.filter(Boolean);
  if (!known.length) return null;
  const spread = (o) => known.reduce((t, x) => t + outfitDistance(o, x), 0);
  return known.reduce((best, o) => (spread(o) < spread(best) ? o : best));
}

/**
 * Sightings by day, newest day first, each day with its sightings (newest first), cameras, first and
 * last time, outfit, and the closest earlier day with the same outfit ({ day, distance } or null).
 * @param {ReadonlyArray<{ firstAt: number, lastAt: number, camera: string, cameraName?: string | null, colors?: object | null }>} sightings
 * @param {(ms: number) => string} dayOf a sortable day key (e.g. "2026-12-21") for a time
 */
export function outfitDays(sightings, dayOf) {
  const byDay = new Map();
  for (const s of sightings) byDay.set(dayOf(s.firstAt), [...(byDay.get(dayOf(s.firstAt)) ?? []), s]);
  const days = [...byDay.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, list]) => ({
    day,
    sightings: [...list].sort((a, b) => b.firstAt - a.firstAt),
    cameras: [...new Set(list.map((s) => s.cameraName || s.camera))],
    firstAt: Math.min(...list.map((s) => s.firstAt)),
    lastAt: Math.max(...list.map((s) => s.lastAt)),
    outfit: dayOutfit(list.map((s) => mainColours(s.colors))),
  }));
  return days.map((d, i) => {
    const matches = d.outfit ? days.slice(0, i).filter((e) => e.outfit)
      .map((e) => ({ day: e.day, distance: Math.round(outfitDistance(d.outfit, e.outfit)) }))
      .filter((m) => m.distance < SAME_OUTFIT_AT) : [];
    const sameAs = matches.reduce((best, m) => (!best || m.distance < best.distance ? m : best), null);
    return { ...d, sameAs };
  }).reverse();
}
