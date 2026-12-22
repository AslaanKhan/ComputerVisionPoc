// Saved views and wall tours as one principal may see them (user-management spec §9.3). The lists are the
// org's, but a tile of a camera without live.view comes back as null, and a tour step of a recorder the
// principal can't read is left out. A save from such a filtered page must not wipe what it never saw:
//   views: each hidden tile is put back where it was; a save that puts something else in its place, drops
//          the view, or adds a camera the principal can't see is refused;
//   tours: a tour with hidden steps is kept as stored when it comes back unchanged (as the page saw it);
//          any change to it, dropping it, or a new step at a hidden recorder is refused.
// The legacy principal sees everything, so for it nothing is filtered or merged (today's behaviour).
import { allows, seesEverything } from './list-filter.js';

/** The answer of a refused save: plain words for the page, and what was refused. */
export const HIDDEN_REFUSAL = Object.freeze({
  views: 'These views include cameras you can\'t see, so those cameras can only be changed by someone who can see them.',
  tours: 'This tour includes recorders you can\'t see, so only someone who can see them all can change it.',
});

const seesTile = (context, tile) => !tile || allows(context, 'live.view', tile.nvrId, tile.cameraNo);
const seesStep = (context, step) => step.kind !== 'recorder' || allows(context, 'recorders.read', step.id);

/** The views with each tile the principal can't watch as null. */
export function viewsFor(context, views) {
  if (seesEverything(context)) return views;
  return views.map((v) => (v.tiles.every((t) => seesTile(context, t))
    ? v : Object.freeze({ ...v, tiles: Object.freeze(v.tiles.map((t) => (seesTile(context, t) ? t : null))) })));
}

/** One incoming view with the stored view's hidden tiles put back, or null when it may not be saved. */
function mergeView(context, stored, incoming) {
  const hidden = (stored?.tiles ?? []).map((t, i) => (seesTile(context, t) ? -1 : i)).filter((i) => i >= 0);
  if (hidden.some((i) => i >= incoming.tiles.length || incoming.tiles[i] !== null)) return null;
  const tiles = incoming.tiles.map((t, i) => (hidden.includes(i) ? stored.tiles[i] : t));
  return { ...incoming, tiles };
}

/**
 * The views to save: hidden tiles put back. { error } when the save would change or drop what the principal
 * can't see, or add a camera they can't watch.
 * @returns {{ value: object[] } | { error: string }}
 */
export function mergeViews(context, stored, incoming) {
  if (seesEverything(context)) return { value: incoming };
  const before = new Map(stored.map((v) => [v.id, v]));
  const kept = new Set(incoming.map((v) => v.id));
  const dropsHidden = stored.some((v) => !kept.has(v.id) && v.tiles.some((t) => !seesTile(context, t)));
  const merged = incoming.map((v) => mergeView(context, before.get(v.id), v));
  const addsHidden = incoming.some((v, i) => merged[i] && v.tiles.some((t) => !seesTile(context, t)));
  if (dropsHidden || addsHidden || merged.includes(null)) return { error: HIDDEN_REFUSAL.views };
  return { value: merged };
}

/** The tours with each step the principal can't see left out. */
export function toursFor(context, tours) {
  if (seesEverything(context)) return tours;
  return tours.map((t) => (t.steps.every((s) => seesStep(context, s))
    ? t : Object.freeze({ ...t, steps: Object.freeze(t.steps.filter((s) => seesStep(context, s))) })));
}

const sameAsSeen = (seen, incoming) => ['name', 'secs', 'skipOffline'].every((k) => seen[k] === incoming[k])
  && JSON.stringify(seen.steps.map(({ kind, id }) => ({ kind, id }))) === JSON.stringify(incoming.steps.map(({ kind, id }) => ({ kind, id })));

/**
 * The tours to save: a tour with hidden steps that came back as the page saw it is kept as stored.
 * @returns {{ value: object[] } | { error: string }}
 */
export function mergeTours(context, stored, incoming) {
  if (seesEverything(context)) return { value: incoming };
  const partly = new Map(stored.filter((t) => t.steps.some((s) => !seesStep(context, s))).map((t) => [t.id, t]));
  const kept = new Set(incoming.map((t) => t.id));
  if ([...partly.keys()].some((id) => !kept.has(id))) return { error: HIDDEN_REFUSAL.tours };
  if (incoming.some((t) => t.steps.some((s) => !seesStep(context, s)))) return { error: HIDDEN_REFUSAL.tours };
  const value = [];
  for (const t of incoming) {
    const full = partly.get(t.id);
    if (!full) { value.push(t); continue; }
    if (!sameAsSeen(toursFor(context, [full])[0], t)) return { error: HIDDEN_REFUSAL.tours };
    value.push(full);
  }
  return { value };
}
