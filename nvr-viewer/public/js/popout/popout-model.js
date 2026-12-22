// Pop-out windows, the pure part: what a window shows (its link), its id, where it sits on the
// screens, and the remembered set of windows. Nothing here touches the DOM.
import { sanitizeShape } from '../shapes.js';
import { MAX_WALL_TILES } from '../wall.js';

/** The BroadcastChannel the main window and its pop-outs talk on. */
export const POPOUT_CHANNEL = 'nvr-popouts';
/** Most windows remembered (and reopened) at once. */
export const MAX_POPOUTS = 8;
const NVR_ID = /^[a-f0-9]{8}$/;
const VIEW_ID = /^[a-z0-9-]{1,40}$/;
const MAX_CAMERA_NO = 256;
const MAX_TITLE = 60;
const MIN_SIZE = 200;
const MAX_COORD = 100_000;

/**
 * @typedef {{ nvrId: string, cameraNo: number }} TileRef
 * @typedef {{ kind: 'camera', nvrId: string, cameraNo: number }
 *   | { kind: 'view', viewId: string }
 *   | { kind: 'cameras', refs: (TileRef|null)[], shape: import('../shapes.js').LayoutChoice }} PopoutTarget
 *   camera: one camera; view: a saved view (or "all"), read from the server; cameras: an unsaved arrangement.
 * @typedef {{ x: number, y: number, w: number, h: number }} Rect  where the window sits, in screen pixels
 * @typedef {{ id: string, target: PopoutTarget, title: string, rect: Rect|null }} PopoutEntry
 */

const refText = (r) => (r ? `${r.nvrId}:${r.cameraNo}` : '-');

function parseRef(text) {
  if (text === '-') return null;
  const [nvrId, no] = String(text).split(':');
  const cameraNo = Number(no);
  return NVR_ID.test(nvrId) && Number.isInteger(cameraNo) && cameraNo >= 1 && cameraNo <= MAX_CAMERA_NO ? { nvrId, cameraNo } : undefined;
}

/** A short stable hash, for the id of an unsaved arrangement. */
function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

/** The window's id (also its window name, so opening it twice brings the first one forward). @param {PopoutTarget} t */
export function popoutId(t) {
  if (t.kind === 'camera') return `cam-${t.nvrId}-${t.cameraNo}`;
  if (t.kind === 'view') return `view-${t.viewId}`;
  return `set-${hash(JSON.stringify([t.shape, t.refs.map(refText)]))}`;
}

/** The link of the pop-out page for a target, relative to the app's page. @param {PopoutTarget} t @param {string} title */
export function popoutUrl(t, title) {
  const q = new URLSearchParams();
  if (t.kind === 'camera') q.set('cam', refText(t));
  else if (t.kind === 'view') q.set('view', t.viewId);
  else {
    q.set('cams', t.refs.map(refText).join(','));
    q.set('shape', typeof t.shape === 'string' ? t.shape : JSON.stringify(t.shape));
  }
  if (title) q.set('title', title.slice(0, MAX_TITLE));
  return `popout.html?${q}`;
}

/**
 * What a pop-out page was asked to show (its query string); null when the link is broken.
 * @param {string} search @returns {{ target: PopoutTarget, title: string }|null}
 */
export function parsePopout(search) {
  const q = new URLSearchParams(search);
  const title = (q.get('title') ?? '').replace(/[\x00-\x1f\x7f<>]/g, '').slice(0, MAX_TITLE);
  if (q.has('cam')) {
    const ref = parseRef(q.get('cam'));
    return ref ? { target: { kind: 'camera', ...ref }, title } : null;
  }
  if (q.has('view')) return VIEW_ID.test(q.get('view')) ? { target: { kind: 'view', viewId: q.get('view') }, title } : null;
  if (!q.has('cams')) return null;
  const refs = q.get('cams').split(',').slice(0, MAX_WALL_TILES).map(parseRef);
  let shapeRaw = q.get('shape') ?? '4';
  try { if (shapeRaw.startsWith('{')) shapeRaw = JSON.parse(shapeRaw); } catch { return null; }
  const shape = sanitizeShape(shapeRaw);
  if (!shape || refs.some((r) => r === undefined) || !refs.some(Boolean)) return null;
  return { target: { kind: 'cameras', refs, shape }, title };
}

/** A rectangle read from a message or storage; null when it is not one. @param {unknown} r @returns {Rect|null} */
export function cleanRect(r) {
  const n = (v) => (Number.isFinite(v) ? Math.round(v) : NaN);
  const rect = { x: n(r?.x), y: n(r?.y), w: n(r?.w), h: n(r?.h) };
  const ok = [rect.x, rect.y].every((v) => Math.abs(v) <= MAX_COORD) && rect.w >= MIN_SIZE && rect.h >= MIN_SIZE
    && rect.w <= MAX_COORD && rect.h <= MAX_COORD;
  return ok ? rect : null;
}

/** window.open's features for a window at `rect` (or a default size). @param {Rect|null} rect @returns {string} */
export function windowFeatures(rect) {
  const r = rect ?? { w: 960, h: 600 };
  const place = rect ? `,left=${r.x},top=${r.y}` : '';
  return `popup,width=${r.w},height=${r.h}${place}`;
}

/** A target read back from storage or a message; null when it is not one. @param {unknown} t */
export function cleanTarget(t) {
  if (t?.kind === 'camera') { const ref = parseRef(`${t.nvrId}:${t.cameraNo}`); return ref ? { kind: 'camera', ...ref } : null; }
  if (t?.kind === 'view') return VIEW_ID.test(String(t.viewId)) ? { kind: 'view', viewId: String(t.viewId) } : null;
  if (t?.kind !== 'cameras' || !Array.isArray(t.refs)) return null;
  const refs = t.refs.map((r) => (r && typeof r === 'object' ? r : null));
  return parsePopout(popoutUrl({ kind: 'cameras', refs, shape: t.shape ?? '4' }, '').split('?')[1])?.target ?? null;
}

/** The remembered windows read from storage, cleaned. @param {unknown} raw @returns {PopoutEntry[]} */
export function cleanLayout(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const seen = new Set();
  return list.flatMap((e) => {
    const target = cleanTarget(e?.target);
    if (!target) return [];
    const id = popoutId(target);
    if (seen.has(id)) return [];
    seen.add(id);
    return [{ id, target, title: String(e.title ?? '').slice(0, MAX_TITLE), rect: cleanRect(e.rect) }];
  }).slice(0, MAX_POPOUTS);
}

/** @param {PopoutTarget} t @param {TileRef|null} ref @returns {boolean} whether this window shows that one camera */
export const showsCamera = (t, ref) => Boolean(ref) && t.kind === 'camera' && t.nvrId === ref.nvrId && t.cameraNo === ref.cameraNo;
