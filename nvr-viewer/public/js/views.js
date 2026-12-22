import { createListSaver } from './list-save.js';
import { ALL_VIEW_ID, isLayout, sanitizeTiles, viewIdFor } from './wall.js';
import { isCustom, legacyChoice, sanitizeShape, shapeCount } from './shapes.js';
import { refusalText } from './form-issues.js';

/** What each part of a saved view is called, by the last word of a refused field's path. */
const VIEW_PARTS = Object.freeze({ name: 'View name', layout: 'Layout', shape: 'Layout', tiles: 'Cameras', cameraNo: 'Cameras', nvrId: 'Cameras' });

/**
 * Why a view couldn't be saved: the server's message and what it refused (§12.9 details.issues).
 * @param {unknown} err @returns {string}
 */
export function viewSaveError(err) {
  return refusalText(err, (path) => VIEW_PARTS[path.filter((p) => !/^\d+$/.test(p)).at(-1)] ?? null);
}

/** The server keeps at most this many saved views. */
export const MAX_VIEWS = 30;

/**
 * @typedef {import('./shapes.js').LayoutChoice} LayoutChoice
 * @typedef {{ id: string, name: string, shape: LayoutChoice, layout: number, tiles: ({ nvrId: string, cameraNo: number }|null)[] }} View
 *   shape: where each tile sits; layout: how many tiles a page has.
 * @typedef {{ status: 'loading'|'ready'|'error', views: View[], error: string }} ViewsState
 */

/** A view's layout; views saved by older versions have a grid size and a "one big camera" flag. */
const viewShape = (v) => sanitizeShape(v.shape) ?? (isLayout(Number(v.layout)) ? legacyChoice(Number(v.layout), v.focus === true) : null);

/** A view with its tiles fitted to its layout. */
const makeView = (id, name, shape, tiles) => {
  const layout = shapeCount(shape);
  return { id, name, shape, layout, tiles: sanitizeTiles(tiles, layout) };
};

/** Keeps only well-formed views from the server. @param {unknown} raw @returns {View[]} */
function cleanViews(raw) {
  const list = Array.isArray(raw) ? raw : [];
  return list
    .filter((v) => v && typeof v.id === 'string' && typeof v.name === 'string' && viewShape(v))
    .map((v) => makeView(v.id, v.name, viewShape(v), v.tiles));
}

/** The view as the server stores it; preset layouts are sent by name, drawn ones in full. */
const toServer = ({ id, name, shape, layout, tiles }) => ({
  id, name, layout, shape: isCustom(shape) ? { cols: shape.cols, rows: shape.rows, cells: shape.cells } : shape, tiles,
});

/**
 * Saved views, read from and written to the server. Every change replaces the whole list
 * (as the views API expects) and reports the new state through `onChange`.
 * @param {{ onChange: (views: ViewsState) => void }} options
 */
export function createViewStore({ onChange }) {
  let views = [];
  const server = createListSaver({ path: 'api/views', key: 'views' });

  const publish = (status, error = '') => onChange(Object.freeze({ status, views, error }));

  async function write(next) {
    try {
      views = cleanViews((await server.save(next.map(toServer))).items ?? next);
    } catch (err) {
      // Someone else saved first: show their views; the caller says this change wasn't saved.
      if (err?.latest?.items) views = cleanViews(err.latest.items);
      publish('ready');
      throw err;
    }
    publish('ready');
  }

  return Object.freeze({
    /** Reads the saved views. A failure leaves the list empty and says why. */
    async load() {
      publish('loading');
      try {
        views = cleanViews((await server.read()).items);
        publish('ready');
      } catch (err) {
        publish('error', err.message);
      }
    },
    /**
     * Saves the wall as a new view. @param {string} name @param {{ shape: LayoutChoice, tiles: object[] }} wall
     * @returns {Promise<View>}
     */
    async saveAs(name, { shape, tiles }) {
      if (views.length >= MAX_VIEWS) throw new Error(`You can keep up to ${MAX_VIEWS} views. Delete one first.`);
      const view = makeView(viewIdFor(name), name.slice(0, 40), shape, tiles);
      await write([...views, view]);
      return view;
    },
    /** Replaces a view's arrangement, keeping its name. @param {string} id @param {{ shape: LayoutChoice, tiles: object[] }} wall */
    async update(id, { shape, tiles }) {
      await write(views.map((v) => (v.id === id ? makeView(v.id, v.name, shape, tiles) : v)));
    },
    /** @param {string} id */
    async remove(id) {
      await write(views.filter((v) => v.id !== id));
    },
  });
}

/**
 * Items for the View menu: the built-in view, each saved view, then save/delete actions.
 * @param {{ viewId: string|null, dirty: boolean, views: ViewsState, onPick: (id: string) => void,
 *   onSaveAs: () => void, onSaveChanges: (view: View) => void, onDelete: (view: View) => void,
 *   onShare?: (view: View) => void, canManage?: string|null }} opts  onShare: "Show QR" (open the saved view on a
 *   phone); canManage: null when the person may change the saved views, else the reason they can't
 * @returns {object[]} menu items for openMenu
 */
export function viewMenuItems({ viewId, dirty, views, onPick, onSaveAs, onSaveChanges, onDelete, onShare, canManage = null }) {
  const current = views.views.find((v) => v.id === viewId) ?? null;
  const saved = views.views.map((v) => ({
    label: v.name, icon: 'bookmark-simple', checked: v.id === viewId, onSelect: () => onPick(v.id),
  }));
  let note = null;
  if (views.status === 'loading') note = { label: 'Loading saved views…', disabled: true };
  if (views.status === 'error') note = { label: 'Saved views are not available', reason: views.error, disabled: true };
  return [
    { label: 'All cameras', icon: 'squares-four', checked: viewId === ALL_VIEW_ID, onSelect: () => onPick(ALL_VIEW_ID) },
    ...saved,
    ...(note ? [note] : []),
    'separator',
    canManage ? { label: 'Save as view…', icon: 'floppy-disk', reason: canManage, disabled: true }
      : { label: 'Save as view…', icon: 'floppy-disk', onSelect: onSaveAs, disabled: views.status !== 'ready' },
    current && dirty && !canManage ? { label: `Save changes to “${current.name}”`, icon: 'floppy-disk', onSelect: () => onSaveChanges(current) } : null,
    current && onShare ? { label: 'Show QR to open on a phone', icon: 'qr-code', onSelect: () => onShare(current) } : null,
    current && !canManage ? { label: `Delete “${current.name}”…`, icon: 'trash', danger: true, onSelect: () => onDelete(current) } : null,
  ].filter(Boolean);
}

/**
 * The name shown on the View button.
 * @param {string|null} viewId @param {boolean} dirty @param {ViewsState} views @returns {string}
 */
export function viewLabel(viewId, dirty, views) {
  if (viewId === ALL_VIEW_ID) return 'All cameras';
  const view = views.views.find((v) => v.id === viewId);
  if (!view) return 'My arrangement';
  return dirty ? `${view.name} (changed)` : view.name;
}
