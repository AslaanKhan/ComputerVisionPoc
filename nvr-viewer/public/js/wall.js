/**
 * Pure helpers for the video wall: which camera sits on which tile, across recorders.
 * A tile is `{ nvrId, cameraNo }` or null (empty). Nothing here touches the DOM.
 * @typedef {{ nvrId: string, cameraNo: number }} TileRef
 */

/** Grid sizes the wall supports, smallest first. */
export const LAYOUTS = Object.freeze([1, 4, 9, 16]);
/** The built-in view that shows every camera from every recorder. */
export const ALL_VIEW_ID = 'all';

const NVR_ID = /^[a-f0-9]{8}$/;
const MAX_CAMERA_NO = 256;
/** Most cameras one arrangement or saved view can hold (it is shown a grid at a time, on pages). */
export const MAX_WALL_TILES = 256;

/** @param {unknown} n @returns {boolean} */
export const isLayout = (n) => LAYOUTS.includes(n);

/** @param {TileRef|null} a @param {TileRef|null} b @returns {boolean} */
export const sameRef = (a, b) => Boolean(a && b && a.nvrId === b.nvrId && a.cameraNo === b.cameraNo);

/** @param {TileRef|null} ref @returns {string} e.g. "1a2b3c4d:3", or '' for an empty tile */
export const refKey = (ref) => (ref ? `${ref.nvrId}:${ref.cameraNo}` : '');

/** With High quality, grids up to this many tiles play every camera's main stream. */
export const HIGH_QUALITY_MAX_TILES = 4;

/**
 * Which stream a tile plays. Standard: the sub stream everywhere. High: the main stream on a
 * single camera, on grids of up to four tiles, and on the big tile of a "one big + small"
 * layout; small tiles stay on the sub stream, which starts sooner and needs far less upload.
 * @param {'main'|'sub'} quality  the wall's choice
 * @param {{ layout: number, slot: number, mainSlot: number }} where  mainSlot: the big tile, or -1
 * @returns {'main'|'sub'}
 */
export function tileQuality(quality, { layout, slot, mainSlot }) {
  if (quality !== 'main') return 'sub';
  if (mainSlot >= 0) return slot === mainSlot ? 'main' : 'sub';
  return layout <= HIGH_QUALITY_MAX_TILES ? 'main' : 'sub';
}

/**
 * How a tile shows its stream: live video when the media server runs and the server could
 * register this stream, otherwise pictures (e.g. a CP Plus at another site).
 * @param {{ running: boolean }} media @param {{ live?: boolean }|null} stream
 * @returns {'live'|'snapshot'}
 */
export const tileMode = (media, stream) => (media.running && stream && stream.live !== false ? 'live' : 'snapshot');

/**
 * Smallest grid that holds `count` cameras (16 at most; more cameras are paged).
 * @param {number} count @returns {number}
 */
export function autoLayout(count) {
  if (count <= 0) return 4;
  return LAYOUTS.find((size) => size >= count) ?? LAYOUTS[LAYOUTS.length - 1];
}

/** May this person watch the camera live? (They may hold only its recordings; an older server does not say.) */
export const mayWatch = (camera) => camera?.mayWatch !== false;

/** The camera lists by recorder, without the cameras this person may not watch live. */
export const watchable = (camerasById) => Object.fromEntries(
  Object.entries(camerasById).map(([id, list]) => [id, list.filter(mayWatch)]));

/** The recorders whose cameras this person may only play recordings of. @returns {Set<string>} */
export const playOnlyRecorders = (camerasById) => new Set(
  Object.entries(camerasById).filter(([, list]) => list.length && !list.some(mayWatch)).map(([id]) => id));

/**
 * Every camera of every recorder that may be watched: recorders in list order, then by camera number.
 * @param {{ id: string }[]} nvrs @param {Record<string, { cameraNo: number }[]>} camerasById
 * @returns {TileRef[]}
 */
export function allCameraRefs(nvrs, camerasById) {
  return nvrs.flatMap((nvr) => (camerasById[nvr.id] ?? []).filter(mayWatch)
    .sort((a, b) => a.cameraNo - b.cameraNo)
    .map((c) => ({ nvrId: nvr.id, cameraNo: c.cameraNo })));
}

/** @param {number} total @param {number} layout @returns {number} at least 1 */
export const pageCount = (total, layout) => Math.max(1, Math.ceil(total / layout));

/** @param {number} page @param {number} pages @returns {number} page clamped into range */
export const clampPage = (page, pages) => Math.min(Math.max(0, Number(page) || 0), pages - 1);

/**
 * The tiles of one page, padded with empty tiles to the grid size.
 * @param {TileRef[]} refs @param {number} layout @param {number} page @returns {(TileRef|null)[]}
 */
export function pageOf(refs, layout, page) {
  const start = page * layout;
  return Array.from({ length: layout }, (_, i) => refs[start + i] ?? null);
}

/**
 * Resizes a tile list to a grid size: keeps the first tiles, then fills new empty tiles
 * with cameras not yet on the wall (from `pool`, in order).
 * @param {(TileRef|null)[]} tiles @param {number} layout @param {TileRef[]} [pool]
 * @returns {(TileRef|null)[]}
 */
export function fitTiles(tiles, layout, pool = []) {
  const kept = Array.from({ length: layout }, (_, i) => tiles[i] ?? null);
  const shown = new Set(kept.filter(Boolean).map(refKey));
  const unused = pool.filter((ref) => !shown.has(refKey(ref)));
  return kept.map((tile) => tile ?? unused.shift() ?? null);
}

/**
 * The list without the empty tiles after its last camera (they would only add empty pages).
 * @param {(TileRef|null)[]} list @returns {(TileRef|null)[]}
 */
export function trimTiles(list) {
  let end = Math.min(list.length, MAX_WALL_TILES);
  while (end > 0 && !list[end - 1]) end -= 1;
  return list.slice(0, end).map((t) => t ?? null);
}

/** @param {(TileRef|null)[]} list @param {number} length @returns {(TileRef|null)[]} a copy at least that long */
const padTo = (list, length) => Array.from({ length: Math.max(list.length, length) }, (_, i) => list[i] ?? null);

/**
 * Puts a camera at a place in an arrangement. If it already sits elsewhere, the two cameras
 * swap places, so no camera drops off the arrangement.
 * @param {(TileRef|null)[]} list @param {TileRef} ref @param {number} index @returns {(TileRef|null)[]}
 */
export function placeAt(list, ref, index) {
  const next = padTo(list, index + 1);
  const from = next.findIndex((t) => sameRef(t, ref));
  if (from === index) return trimTiles(next);
  if (from >= 0) next[from] = next[index];
  next[index] = { nvrId: ref.nvrId, cameraNo: ref.cameraNo };
  return trimTiles(next);
}

/** Swaps two places of an arrangement. @param {(TileRef|null)[]} list @param {number} a @param {number} b */
export function swapAt(list, a, b) {
  const next = padTo(list, Math.max(a, b) + 1);
  [next[a], next[b]] = [next[b], next[a]];
  return trimTiles(next);
}

/**
 * Puts a camera on one tile and takes it off any other tile.
 * @param {(TileRef|null)[]} tiles @param {TileRef} ref @param {number} slot @returns {(TileRef|null)[]}
 */
export function placeRef(tiles, ref, slot) {
  return tiles.map((tile, i) => {
    if (i === slot) return { nvrId: ref.nvrId, cameraNo: ref.cameraNo };
    return sameRef(tile, ref) ? null : tile;
  });
}

/** Swaps two tiles (a tile dragged onto another). @param {(TileRef|null)[]} tiles @param {number} from @param {number} to */
export function swapTiles(tiles, from, to) {
  const next = [...tiles];
  [next[from], next[to]] = [next[to] ?? null, next[from] ?? null];
  return next;
}

/** @param {unknown} t @returns {TileRef|null} */
function cleanTile(t) {
  if (!t || typeof t !== 'object') return null;
  const cameraNo = Number(t.cameraNo);
  const valid = NVR_ID.test(String(t.nvrId)) && Number.isInteger(cameraNo) && cameraNo >= 1 && cameraNo <= MAX_CAMERA_NO;
  return valid ? { nvrId: String(t.nvrId), cameraNo } : null;
}

/**
 * Checks an arrangement read from storage or the server; anything malformed becomes an empty tile.
 * The list may be longer than the grid (it is shown on pages); it is at least one grid long.
 * @param {unknown} raw @param {number} layout @returns {(TileRef|null)[]}
 */
export function sanitizeTiles(raw, layout) {
  const list = trimTiles((Array.isArray(raw) ? raw.slice(0, MAX_WALL_TILES) : []).map(cleanTile));
  return padTo(list, Math.min(layout, MAX_WALL_TILES));
}

/** @param {(TileRef|null)[]} tiles @returns {boolean} whether the tiles come from more than one recorder */
export function isMixed(tiles) {
  return new Set(tiles.filter(Boolean).map((t) => t.nvrId)).size > 1;
}

/**
 * A view id from a name: lower-case words joined by "-", plus a short random suffix.
 * @param {string} name @param {() => number} [random] @returns {string} 1-40 chars of [a-z0-9-]
 */
export function viewIdFor(name, random = Math.random) {
  const slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'view';
  const suffix = Math.floor(random() * 36 ** 4).toString(36).padStart(4, '0');
  return `${slug}-${suffix}`;
}
