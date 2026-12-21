// Building up evidence over time, as a brain does: no single look decides what a thing is.
// Each tracked thing keeps a running total of evidence for every kind the detector has called it.
// A sighting with score s adds log-odds(s) − log-odds(BASE): positive when the score beats what a
// random patch of picture gets, so weak but repeated hints (23%, 25%, 28%…) add up, while a single
// strong mistake that never comes back does not. A look that should have seen the thing and did
// not takes some evidence away, so things that leave (or never were) fade out.
//
// Totals are in "log-odds" (natural log): 0 is no opinion, each +1 is about 2.7 times more likely.

const BASE = 0.15; // the score the model gives an ordinary patch of picture: no evidence either way
const MISS = 0.5; // taken away from every kind when the thing was looked at but not found
const MAX_TOTAL = 6; // capped, so even a long-seen thing fades within a couple of seconds once gone
const MIN_TOTAL = -2;
export const SHOW_AT = 2.5; // about 4 sightings at 25%, or 2 at 60%
export const MIN_SIGHTINGS = 2; // and never on one look alone, however sure it was

const logOdds = (p) => Math.log(p / (1 - p));
const clampScore = (s) => Math.min(0.99, Math.max(0.01, s));
const clampTotal = (v) => Math.min(MAX_TOTAL, Math.max(MIN_TOTAL, v));

/** Evidence one sighting adds for its kind. */
export const gain = (score) => logOdds(clampScore(score)) - logOdds(BASE);

/**
 * @param {Readonly<Record<string, number>>} totals evidence per kind
 * @returns {Record<string, number>} new totals with this sighting added
 */
export function addSighting(totals, label, score) {
  return { ...totals, [label]: clampTotal((totals[label] ?? 0) + gain(score)) };
}

/** New totals after a look that covered the thing and did not find it. */
export function addMiss(totals) {
  return Object.fromEntries(Object.entries(totals).map(([label, v]) => [label, clampTotal(v - MISS)]));
}

/** The kind with the most evidence, and its total. */
export function strongest(totals) {
  return Object.entries(totals).reduce(
    (best, [label, total]) => (total > best.total ? { label, total } : best),
    { label: '', total: -Infinity },
  );
}

/** Evidence as a rough likelihood, 0..1, for showing: 50% at no opinion, 92% at the showing level. */
export const certainty = (total) => 1 / (1 + Math.exp(-total));
