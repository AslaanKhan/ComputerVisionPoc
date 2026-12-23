// The pop-out window: one camera, a saved view or an arrangement, on its own (for another screen).
// It keeps playing on its own; closing it closes its video. It tells the main window it is open
// (and where it sits) every few seconds, so the main window can leave its cameras to it and
// remember the windows' places.
import { api } from '../api.js';
import { hydrateIcons } from '../icons.js';
import { createGrid } from '../grid.js';
import { ALL_VIEW_ID, allCameraRefs, autoLayout, clampPage, isMixed, mayWatch, pageCount, pageOf } from '../wall.js';
import { sanitizeShape, shapeCount } from '../shapes.js';
import { togglePaused } from '../paused.js';
import { POPOUT_CHANNEL, parsePopout, popoutId } from './popout-model.js';

const HERE_EVERY_MS = 4000;
const RETRY_DOWN_MS = 30_000;
const AWAKE_MS = 2500;
const $ = (id) => document.getElementById(id);

const asked = parsePopout(window.location.search);
const id = asked ? popoutId(asked.target) : '';
let state = Object.freeze({
  media: { running: false, url: '/media' }, nvrs: [], cameras: {}, down: new Set(), view: null,
  page: 0, selectedSlot: 0, enlarged: null, paused: Object.freeze([]), soundKey: '',
});
const setState = (patch) => { state = Object.freeze({ ...state, ...patch }); render(); };

function say(text) {
  const box = $('message');
  box.hidden = !text;
  box.className = 'notice error';
  box.textContent = text;
}

/** The cameras this window shows, in order, and their layout. */
function arrangement() {
  const t = asked.target;
  if (t.kind === 'camera') return { list: [{ nvrId: t.nvrId, cameraNo: t.cameraNo }], shape: '1' };
  if (t.kind === 'cameras') return { list: t.refs, shape: t.shape };
  if (t.viewId === ALL_VIEW_ID) {
    const list = allCameraRefs(state.nvrs, state.cameras);
    return { list, shape: String(autoLayout(list.length)) };
  }
  return state.view ? { list: state.view.tiles, shape: sanitizeShape(state.view.shape) ?? '4' } : { list: [], shape: '4' };
}

function resolve(ref) {
  if (!ref) return { status: 'missing', camera: null, nvrName: '', token: 0 };
  const nvr = state.nvrs.find((n) => n.id === ref.nvrId);
  if (!nvr) return { status: state.nvrs.length ? 'missing' : 'waiting', camera: null, nvrName: '', token: 0 };
  const camera = state.cameras[nvr.id]?.find((c) => c.cameraNo === ref.cameraNo) ?? null;
  if (state.down.has(nvr.id)) return { status: 'down', camera, nvrName: nvr.name, token: 0 };
  if (!state.cameras[nvr.id]) return { status: 'waiting', camera: null, nvrName: nvr.name, token: 0 };
  return { status: camera && mayWatch(camera) ? 'ready' : 'missing', camera, nvrName: nvr.name, token: 0 };
}

const grid = createGrid($('grid'), {
  onSelect: (slot) => setState({ selectedSlot: slot }),
  onExpand: (slot) => setState({ enlarged: state.enlarged ? null : shown().tiles[slot] ?? null }),
  onDropCamera: () => undefined,
  onMoveSlot: () => undefined,
  onInfo: () => undefined,
  onTogglePause: (slot) => { const ref = shown().tiles[slot]; if (ref) setState({ paused: togglePaused(state.paused, ref) }); },
  onToggleSound: (key) => setState({ soundKey: state.soundKey === key ? '' : key }),
});

function shown() {
  if (state.enlarged) return { shape: '1', layout: 1, tiles: [state.enlarged], page: 0, pages: 1 };
  const { list, shape } = arrangement();
  const layout = shapeCount(shape);
  const pages = pageCount(list.length, layout);
  const page = clampPage(state.page, pages);
  return { shape, layout, tiles: pageOf(list, layout, page), page, pages };
}

function render() {
  if (!asked) return;
  const now = shown();
  $('popout-pager').hidden = now.pages < 2;
  $('popout-page').textContent = `${now.page + 1} / ${now.pages}`;
  $('popout-prev').disabled = now.page === 0;
  $('popout-next').disabled = now.page >= now.pages - 1;
  grid.render({
    layout: now.layout, shape: now.shape, tiles: now.tiles, quality: 'main', media: state.media,
    selectedSlot: state.selectedSlot, mixed: isMixed(now.tiles), showSpec: false,
    paused: state.paused, canPause: !state.enlarged, soundKey: state.soundKey, resolve,
  });
}

/** Asks each recorder this window needs for its cameras; one that does not answer is asked again later. */
async function loadCameras(ids) {
  const results = await Promise.allSettled(ids.map((nvrId) => api.cameras(nvrId)));
  const cameras = { ...state.cameras };
  const down = new Set(state.down);
  let media = state.media;
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') { cameras[ids[i]] = r.value.cameras ?? []; down.delete(ids[i]); media = r.value.media ?? media; } else down.add(ids[i]);
  });
  setState({ cameras, down, media });
  if (down.size) setTimeout(() => loadCameras([...down]), RETRY_DOWN_MS);
}

async function load() {
  const t = asked.target;
  try {
    const [{ media }, nvrList] = await Promise.all([api.status(), api.listNvrs()]);
    const nvrs = nvrList?.nvrs ?? nvrList ?? [];
    let view = null;
    if (t.kind === 'view' && t.viewId !== ALL_VIEW_ID) {
      view = (await api.listViews())?.views?.find((v) => v.id === t.viewId) ?? null;
      if (!view) say('This saved view was deleted. Close this window and pop out another view.');
    }
    setState({ media, nvrs, view });
    const refs = t.kind === 'camera' ? [t] : (t.kind === 'cameras' ? t.refs : (view ? view.tiles : nvrs));
    const ids = [...new Set(refs.filter(Boolean).map((r) => r.nvrId ?? r.id))].filter((nvrId) => nvrs.some((n) => n.id === nvrId));
    await loadCameras(ids);
  } catch (err) {
    say(`${err.message} This window tries again in a moment.`);
    setTimeout(load, RETRY_DOWN_MS);
  }
}

/** Tells the main window this window is open, what it shows and where it sits. */
function wireChannel() {
  if (typeof BroadcastChannel !== 'function') return;
  const channel = new BroadcastChannel(POPOUT_CHANNEL);
  const here = () => channel.postMessage({
    type: 'here', id, target: asked.target, title: asked.title,
    rect: { x: window.screenX, y: window.screenY, w: window.outerWidth, h: window.outerHeight },
  });
  channel.addEventListener('message', ({ data }) => {
    if (data?.type === 'ping') here();
    if (data?.type === 'close' && data.id === id) window.close();
  });
  here();
  setInterval(here, HERE_EVERY_MS);
  window.addEventListener('resize', here);
  window.addEventListener('pagehide', () => channel.postMessage({ type: 'gone', id }));
}

function wireControls() {
  const page = (delta) => setState({ page: clampPage(shown().page + delta, shown().pages), selectedSlot: 0 });
  $('popout-prev').addEventListener('click', () => page(-1));
  $('popout-next').addEventListener('click', () => page(1));
  const full = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => undefined);
  $('popout-full').addEventListener('click', full);
  document.addEventListener('keydown', (e) => {
    if (e.target.closest?.('input, select, textarea')) return;
    if (e.key === 'ArrowLeft') page(-1);
    if (e.key === 'ArrowRight') page(1);
    if (e.key === 'f' || e.key === 'F') full();
  });
  // The header shows while the mouse moves, then hides so only the video is left.
  let timer = null;
  document.addEventListener('pointermove', () => {
    document.body.classList.add('popout-awake');
    clearTimeout(timer);
    timer = setTimeout(() => document.body.classList.remove('popout-awake'), AWAKE_MS);
  }, { passive: true });
}

hydrateIcons();
if (!asked) {
  say('This window\'s link is not complete. Close it, then pop out the camera or view again from the main window.');
} else {
  $('popout-title').textContent = asked.title || 'Cameras';
  document.title = `${asked.title || 'Cameras'} – NVR Viewer`;
  wireControls();
  wireChannel();
  render();
  load();
}
