// Wall tours, the pure part: which pages a tour shows, in what order. Nothing here touches the DOM.
import { ALL_VIEW_ID, autoLayout, pageOf } from '../wall.js';
import { sanitizeShape, shapeCount } from '../shapes.js';

/** How long each page can stay on screen, offered in the tour editor (seconds). */
export const TOUR_SECS = Object.freeze([10, 15, 20, 30, 45, 60, 90, 120]);
export const DEFAULT_TOUR_SECS = 15;
export const MAX_TOURS = 20;
export const MAX_TOUR_STEPS = 30;
const MIN_SECS = 5;
const MAX_SECS = 600;
const ID_RE = /^[a-z0-9-]{1,40}$/;
const NVR_ID_RE = /^[a-f0-9]{8}$/;

/**
 * @typedef {{ nvrId: string, cameraNo: number }} TileRef
 * @typedef {{ kind: 'view'|'recorder', id: string }} TourStep
 * @typedef {{ id: string, name: string, secs: number, skipOffline: boolean, steps: TourStep[] }} Tour
 * @typedef {{ stepIndex: number, label: string, shape: import('../shapes.js').LayoutChoice,
 *   tiles: (TileRef|null)[], page: number, pages: number }} TourPage
 *   One screen of a tour: the cameras of one page of one step, in that step's layout.
 * @typedef {{ views: { id: string, name: string, shape: import('../shapes.js').LayoutChoice, tiles: (TileRef|null)[] }[],
 *   nvrs: { id: string, name: string }[], allRefs: TileRef[], isPlayable: (ref: TileRef) => boolean }} TourContext
 */

const cleanStep = (s) => {
  if (s?.kind === 'view' && ID_RE.test(String(s.id))) return { kind: 'view', id: String(s.id) };
  if (s?.kind === 'recorder' && NVR_ID_RE.test(String(s.id))) return { kind: 'recorder', id: String(s.id) };
  return null;
};

/** Keeps only well-formed tours from the server. @param {unknown} raw @returns {Tour[]} */
export function cleanTours(raw) {
  const list = Array.isArray(raw) ? raw : [];
  return list.flatMap((t) => {
    if (!t || !ID_RE.test(String(t.id)) || typeof t.name !== 'string' || !t.name.trim()) return [];
    const secs = Math.min(MAX_SECS, Math.max(MIN_SECS, Math.round(Number(t.secs) || DEFAULT_TOUR_SECS)));
    const steps = (Array.isArray(t.steps) ? t.steps : []).map(cleanStep).filter(Boolean).slice(0, MAX_TOUR_STEPS);
    if (!steps.length) return [];
    return [Object.freeze({ id: t.id, name: t.name.slice(0, 40), secs, skipOffline: t.skipOffline !== false, steps: Object.freeze(steps) })];
  });
}

/**
 * What a step shows, in words; null when it points at a view or recorder that is gone.
 * @param {TourStep} step @param {Pick<TourContext, 'views'|'nvrs'>} ctx @returns {string|null}
 */
export function stepLabel(step, { views, nvrs }) {
  if (step.kind === 'view' && step.id === ALL_VIEW_ID) return 'All cameras';
  if (step.kind === 'view') return views.find((v) => v.id === step.id)?.name ?? null;
  const nvr = nvrs.find((n) => n.id === step.id);
  return nvr ? `All cameras of ${nvr.name}` : null;
}

/** The cameras a step shows and the layout they are shown in; null for a step that is gone. */
function stepCameras(step, ctx) {
  if (step.kind === 'recorder') {
    const list = ctx.allRefs.filter((r) => r.nvrId === step.id);
    return ctx.nvrs.some((n) => n.id === step.id) ? { list, shape: null } : null;
  }
  if (step.id === ALL_VIEW_ID) return { list: ctx.allRefs, shape: null };
  const view = ctx.views.find((v) => v.id === step.id);
  return view ? { list: view.tiles.filter(Boolean), shape: sanitizeShape(view.shape) } : null;
}

/**
 * Every screen of a tour, in order. Steps that are gone or have no camera to show are skipped;
 * with skipOffline, cameras that send no picture are left out (the others move up).
 * @param {Tour} tour @param {TourContext} ctx @returns {TourPage[]}
 */
export function tourPages(tour, ctx) {
  return tour.steps.flatMap((step, stepIndex) => {
    const found = stepCameras(step, ctx);
    if (!found) return [];
    const list = tour.skipOffline ? found.list.filter(ctx.isPlayable) : found.list;
    if (!list.length) return [];
    const shape = found.shape ?? String(autoLayout(list.length));
    const layout = shapeCount(shape);
    const pages = Math.ceil(list.length / layout);
    const label = stepLabel(step, ctx) ?? '';
    return Array.from({ length: pages }, (_, page) => ({ stepIndex, label, shape, tiles: pageOf(list, layout, page), page, pages }));
  });
}

/**
 * A tour id from a name: lower-case words joined by "-", plus a short random suffix.
 * @param {string} name @param {() => number} [random] @returns {string}
 */
export function tourIdFor(name, random = Math.random) {
  const slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'tour';
  return `${slug}-${Math.floor(random() * 36 ** 4).toString(36).padStart(4, '0')}`;
}

/**
 * The link that opens this app straight into a tour, full screen (for a kiosk or a wall screen).
 * @param {{ origin: string, pathname: string }} location @param {string} tourId @returns {string}
 */
export const kioskLink = ({ origin, pathname }, tourId) => `${origin}${pathname}?tour=${encodeURIComponent(tourId)}#/live`;

/** The tour a kiosk link asks for, or ''. @param {string} search  location.search @returns {string} */
export function tourFromSearch(search) {
  const id = new URLSearchParams(search).get('tour') ?? '';
  return ID_RE.test(id) ? id : '';
}
