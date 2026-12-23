import { placeShort, placeText } from './app-info.js';
import { el } from './dom.js';
import { icon } from './icons.js';
import { onlineState, pad2 } from './format.js';
import { startDrag, endDrag } from './drag.js';
import { recorderStatus } from './health.js';
import { refKey } from './wall.js';
import { abilityIcons } from './abilities.js';

const SKELETON_ROWS = 3;
/** Last drawn signature per list, so an unchanged list is not rebuilt (keeps focus and scroll). */
const drawn = new WeakMap();

/**
 * @typedef {{ loaded: boolean, nvrs: object[], camerasById: Record<string, object[]>,
 *   loadingById: Record<string, boolean>, healthOf: (id: string) => object, collapsed: Set<string>,
 *   filter: string, onWall: Set<string>, focusedKey: string, isAdmin: boolean,
 *   onToggle: (id: string) => void, onPick: (ref: { nvrId: string, cameraNo: number }) => void,
 *   onMenu: (nvr: object, anchor: HTMLElement) => void }} TreeView
 */

const matches = (camera, needle) => !needle || [camera.name, camera.ipAddress ?? '', String(camera.cameraNo), pad2(camera.cameraNo)]
  .some((value) => value.toLowerCase().includes(needle));

/** @param {object[]} cameras @returns {{ total: number, online: number, offline: number }} */
export function countCameras(cameras) {
  return cameras.reduce((acc, c) => ({
    total: acc.total + 1,
    online: acc.online + (c.online === true ? 1 : 0),
    offline: acc.offline + (c.online === false ? 1 : 0),
  }), { total: 0, online: 0, offline: 0 });
}

/** Placeholder rows shown until the first list of recorders arrives. */
function skeletonRows() {
  return Array.from({ length: SKELETON_ROWS }, () => el('li', { className: 'nvr-skeleton', attrs: { 'aria-hidden': 'true' } }, [
    el('span'), el('span'),
  ]));
}

function cameraRow(nvr, camera, view) {
  const ref = { nvrId: nvr.id, cameraNo: camera.cameraNo };
  const key = refKey(ref);
  const state = onlineState(camera.online);
  const classes = ['camera-row', view.onWall.has(key) ? 'on-wall' : '', key === view.focusedKey ? 'focused' : ''];
  const sub = view.isAdmin ? [camera.ipAddress, camera.protocol].filter(Boolean).join('  ') : '';
  return el('li', {
    className: classes.filter(Boolean).join(' '),
    attrs: {
      tabindex: '0', role: 'button', draggable: 'true', 'data-key': `cam:${key}`,
      title: 'Click to show on the selected tile, or drag onto any tile',
      'aria-label': `${camera.name}${state === 'offline' ? ', offline' : ''}${view.onWall.has(key) ? ', on the wall' : ''}`,
    },
    on: {
      click: () => view.onPick(ref),
      keydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); view.onPick(ref); } },
      dragstart: (e) => {
        startDrag({ type: 'camera', nvrId: nvr.id, cameraNo: camera.cameraNo });
        e.dataTransfer.effectAllowed = 'copyMove';
        e.dataTransfer.setData('text/plain', camera.name);
      },
      dragend: () => endDrag(),
    },
  }, [
    el('span', { className: 'camera-no mono', text: pad2(camera.cameraNo) }),
    el('div', { className: 'camera-main' }, [
      el('div', { className: 'camera-name' }, [
        el('span', { className: 'camera-name-text', text: camera.name }),
        view.abilitiesOf ? abilityIcons(view.abilitiesOf({ nvrId: nvr.id, cameraNo: camera.cameraNo }), { size: 11 }) : null,
      ]),
      sub ? el('div', { className: 'camera-sub mono', text: sub }) : null,
    ]),
    state === 'offline'
      ? el('span', { className: 'state offline', text: 'Offline' })
      : el('span', { className: `dot ${state}`, attrs: { title: state === 'online' ? 'Sending video' : 'State not reported' } }),
  ]);
}

/** The cameras under one recorder, or a short line saying why there are none. */
function cameraRows(nvr, view, needle) {
  const cameras = view.camerasById[nvr.id];
  const status = view.healthOf(nvr.id)?.status;
  const line = (text) => [el('li', { className: 'camera-empty', text })];
  if (!cameras) {
    if (status === 'offline' || status === 'auth') return line('Cameras appear here once the recorder answers.');
    return [el('li', { className: 'camera-empty' }, [el('div', { className: 'skeleton-lines' }, [el('span'), el('span')])])];
  }
  if (!cameras.length) {
    return line(view.playOnly?.has(nvr.id) ? 'You can watch recordings here, not live video.' : 'This recorder reported no cameras.');
  }
  const shown = cameras.filter((c) => matches(c, needle));
  return shown.map((c) => cameraRow(nvr, c, view));
}

function recorderRow(nvr, view, expanded) {
  const cameras = view.camerasById[nvr.id];
  const status = recorderStatus(view.healthOf(nvr.id), cameras ? countCameras(cameras) : null);
  const listId = `cams-${nvr.id}`;
  return el('div', { className: 'nvr-row' }, [
    el('button', {
      className: 'nvr-toggle',
      attrs: { type: 'button', 'aria-expanded': String(expanded), 'aria-controls': listId, 'data-key': `nvr:${nvr.id}` },
      on: { click: () => view.onToggle(nvr.id) },
    }, [
      icon(expanded ? 'caret-down' : 'caret-right', { size: 14 }),
      el('span', { className: 'nvr-text' }, [
        el('span', { className: 'nvr-item-name', text: nvr.name }),
        el('span', { className: `state ${status.tone}`, attrs: { title: [status.title, placeText(nvr)].filter(Boolean).join(' · ') }, text: [status.label, placeShort(nvr)].filter(Boolean).join(' · ') }),
      ]),
    ]),
    el('button', {
      className: 'icon-btn nvr-menu-btn',
      attrs: { type: 'button', title: `Options for ${nvr.name}`, 'aria-label': `Options for ${nvr.name}`, 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'data-key': `menu:${nvr.id}` },
      on: { click: (e) => { e.stopPropagation(); view.onMenu(nvr, e.currentTarget); } },
    }, [icon('dots-three', { size: 18 })]),
  ]);
}

/** Everything the list shows, as one string: when it is unchanged the list is left alone. */
function signature(view) {
  return JSON.stringify([
    view.loaded, view.filter, view.focusedKey, view.isAdmin, [...view.collapsed], [...view.onWall],
    view.nvrs.map((n) => [n.id, n.name, placeText(n), view.healthOf(n.id)?.status,
      (view.camerasById[n.id] ?? null)?.map((c) => [c.cameraNo, c.name, c.online, c.ipAddress, c.protocol,
        view.abilitiesOf ? view.abilitiesOf({ nvrId: n.id, cameraNo: c.cameraNo }) : null])]),
  ]);
}

function draw(list, view) {
  if (!view.loaded) { list.replaceChildren(...skeletonRows()); list.setAttribute('aria-busy', 'true'); return; }
  list.removeAttribute('aria-busy');
  if (!view.nvrs.length) {
    list.replaceChildren(el('li', { className: 'camera-empty', text: 'No recorders yet. Add one to see its cameras.' }));
    return;
  }
  const needle = view.filter.trim().toLowerCase();
  const groups = view.nvrs.map((nvr) => {
    const expanded = needle ? true : !view.collapsed.has(nvr.id);
    const rows = expanded ? cameraRows(nvr, view, needle) : [];
    if (needle && !rows.length) return null;
    return el('li', { className: 'nvr-group' }, [
      recorderRow(nvr, view, expanded),
      expanded ? el('ul', { className: 'camera-list', attrs: { id: `cams-${nvr.id}`, 'aria-label': `Cameras on ${nvr.name}` } }, rows) : null,
    ]);
  }).filter(Boolean);
  list.replaceChildren(...(groups.length ? groups : [el('li', { className: 'camera-empty', text: 'No camera matches the filter.' })]));
}

/**
 * The left list: each recorder with its status, and its cameras underneath.
 * A filter shows matching cameras from every recorder and hides recorders with none.
 * Rebuilt only when something it shows changed; keyboard focus survives a rebuild.
 * @param {HTMLElement} list @param {TreeView} view
 */
export function renderRecorderTree(list, view) {
  const sig = signature(view);
  if (drawn.get(list) === sig) return;
  drawn.set(list, sig);
  const focusKey = list.contains(document.activeElement) ? document.activeElement.dataset?.key : null;
  draw(list, view);
  if (focusKey) list.querySelector(`[data-key="${CSS.escape(focusKey)}"]`)?.focus();
}
