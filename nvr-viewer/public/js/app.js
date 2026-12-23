import { api } from './api.js';
import { hydrateIcons } from './icons.js';
import { createGrid } from './grid.js';
import { createNvrDialog } from './dialog.js';
import { initThemeToggle } from './theme.js';
import { countCameras, renderRecorderTree } from './sidebar.js';
import { renderCamera, renderRecorder } from './inspector.js';
import { timeOfDay } from './format.js';
import { endDrag } from './drag.js';
import { createDiagnostics } from './diagnostics.js';
import { createSettingsDialog } from './settings.js';
import { openRecorderHealth } from './recorder-health.js';
import { startAlertCenter } from './alerts/alert-center.js';
import { openLiveAlerts } from './alerts/live-alerts-dialog.js';
import { openTalk } from './talk/talk-dialog.js';
import { createCamerasDialog } from './cameras.js';
import { isAdmin, onAdminChange } from './admin.js';
import { createFleet } from './fleet.js';
import { createDrawer } from './drawer.js';
import { renderNotice, renderToolbar, renderTopbar } from './chrome.js';
import { confirmDialog, toggleMenu } from './ui-kit.js';
import { createViewStore, viewLabel } from './views.js';
import { createViewActions } from './view-actions.js';
import { openPhoneLink } from './qr-share.js';
import { createWallLinks } from './link-opener.js';
import { ALL_VIEW_ID, allCameraRefs, isMixed, mayWatch, playOnlyRecorders, refKey, sameRef, tileQuality, watchable } from './wall.js';
import {
  shownWall, wallPrefsOf, withExpand, withLayout, withOnly, withPage, withPlaced, withShape, withSwap, withView,
} from './wall-state.js';
import {
  loadPaused, loadRailPrefs, loadRecentLayouts, loadWallPrefs, rememberLayout, savePaused, saveRailPrefs, saveWallPrefs,
} from './prefs.js';
import { layoutFigure, layoutMenuItems } from './layout-menu.js';
import { openLayoutEditor } from './layout-editor.js';
import { choiceLabel, mainSlot } from './shapes.js';
import { cameraAbilities } from './abilities.js';
import { pauseSummary, togglePaused, withAllPaused } from './paused.js';
import { wireFullScreen } from './wall-mode.js';
import { installShortcuts } from './shortcuts.js';
import { createSections } from './app-sections.js';
import { cameraWriteReason } from './write-gate.js';
import { caps } from './caps.js';
import { createTours } from './tours/tours.js';
import { createPopouts } from './popout/popouts.js';

const $ = (id) => document.getElementById(id);
/** Recorder states in which it cannot give video, so its tiles show "not responding". */
const DOWN_STATES = new Set(['offline', 'auth']);
/** Brands whose settings, cameras and names can be changed from here (saved or detected brand). */
const CONFIGURABLE_VENDORS = new Set(['cpplus', 'hikvision']);
const canConfigure = (nvr) => CONFIGURABLE_VENDORS.has(nvr?.vendor)
  || CONFIGURABLE_VENDORS.has(state.overview[nvr?.id]?.data?.vendor);
const CONFIGURE_REASON = 'Only for CP Plus and Hikvision recorders';
/** Why camera renames and camera edits are off for this recorder ('' when they are on). */
const cameraEditReason = (nvr) => cameraWriteReason(CONFIGURABLE_VENDORS.has(nvr?.vendor) ? nvr.vendor : state.overview[nvr?.id]?.data?.vendor,
  { canWrite: caps.can('settings.write', { nvrId: nvr?.id }) });

const rail = loadRailPrefs();
let state = Object.freeze({
  nvrs: [], nvrsLoaded: false, cameras: {}, camerasAt: {}, health: {}, lastSeen: {}, overview: {}, tokens: {},
  media: { running: false, url: '', reason: '' },
  wall: { ...loadWallPrefs(), selectedSlot: 0, enlarged: null },
  armed: false, // the user picked a tile, so the next camera click goes there
  views: { status: 'loading', views: [], error: '' },
  filter: '', railOpen: rail.open, collapsed: rail.collapsed, wallMode: false,
  drawer: null, message: null, admin: isAdmin(),
  paused: loadPaused(), // cameras the user paused in this browser: they send no video
  recentLayouts: loadRecentLayouts(), // layouts drawn in this browser, for the Layout menu
  soundKey: '', // the one camera whose sound is on ('' = all quiet)
  ptz: {}, // recorder id -> { cameraNo: { move, zoom } | null }: what each camera can do with its own motor
});

function setState(patch) {
  const before = state;
  state = Object.freeze({ ...state, ...patch });
  if (patch.wall && patch.wall !== before.wall) {
    tours.check(); // a wall changed by hand ends a running tour, and is then remembered
    // A running tour's screens are not remembered: a reload comes back to the wall as it was before the tour.
    if (!tours.isRunning()) saveWallPrefs(wallPrefsOf(state.wall));
  }
  if (patch.paused && patch.paused !== before.paused) savePaused(state.paused);
  if ('railOpen' in patch || 'collapsed' in patch) saveRailPrefs({ open: state.railOpen, collapsed: state.collapsed });
  render();
}

const showMessage = (kind, text) => setState({ message: text ? { kind, text } : null });
const nvrById = (id) => state.nvrs.find((n) => n.id === id) ?? null;
const healthOf = (id) => state.health[id] ?? { status: 'idle' };
const allRefs = () => allCameraRefs(state.nvrs, state.cameras);
/** Cameras that can send video now (not offline, recorder answering): what the pause count is about. */
const playableRefs = () => allRefs().filter((ref) => cameraOf(ref)?.online !== false && !DOWN_STATES.has(healthOf(ref.nvrId).status));
const shown = () => shownWall(state.wall, allRefs());
const wallIds = () => new Set(shown().tiles.filter(Boolean).map((t) => t.nvrId));
const cameraOf = (ref) => (ref ? state.cameras[ref.nvrId]?.find((c) => c.cameraNo === ref.cameraNo) ?? null : null);
/** Camera names as shown on the wall, by camera number (for the Cameras dialog). */
const namesOf = (nvrId) => new Map((state.cameras[nvrId] ?? []).map((c) => [c.cameraNo, c.name]));

const fleet = createFleet({ getState: () => state, setState, onWallIds: wallIds, showMessage });
const setWall = (wall, extra = {}) => { setState({ wall, ...extra }); fleet.reschedule(); };
const viewStore = createViewStore({ onChange: (views) => setState({ views }) });
// A link from a phone's QR scan (#/live?view=… or ?nvr=…&cam=…), opened once what it needs is loaded.
const linkOpener = createWallLinks({
  getState: () => state, setWall, confirm: confirmDialog, showMessage,
  openRecorder: (id) => { if (nvrById(id)) openRecorderDetails(nvrById(id)); },
});
/** Show QR: a window with a code that opens this on a phone. */
const shareRecorder = (nvr) => openPhoneLink({ target: { kind: 'recorder', nvrId: nvr.id }, name: nvr.name });
const shareCamera = (ref) => openPhoneLink({ target: { kind: 'camera', ...ref }, name: cameraOf(ref)?.name ?? `Camera ${ref.cameraNo}` });
const grid = createGrid($('grid'), {
  onSelect: (slot) => setState({ wall: { ...state.wall, selectedSlot: slot }, armed: true }),
  onExpand: (slot) => setWall(withExpand(state.wall, allRefs(), slot)),
  onDropCamera: (ref, slot) => setWall(withPlaced(state.wall, allRefs(), ref, slot), { armed: false }),
  onMoveSlot: (from, to) => setWall(withSwap(state.wall, allRefs(), from, to)),
  onInfo: (slot) => openCameraDetails(shown().tiles[slot]),
  onTogglePause: (slot) => togglePauseAt(slot),
  onToggleSound: (key) => setState({ soundKey: state.soundKey === key ? '' : key }),
  onPtz: (ref, vector) => movePtz(ref, vector),
  onPopOut: (slot) => popOutTile(slot),
  onBringBack: (ref) => popouts.bringBack(ref),
});

/** Pop-out windows: a camera or a view in its own window, for another screen. */
const popouts = createPopouts({ onChange: () => render(), showMessage });
/** Wall tours: saved views and recorders shown in turn, on a timer. */
const tours = createTours({
  host: $('wall'), getState: () => state, setWall: (wall) => setWall(wall), showMessage, onChange: () => render(),
  context: () => ({
    views: state.views.views, nvrs: state.nvrs, allRefs: allRefs(),
    isPlayable: (ref) => cameraOf(ref)?.online !== false && !DOWN_STATES.has(healthOf(ref.nvrId).status),
  }),
  fullScreen: { isOn: () => state.wallMode, toggle: (on) => fullScreen.toggle(on) },
  goLive: () => sections.go('live'),
});

/** Pops a tile's camera out into its own window; its tile here waits, without video, until it comes back. */
function popOutTile(slot) {
  const ref = shown().tiles[slot];
  if (ref) popouts.open({ kind: 'camera', ...ref }, cameraOf(ref)?.name ?? `Camera ${ref.cameraNo}`);
}

/** What "Pop out this view" opens: the saved view (read afresh by the window) or this arrangement. */
function popTarget() {
  const { viewId, dirty } = state.wall;
  if (viewId === ALL_VIEW_ID) return { target: { kind: 'view', viewId }, title: 'All cameras' };
  const view = state.views.views.find((v) => v.id === viewId);
  if (view && !dirty) return { target: { kind: 'view', viewId }, title: view.name };
  const now = arranged();
  return now.list.some(Boolean) ? { target: { kind: 'cameras', refs: now.list, shape: now.shape }, title: view?.name ?? 'My arrangement' } : null;
}

/** What a camera can do: sound (from its settings) and moving/zooming (asked once per recorder). */
const abilitiesOf = (ref) => {
  const asked = state.ptz[ref.nvrId];
  return cameraAbilities(cameraOf(ref), asked ? (asked[ref.cameraNo] ?? null) : undefined);
};

/** After a failed question about moving cameras, wait this long before asking that recorder again. */
const PTZ_RETRY_MS = 60_000;
/** Recorders whose cameras were asked what they can do, by "id:updatedAt:camera numbers". */
const ptzAsked = new Set();
/** Asks each recorder once (per edit) which cameras can move; the answers arrive in the background. */
function askPtz() {
  state.nvrs.forEach((nvr) => {
    const cameras = state.cameras[nvr.id];
    if (!cameras?.length || DOWN_STATES.has(healthOf(nvr.id).status)) return;
    const numbers = cameras.map((c) => c.cameraNo);
    const key = `${nvr.id}:${nvr.updatedAt}:${numbers.join(',')}`;
    if (ptzAsked.has(key)) return;
    ptzAsked.add(key);
    api.ptzCapabilities(nvr.id, numbers)
      .then((data) => setState({ ptz: { ...state.ptz, [nvr.id]: Object.freeze({ ...(data?.cameras ?? {}) }) } }))
      .catch(() => setTimeout(() => ptzAsked.delete(key), PTZ_RETRY_MS)); // asked again a minute later
  });
}

/** Sends a move (or a stop) for a camera; a refusal is shown once, not for every repeat. */
let ptzError = '';
function movePtz(ref, vector) {
  if (!ref) return;
  api.ptzMove(ref.nvrId, ref.cameraNo, vector ?? { pan: 0, tilt: 0, zoom: 0 })
    .then(() => { ptzError = ''; })
    .catch((err) => {
      if (err.message === ptzError) return;
      ptzError = err.message;
      showMessage('error', `Could not move the camera: ${err.message}`);
    });
}

/** Pauses the camera on a tile, or plays it again. An enlarged camera always plays. */
function togglePauseAt(slot) {
  const ref = shown().tiles[slot];
  if (ref && !state.wall.enlarged) setState({ paused: togglePaused(state.paused, ref) });
}
// After an add or an edit, read the list again and ask that recorder for everything anew.
const nvrDialog = createNvrDialog({ onSaved: (nvr) => { fleet.refresh().then(() => { if (nvr?.id) fleet.reload(nvr.id); }); } });
const diagnostics = createDiagnostics();
const settingsDialog = createSettingsDialog({ onSaved: (id) => { fleet.refresh(); if (state.drawer?.nvrId === id) fleet.loadOverview(id); } });
const camerasDialog = createCamerasDialog({ onSaved: (id) => fleet.reload(id) });
const drawer = createDrawer({ root: $('inspector'), closeButton: $('inspector-close'), onClose: () => setState({ drawer: null }) });

/**
 * A camera clicked in the list. After the user picked a tile it goes there; otherwise a camera
 * already on the wall (or on another page of "All cameras") is just selected, and any other
 * camera goes on the selected tile.
 */
/** Phone layout: the camera list slides over the video (matches the CSS breakpoint). */
const isPhoneLayout = () => matchMedia('(max-width: 720px)').matches;
const closeRailOnPhone = () => { if (isPhoneLayout() && state.railOpen) setState({ railOpen: false }); };

function pickCamera(ref) {
  closeRailOnPhone(); // on a phone, show the wall again once a camera is picked
  const refs = allRefs();
  const now = shown();
  if (!state.armed && !state.wall.enlarged) {
    const at = now.tiles.findIndex((t) => sameRef(t, ref));
    if (at >= 0) { setState({ wall: { ...state.wall, selectedSlot: at } }); return; }
    // On another page of this view: go to that page instead of moving the camera.
    const index = now.list.findIndex((r) => sameRef(r, ref));
    if (index >= 0) {
      setWall({ ...state.wall, page: Math.floor(index / now.layout), selectedSlot: index % now.layout });
      return;
    }
  }
  setWall(withPlaced(state.wall, refs, ref, state.wall.selectedSlot), { armed: false });
}

function openCameraDetails(ref) {
  if (ref) setState({ drawer: { kind: 'camera', nvrId: ref.nvrId, cameraNo: ref.cameraNo } });
}

/** The details drawer lives beside the wall, so it opens on Live. */
function openRecorderDetails(nvr) {
  setState({ drawer: { kind: 'recorder', nvrId: nvr.id } });
  fleet.loadOverview(nvr.id);
  sections.go('live');
}

/**
 * Removes a recorder. While Live alerts still have its event settings changed the server says
 * so; removing it anyway leaves those settings changed on the recorder.
 */
async function removeOrAsk(nvr) {
  try {
    await api.removeNvr(nvr.id);
  } catch (err) {
    if (err.code !== 'ALERTS_CHANGED') throw err;
    const anyway = await confirmDialog({
      title: `Remove ${nvr.name} anyway?`,
      text: `${err.message} Removing it now leaves "Notify surveillance center" switched on for the chosen events on the recorder.`,
      confirmLabel: 'Remove anyway', danger: true,
    });
    if (!anyway) throw Object.assign(new Error('Not removed.'), { code: 'CANCELLED' });
    await api.removeNvr(nvr.id, true);
  }
}

async function removeNvr(nvr) {
  const ok = await confirmDialog({
    title: `Remove ${nvr.name}?`,
    text: 'Its cameras leave this app and their tiles become empty. The recorder itself, its recordings and its settings are not changed. You can add it again later.',
    confirmLabel: 'Remove recorder', danger: true,
  });
  if (!ok) return;
  try {
    await removeOrAsk(nvr);
    fleet.forget(nvr.id);
    if (state.drawer?.nvrId === nvr.id) setState({ drawer: null });
  } catch (err) {
    if (err.code !== 'CANCELLED') showMessage('error', `Could not remove ${nvr.name}: ${err.message}`);
  }
}

/** Live alerts and talk on this server: { events, talk, kinds, recorders }, once known. */
let alertsInfo = null;

/** Live alerts and talk entries for a recorder reached through the remote-site service. */
function remoteSiteItems(nvr) {
  if (!alertsInfo?.recorders?.includes(nvr.id)) return [];
  return [
    alertsInfo.events ? { label: 'Live alerts…', icon: 'bell', perm: 'alerts.view', cap: 'alerts.live', nvrId: nvr.id, onSelect: () => openLiveAlerts(nvr, api, alertsInfo.kinds) } : null,
    alertsInfo.talk ? { label: 'Talk…', icon: 'microphone', perm: 'talk.use', cap: 'live.talk', nvrId: nvr.id, onSelect: () => openTalk(nvr, api) } : null,
  ];
}

/** The desktop app: connects a recorder of this PC to our server, or puts it back. */
async function publishRecorder(nvr) {
  const { openPublish } = await import('./desktop/publish-dialog.js');
  await openPublish({ id: nvr.desktop.localId, name: nvr.name }, { onChanged: () => fleet.refresh() });
}

/** The "⋯" menu of a recorder row. */
function recorderMenu(nvr, anchor) {
  const configurable = canConfigure(nvr);
  const reason = configurable ? undefined : CONFIGURE_REASON;
  const refs = allRefs().filter((r) => r.nvrId === nvr.id);
  const isCamera = isStandaloneCamera(nvr.id);
  // A single camera has no cameras of its own to manage; its settings show only when they apply.
  toggleMenu(anchor, [
    isCamera ? null : {
      label: 'Show only these cameras', icon: 'squares-four', disabled: !refs.length,
      reason: refs.length ? undefined : 'Its cameras are not known yet', onSelect: () => { setWall(withOnly(state.wall, refs)); sections.go('live'); },
    },
    { label: 'Details', icon: 'info', onSelect: () => openRecorderDetails(nvr) },
    isCamera ? null : { label: 'Health and settings', icon: 'pulse', perm: 'health.view', cap: 'health.recorder', nvrId: nvr.id, onSelect: () => openRecorderHealth(nvr, api) },
    ...remoteSiteItems(nvr),
    nvr.desktop && !isCamera ? { label: nvr.desktop.place === 'pc' ? 'Watch from anywhere…' : 'Connection to our server…', icon: 'globe-simple', onSelect: () => publishRecorder(nvr) } : null,
    isCamera ? null : { label: 'Cameras', icon: 'video-camera', perm: 'settings.read', nvrId: nvr.id, disabled: !configurable, reason, onSelect: () => camerasDialog.open(nvr, namesOf(nvr.id), { editReason: cameraEditReason(nvr) }) },
    isCamera && !configurable ? null : { label: 'Settings', icon: 'gear-six', perm: 'settings.read', nvrId: nvr.id, disabled: !configurable, reason, onSelect: () => settingsDialog.open(nvr) },
    { label: isCamera ? 'Edit camera…' : 'Edit recorder…', icon: 'plugs', perm: 'recorders.manage', nvrId: nvr.id, onSelect: () => nvrDialog.open(nvr) },
    { label: 'Reload', icon: 'arrows-clockwise', onSelect: () => fleet.reload(nvr.id) },
    { label: 'Show QR to open on a phone', icon: 'qr-code', cap: 'live.shareQr', onSelect: () => shareRecorder(nvr) },
    'separator',
    { label: 'Remove…', icon: 'trash', danger: true, perm: 'recorders.manage', nvrId: nvr.id, onSelect: () => removeNvr(nvr) },
  ].filter(Boolean), { label: `Options for ${nvr.name}` });
}

/** The arrangement behind an enlarged camera: what views save and the layout tools work on. */
const arranged = () => shownWall({ ...state.wall, enlarged: null }, allRefs());

const viewActions = createViewActions({
  viewStore, getState: () => state, setWall, arranged, showMessage,
  onShare: (view) => openPhoneLink({ target: { kind: 'view', viewId: view.id }, name: view.name }),
  extraItems: () => [...tours.menuItems(), 'separator', ...popouts.menuItems(popTarget())],
});

/** Applies a layout; a drawn one is remembered for the Layout menu. */
function pickLayout(choice) {
  const recentLayouts = rememberLayout(choice);
  setState({ wall: withShape(state.wall, allRefs(), choice), recentLayouts });
}

/** Opens the layout editor over the wall, starting from the layout on screen. */
function customiseLayout() {
  if (state.wallMode) fullScreen.toggle(false);
  const now = arranged();
  openLayoutEditor({
    host: $('wall-area'), start: now.shape, returnFocus: $('layout-btn'), onApply: pickLayout,
    names: now.tiles.map((ref) => (ref ? cameraOf(ref)?.name ?? '' : '')),
  });
}

function layoutMenu(anchor) {
  const now = shown();
  toggleMenu(anchor, layoutMenuItems({
    current: now.shape, enlarged: Boolean(state.wall.enlarged), onPick: pickLayout, onCustomise: customiseLayout,
    drawn: [...state.recentLayouts, ...state.views.views.map((v) => v.shape)],
  }), { label: 'Layout' });
}

/** What a tile shows for a camera reference, given what is known about its recorder. */
function resolveTile(ref, anyLoading) {
  if (!ref) return { status: anyLoading ? 'waiting' : 'missing', camera: null, nvrName: '', token: 0 };
  const nvr = nvrById(ref.nvrId);
  if (!nvr) return { status: state.nvrsLoaded ? 'missing' : 'waiting', camera: null, nvrName: '', token: 0 };
  const base = { nvrName: nvr.name, token: state.tokens[nvr.id] ?? 0, camera: cameraOf(ref) };
  if (DOWN_STATES.has(healthOf(nvr.id).status)) return { ...base, status: 'down' };
  if (!state.cameras[nvr.id]) return { ...base, status: 'waiting' };
  if (base.camera && popouts.isPoppedOut(ref)) return { ...base, status: 'popped' };
  return { ...base, status: base.camera && mayWatch(base.camera) ? 'ready' : 'missing' };
}

function renderRecorderDrawer(d, nvr) {
  const entry = state.overview[d.nvrId] ?? { state: 'idle', data: null, error: '' };
  renderRecorder($('inspector-body'), $('inspector-meta'), {
    nvr, health: nvr ? healthOf(nvr.id) : null, lastSeenAt: state.lastSeen[d.nvrId] ?? null,
    overview: entry.data, overviewState: entry.state, overviewError: entry.error,
    counts: countCameras(state.cameras[d.nvrId] ?? []), isAdmin: state.admin, canConfigure: canConfigure(nvr),
    onSettings: nvr ? () => settingsDialog.open(nvr) : undefined,
    onCameras: nvr ? () => camerasDialog.open(nvr, namesOf(nvr.id), { editReason: cameraEditReason(nvr) }) : undefined,
    onReload: nvr ? () => fleet.reload(nvr.id) : undefined, onShare: nvr ? () => shareRecorder(nvr) : undefined,
    isStandalone: isStandaloneCamera(d.nvrId),
    // An approved or forgotten Auto Connect certificate changes the saved recorder: read it again.
    onCertificateChanged: nvr ? () => { fleet.refresh(); } : undefined,
  });
}

function renderCameraDrawer(d, nvr) {
  const ref = { nvrId: d.nvrId, cameraNo: d.cameraNo };
  const now = shown();
  const slot = now.tiles.findIndex((t) => sameRef(t, ref));
  renderCamera($('inspector-body'), $('inspector-meta'), {
    nvr, camera: cameraOf(ref), isSingle: Boolean(state.wall.enlarged),
    // The stream this tile really plays: small tiles stay on the sub stream even with High quality.
    quality: slot >= 0 ? tileQuality(now.quality, { layout: now.layout, slot, mainSlot: mainSlot(now.shape) }) : now.quality,
    onExpand: slot >= 0 ? () => setWall(withExpand(state.wall, allRefs(), slot)) : undefined,
    canEdit: canConfigure(nvr), editReason: cameraEditReason(nvr), isAdmin: state.admin, isStandalone: isStandaloneCamera(d.nvrId), abilities: abilitiesOf(ref),
    onShare: () => shareCamera(ref),
    onRename: async (cameraNo, name) => { await api.renameCamera(d.nvrId, cameraNo, name); fleet.renamed(d.nvrId, cameraNo, name); },
  });
}

/** The drawer is rebuilt only when what it shows changes, so a rename box keeps its text while polls arrive. */
/** Whether this entry is a single camera added on its own, not a recorder. */
const isStandaloneCamera = (nvrId) => nvrById(nvrId)?.deviceKind === 'camera'
  || state.overview[nvrId]?.data?.device?.deviceKind === 'camera';

let drawerSignature = '';
function renderDrawer() {
  const d = state.drawer;
  drawer.sync(Boolean(d));
  if (!d) { drawerSignature = ''; return; }
  const nvr = nvrById(d.nvrId);
  const detail = d.kind === 'camera'
    ? [cameraOf(d), shown().quality, state.wall.enlarged, shown().tiles.findIndex((t) => sameRef(t, d)), abilitiesOf(d)]
    : [state.lastSeen[d.nvrId], state.overview[d.nvrId], countCameras(state.cameras[d.nvrId] ?? [])];
  const sig = JSON.stringify([d, nvr, state.admin, healthOf(d.nvrId).status, detail]);
  if (sig === drawerSignature) return;
  drawerSignature = sig;
  $('inspector-title').textContent = d.kind === 'camera' || isStandaloneCamera(d.nvrId) ? 'Camera details' : 'Recorder details';
  if (d.kind === 'recorder') renderRecorderDrawer(d, nvr);
  else renderCameraDrawer(d, nvr);
}

function render() {
  tours.check(); // a wall changed by hand ends a running tour
  const now = shown();
  const hasNvrs = state.nvrs.length > 0;
  const anyLoading = state.wall.viewId === ALL_VIEW_ID
    && state.nvrs.some((n) => !state.cameras[n.id] && !DOWN_STATES.has(healthOf(n.id).status));
  renderTopbar(state);
  renderRecorderTree($('nvr-list'), {
    loaded: state.nvrsLoaded, nvrs: state.nvrs, camerasById: watchable(state.cameras), playOnly: playOnlyRecorders(state.cameras), healthOf, filter: state.filter,
    collapsed: new Set(state.collapsed), onWall: new Set(now.tiles.filter(Boolean).map(refKey)),
    focusedKey: refKey(now.tiles[state.wall.selectedSlot] ?? null), isAdmin: state.admin, abilitiesOf,
    onToggle: (id) => setState({ collapsed: state.collapsed.includes(id) ? state.collapsed.filter((c) => c !== id) : [...state.collapsed, id] }),
    onPick: pickCamera, onMenu: recorderMenu,
  });
  renderNotice(state, new Set(now.tiles.filter(Boolean).map((t) => t.nvrId)), {
    onCheck: (id) => fleet.checkNow(id), onDismiss: () => showMessage(null, null),
  });
  renderToolbar({
    label: tours.isRunning() ? tours.label() : viewLabel(state.wall.viewId, state.wall.dirty, state.views),
    shape: arranged().shape, quality: now.quality,
    page: now.page, pages: now.pages, enlarged: Boolean(state.wall.enlarged),
    paused: pauseSummary(state.paused, playableRefs()),
  });
  document.body.classList.toggle('rail-closed', !state.railOpen);
  document.body.classList.toggle('wall-mode', state.wallMode);
  $('rail-btn').setAttribute('aria-pressed', String(state.railOpen));
  $('empty').hidden = !state.nvrsLoaded || hasNvrs;
  $('wall-area').classList.toggle('no-recorders', state.nvrsLoaded && !hasNvrs);
  grid.render({
    layout: now.layout, shape: now.shape, tiles: now.tiles, quality: now.quality, media: state.media,
    selectedSlot: state.wall.selectedSlot, mixed: isMixed(now.tiles), showSpec: state.admin,
    paused: state.paused, canPause: !state.wall.enlarged, soundKey: state.soundKey, abilitiesOf,
    resolve: (ref) => resolveTile(ref, anyLoading),
  });
  renderDrawer();
  askPtz();
  sections.render(state);
  linkOpener.check();
}

function wireToolbar() {
  $('layout-btn').addEventListener('click', (e) => layoutMenu(e.currentTarget));
  document.querySelectorAll('[data-quality]').forEach((b) => b.addEventListener('click', () => setWall({ ...state.wall, quality: b.dataset.quality })));
  $('page-prev').addEventListener('click', () => setWall(withPage(state.wall, allRefs(), -1)));
  $('page-next').addEventListener('click', () => setWall(withPage(state.wall, allRefs(), 1)));
  $('back-btn').addEventListener('click', () => setWall(withExpand(state.wall, allRefs(), 0)));
  $('pause-all-btn').addEventListener('click', () => setState({ paused: withAllPaused(state.paused, allRefs()) }));
  $('play-all-btn').addEventListener('click', () => setState({ paused: Object.freeze([]) }));
  $('view-btn').addEventListener('click', (e) => viewActions.menu(e.currentTarget));
  $('reload-btn').addEventListener('click', () => {
    const ids = wallIds().size ? [...wallIds()] : state.nvrs.map((n) => n.id);
    ids.forEach((id) => fleet.reload(id));
  });
}

/** Full screen (menus hidden, browser full screen where allowed); set up by wireControls. */
let fullScreen = { toggle: () => undefined };

function wireControls() {
  wireToolbar();
  $('add-nvr-btn').addEventListener('click', () => nvrDialog.open());
  $('empty-add-btn').addEventListener('click', () => nvrDialog.open());
  $('camera-filter').addEventListener('input', (e) => setState({ filter: e.target.value }));
  $('rail-btn').addEventListener('click', () => setState({ railOpen: !state.railOpen }));
  // Phone: a tap on the video while the list covers it only closes the list.
  $('wall-area').addEventListener('click', (e) => {
    if (!isPhoneLayout() || !state.railOpen) return;
    e.preventDefault();
    e.stopPropagation();
    setState({ railOpen: false });
  }, { capture: true });
  $('diagnostics-btn').addEventListener('click', () => diagnostics.toggle());
  document.addEventListener('dragend', endDrag); // clears drag state even if a drag is cancelled
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !state.drawer || state.wallMode || document.querySelector('dialog[open], .menu')) return;
    setState({ drawer: null });
  });
  fullScreen = wireFullScreen({
    button: $('fullscreen-btn'), exit: $('wall-exit'), isOn: () => state.wallMode, set: (on) => setState({ wallMode: on, drawer: null }),
  });
  installShortcuts({
    isActive: () => sections.isLive(),
    getContext: () => ({ ...shown(), enlarged: Boolean(state.wall.enlarged), selectedSlot: state.wall.selectedSlot }),
    onLayout: (layout) => setWall(withLayout(state.wall, allRefs(), layout)),
    onWallMode: () => fullScreen.toggle(),
    onPage: (delta) => setWall(withPage(state.wall, allRefs(), delta)),
    onSelectSlot: (slot) => setState({ wall: { ...state.wall, selectedSlot: slot }, armed: true }),
    onEnlarge: () => setWall(withExpand(state.wall, allRefs(), state.wall.selectedSlot)),
    onTogglePause: () => togglePauseAt(state.wall.selectedSlot),
  });
  onAdminChange(() => setState({ admin: isAdmin() }));
}

/** A network change or returning to the tab is a good moment to ask every recorder again. */
function wireHealthTriggers() {
  const recheck = () => {
    if (document.hidden) return;
    // A rejected login is only retried when the user asks, so the recorder never locks the account.
    state.nvrs.filter((n) => healthOf(n.id).status !== 'auth').forEach((n) => fleet.checkNow(n.id));
  };
  window.addEventListener('online', recheck);
  document.addEventListener('visibilitychange', recheck);
}

function startClock() {
  const tick = () => { $('clock').textContent = timeOfDay(Date.now()); };
  tick();
  setInterval(tick, 1000);
}

async function refreshStatus() {
  try {
    const { media } = await api.status();
    setState({ media });
  } catch (err) {
    showMessage('error', err.message);
  }
}

const sections = createSections({
  getState: () => state, grid,
  loadOverview: (id) => fleet.loadOverview(id),
  onAdd: () => nvrDialog.open(),
  onMenu: recorderMenu,
  onRecordersChanged: () => fleet.refresh(),
  onEdit: (nvr) => nvrDialog.open(nvr),
  onShowRecorder: (id) => {
    const refs = allRefs().filter((r) => r.nvrId === id);
    if (refs.length) setWall(withOnly(state.wall, refs));
  },
  onRecorderDetails: (id) => { const nvr = nvrById(id); if (nvr) openRecorderDetails(nvr); },
  onCamera: pickCamera,
  onView: (id) => setWall(withView(state.wall, id, state.views.views)),
  onLeaveLive: () => { if (state.wallMode) fullScreen.toggle(false); },
  onLink: (link) => linkOpener.open(link),
});

hydrateIcons();
initThemeToggle($('theme-btn'));
wireControls();
wireHealthTriggers();
startClock();
sections.start();
render();
viewStore.load();
tours.load().then(() => tours.startFromLink()); // a wall screen's link (?tour=…) starts its tour full screen
refreshStatus().then(() => fleet.refresh());
startAlertCenter({ api, tools: document.querySelector('.topbar-tools'), before: $('theme-btn') })
  .then((info) => { alertsInfo = info; })
  .catch(() => undefined);
