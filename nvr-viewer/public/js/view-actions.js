/**
 * The View menu's actions (moved out of app.js): save the wall as a view, save changes, delete,
 * and "Show QR" to open the saved view on a phone.
 */
import { confirmDialog, promptDialog, toggleMenu } from './ui-kit.js';
import { viewMenuItems, viewSaveError } from './views.js';
import { ALL_VIEW_ID } from './wall.js';
import { withView } from './wall-state.js';
import { caps } from './caps.js';

/** Why the saved views can't be changed here (the plan, or the role), or null when they can. Sign-in off: null. */
export function viewsLocked(c = caps) {
  if (!c.feature('live.views')) return 'Saved views are not in your plan';
  return c.can('views.manage') ? null : 'Your role can\'t change the saved views';
}

/**
 * @param {{ viewStore: ReturnType<typeof import('./views.js').createViewStore>, getState: () => object,
 *   setWall: (wall: object) => void, arranged: () => object, showMessage: (kind: string, text: string) => void,
 *   onShare: (view: { id: string, name: string }) => void, extraItems?: () => object[] }} deps
 *   arranged: the wall behind an enlarged camera (what a view saves); extraItems: more menu items
 *   (tours, pop-out windows) shown after the views
 * @returns {{ menu: (anchor: HTMLElement) => void }}
 */
export function createViewActions({ viewStore, getState, setWall, arranged, showMessage, onShare, extraItems = () => [] }) {
  async function saveViewAs() {
    const name = await promptDialog({
      title: 'Save as view', label: 'View name', confirmLabel: 'Save view', maxLength: 40,
      hint: 'Keeps every camera of this wall, on all its pages, in this order and layout.',
    });
    if (!name) return;
    try {
      const now = arranged();
      const view = await viewStore.saveAs(name, { shape: now.shape, tiles: now.list });
      setWall({ ...getState().wall, enlarged: null, viewId: view.id, dirty: false, shape: view.shape, layout: view.layout, tiles: view.tiles });
    } catch (err) {
      showMessage('error', `Could not save the view: ${viewSaveError(err)}`);
    }
  }

  async function saveViewChanges(view) {
    try {
      const now = arranged();
      await viewStore.update(view.id, { shape: now.shape, tiles: now.list });
      setWall({ ...getState().wall, dirty: false });
    } catch (err) {
      showMessage('error', `Could not save the view: ${viewSaveError(err)}`);
    }
  }

  async function deleteView(view) {
    const ok = await confirmDialog({
      title: `Delete the view “${view.name}”?`, text: 'Only this saved arrangement is deleted. Cameras and recorders are not changed.',
      confirmLabel: 'Delete view', danger: true,
    });
    if (!ok) return;
    try {
      await viewStore.remove(view.id);
      setWall(withView(getState().wall, ALL_VIEW_ID, []));
    } catch (err) {
      showMessage('error', `Could not delete the view: ${err.message}`);
    }
  }

  return Object.freeze({
    menu(anchor) {
      const { wall, views } = getState();
      const items = viewMenuItems({
        viewId: wall.viewId, dirty: wall.dirty, views,
        onPick: (id) => setWall(withView(getState().wall, id, getState().views.views)),
        onSaveAs: saveViewAs, onSaveChanges: saveViewChanges, onDelete: deleteView, onShare, canManage: viewsLocked(),
      });
      const extra = extraItems();
      toggleMenu(anchor, extra.length ? [...items, 'separator', ...extra] : items, { label: 'Views' });
    },
  });
}
