import { api } from './api.js';
import { BACKGROUND_INTERVAL_MS, HEALTH_INTERVAL_MS, createFleetPoller } from './health.js';
import { keepHealth, publishHealth } from './health-store.js';

/** How old a recorder's camera list may get before a healthy check refreshes it (online counts). */
const CAMERA_REFRESH_MS = 120_000;
/** Error codes that mean the recorder itself is not answering. */
const OFFLINE_CODES = new Set(['UNREACHABLE', 'TIMEOUT']);
const UNHEALTHY = new Set(['offline', 'auth', 'error']);

/** A failed request that tells us the recorder is down (or refuses the login), else null. */
function healthFromFailure(err) {
  const base = { code: err.code, message: err.message, checkedAt: Date.now() };
  if (OFFLINE_CODES.has(err.code)) return { ...base, status: 'offline' };
  if (err.code === 'AUTH_FAILED') return { ...base, status: 'auth' };
  return null;
}

const without = (map, id) => Object.fromEntries(Object.entries(map).filter(([key]) => key !== id));
const only = (map, ids) => Object.fromEntries(Object.entries(map).filter(([key]) => ids.has(key)));

/**
 * Everything the app knows about every recorder: the list, each one's cameras, health and
 * details. Recorders are checked one request at a time; the ones on the wall more often.
 * @param {{ getState: () => object, setState: (patch: object) => void, onWallIds: () => Set<string>,
 *   showMessage: (kind: string|null, text: string|null) => void }} deps
 */
export function createFleet({ getState, setState, onWallIds, showMessage }) {
  const state = () => getState();
  const loadingCameras = new Set();

  const poller = createFleetPoller({
    check: (id) => api.health(id),
    onResult: (id, health) => applyHealth(id, health),
    intervalFor: (id) => (onWallIds().has(id) ? HEALTH_INTERVAL_MS : BACKGROUND_INTERVAL_MS),
  });

  function applyHealth(id, health) {
    const s = state();
    if (!s.nvrs.some((n) => n.id === id)) return;
    const before = s.health[id]?.status;
    publishHealth(id, health);
    setState({
      health: { ...s.health, [id]: health },
      lastSeen: health.status === 'online' ? { ...s.lastSeen, [id]: health.checkedAt ?? Date.now() } : s.lastSeen,
    });
    if (health.status !== 'online') return;
    const stale = Date.now() - (s.camerasAt[id] ?? 0) > CAMERA_REFRESH_MS;
    if (UNHEALTHY.has(before) || !s.cameras[id] || stale) loadCameras(id);
  }

  /** Asks one recorder for its cameras. Cameras already known stay on screen until the new list arrives. */
  async function loadCameras(id) {
    if (loadingCameras.has(id)) return;
    loadingCameras.add(id);
    try {
      const { cameras, media } = await api.cameras(id);
      const s = state();
      if (!s.nvrs.some((n) => n.id === id)) return;
      setState({ cameras: { ...s.cameras, [id]: cameras }, camerasAt: { ...s.camerasAt, [id]: Date.now() }, media });
    } catch (err) {
      const health = healthFromFailure(err);
      if (health) applyHealth(id, health);
      else if (err.code !== 'NOT_FOUND') showMessage('error', `Cannot load the cameras of ${nameOf(id)}: ${err.message}`);
    } finally {
      loadingCameras.delete(id);
    }
  }

  const nameOf = (id) => state().nvrs.find((n) => n.id === id)?.name ?? 'a recorder';

  /** Reads a recorder's details (model, clock, disks) for the details panel. */
  async function loadOverview(id) {
    const set = (entry) => setState({ overview: { ...state().overview, [id]: entry } });
    set({ state: 'loading', data: state().overview[id]?.data ?? null, error: '' });
    try {
      set({ state: 'ready', data: await api.overview(id), error: '' });
    } catch (err) {
      set({ state: 'error', data: null, error: err.message });
      const health = healthFromFailure(err);
      if (health) applyHealth(id, health);
    }
  }

  /** Reads the list of recorders, drops what belongs to removed ones, and starts checking them. */
  async function refresh() {
    try {
      const nvrs = await api.listNvrs();
      const ids = new Set(nvrs.map((n) => n.id));
      const s = state();
      setState({
        nvrs, nvrsLoaded: true,
        cameras: only(s.cameras, ids), camerasAt: only(s.camerasAt, ids),
        health: Object.fromEntries(nvrs.map((n) => [n.id, s.health[n.id] ?? { status: 'checking' }])),
        overview: only(s.overview, ids),
      });
      keepHealth(ids);
      poller.setTargets(nvrs.map((n) => n.id));
      nvrs.filter((n) => !state().cameras[n.id]).forEach((n) => loadCameras(n.id));
    } catch (err) {
      setState({ nvrsLoaded: true });
      showMessage('error', err.message);
    }
  }

  return Object.freeze({
    refresh,
    loadOverview,
    /** Asks a recorder again for everything, and restarts its tiles' players. @param {string} id */
    reload(id) {
      const s = state();
      setState({ tokens: { ...s.tokens, [id]: (s.tokens[id] ?? 0) + 1 } });
      poller.checkNow(id);
      loadCameras(id);
      if (s.drawer?.nvrId === id && s.drawer.kind === 'recorder') loadOverview(id);
    },
    /** Checks a recorder (or all) now; also resumes one paused after a rejected login. @param {string} [id] */
    checkNow: (id) => poller.checkNow(id),
    /** Call when the wall shows other recorders, so their checks speed up or slow down. */
    reschedule: () => poller.reschedule(),
    /** Forgets a removed recorder at once. @param {string} id */
    forget(id) {
      const s = state();
      setState({
        nvrs: s.nvrs.filter((n) => n.id !== id), cameras: without(s.cameras, id), health: without(s.health, id),
        camerasAt: without(s.camerasAt, id), overview: without(s.overview, id),
      });
      keepHealth(new Set(state().nvrs.map((n) => n.id)));
      poller.setTargets(state().nvrs.map((n) => n.id));
    },
    /** Updates one camera's name everywhere after a rename. @param {string} id @param {number} cameraNo @param {string} name */
    renamed(id, cameraNo, name) {
      const s = state();
      setState({ cameras: { ...s.cameras, [id]: (s.cameras[id] ?? []).map((c) => (c.cameraNo === cameraNo ? { ...c, name } : c)) } });
    },
  });
}
