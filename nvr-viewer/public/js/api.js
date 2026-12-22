import { signInHash } from './auth/auth-routes.js';

const STEP_UP_CANCELLED = 'You need to confirm it\'s you to do this. Try again when you\'re ready.';

/** Seconds from a Retry-After header, or 0. @param {Response} res */
const retryAfterOf = (res) => {
  const seconds = Number(res.headers?.get?.('Retry-After'));
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : 0;
};

/**
 * One request: unwraps the { success, data, error } envelope. A 204 answer is null.
 * @param {(url: string, init: RequestInit) => Promise<Response>} fetchImpl
 */
async function send(fetchImpl, method, url, body) {
  let res;
  try {
    res = await fetchImpl(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw Object.assign(new Error('This app\'s server isn\'t responding. Make sure it is running, then try again.'), { code: 'OFFLINE' });
  }
  if (res.status === 204) return null;
  const json = await res.json().catch(() => null);
  if (!json?.success) {
    throw Object.assign(new Error(json?.error || `Something went wrong (code ${res.status}). Try again.`), {
      code: json?.code, details: json?.details ?? [], warning: json?.warning, parts: json?.parts,
      status: res.status, retryAfter: retryAfterOf(res),
    });
  }
  return json.data;
}

/**
 * Builds the request function. Two answers are handled for every caller (spec §9.9):
 * - 401 UNAUTHENTICATED (signed out, or the session ended): onUnauthenticated() goes to sign-in;
 * - 401 STEP_UP_REQUIRED (a sensitive change): onStepUp() asks the person again; if they confirm,
 *   the request is sent once more, and only once.
 * With sign-in off (NVR_APP_AUTH=off) the server never sends either code, so nothing changes.
 * Requests marked { handle: false } (the sign-in pages' own) get every error back as it is.
 * @param {{ fetchImpl?: (url: string, init: RequestInit) => Promise<Response>,
 *   onUnauthenticated?: (err: Error) => void, onStepUp?: (err: Error) => Promise<boolean> }} [deps]
 * @returns {(method: string, url: string, body?: unknown, opts?: { handle?: boolean }) => Promise<any>}
 */
export function createRequest({ fetchImpl = (url, init) => fetch(url, init), onUnauthenticated, onStepUp } = {}) {
  return async function request(method, url, body, { handle = true } = {}) {
    try {
      return await send(fetchImpl, method, url, body);
    } catch (err) {
      if (!handle || err.status !== 401) throw err;
      if (err.code === 'UNAUTHENTICATED' && onUnauthenticated) onUnauthenticated(err);
      if (err.code !== 'STEP_UP_REQUIRED' || !onStepUp) throw err;
      if (!(await onStepUp(err))) throw Object.assign(new Error(STEP_UP_CANCELLED), { code: err.code, status: err.status, details: [] });
      return send(fetchImpl, method, url, body);
    }
  };
}

let leaving = false;
/** The session ended while the app was open: start again on the sign-in page, coming back here after. */
function goToSignIn() {
  if (leaving) return;
  leaving = true;
  history.replaceState(history.state, '', signInHash(location.hash));
  location.reload();
}

/** Asks for the password (and code) again; the dialog is loaded only the first time it is needed. */
async function askStepUp(err) {
  const { askStepUp: ask } = await import('./auth/step-up-dialog.js');
  return ask(err);
}

/** The app's request function: also used by the sign-in pages and the account page (auth/auth-api.js). */
export const request = createRequest({ onUnauthenticated: goToSignIn, onStepUp: askStepUp });
const call = request;

export const api = Object.freeze({
  status: () => call('GET', 'api/status'),
  diagnostics: () => call('GET', 'api/diagnostics'),
  logs: ({ level, q, limit } = {}) => {
    const p = new URLSearchParams();
    if (level && level !== 'all') p.set('level', level);
    if (q) p.set('q', q);
    if (limit) p.set('limit', String(limit));
    const qs = p.toString();
    return call('GET', `api/logs${qs ? `?${qs}` : ''}`);
  },
  listNvrs: () => call('GET', 'api/nvrs'),
  testNvr: (input) => call('POST', 'api/nvrs/test', input),
  addNvr: (input) => call('POST', 'api/nvrs', input),
  /** CP Plus Auto Connect: the approved certificate and the ones waiting for approval. @param {string} id */
  certificate: (id) => call('GET', `api/nvrs/${encodeURIComponent(id)}/certificate`),
  approveCertificate: (id, fingerprint) => call('POST', `api/nvrs/${encodeURIComponent(id)}/certificate`, { fingerprint }),
  forgetCertificate: (id) => call('DELETE', `api/nvrs/${encodeURIComponent(id)}/certificate`),
  /** @param {string} id @param {boolean} [force] remove even while Live alerts still have its settings changed */
  removeNvr: (id, force = false) => call('DELETE', `api/nvrs/${encodeURIComponent(id)}${force ? '?force=1' : ''}`),
  cameras: (id) => call('GET', `api/nvrs/${encodeURIComponent(id)}/cameras`),
  health: (id) => call('GET', `api/nvrs/${encodeURIComponent(id)}/health`),
  overview: (id) => call('GET', `api/nvrs/${encodeURIComponent(id)}/overview`),
  /** Read-only recorder health and recorder-wide settings. */
  recorderHealth: (id) => call('GET', `api/nvrs/${encodeURIComponent(id)}/recorder-health`),
  /** Read-only settings of one camera. */
  cameraSettings: (id, cameraNo) => call('GET', `api/nvrs/${encodeURIComponent(id)}/camera-settings/${Number(cameraNo)}`),
  /** What each camera can do with its own motor: { cameras: { [cameraNo]: { move, zoom }|null } }. */
  ptzCapabilities: (id, cameraNos) => call('GET', `api/nvrs/${encodeURIComponent(id)}/ptz?cameras=${cameraNos.map(Number).join(',')}`),
  /** Moves a camera for about a second; repeat while a button is held. All zeros stops it. */
  ptzMove: (id, cameraNo, vector) => call('POST', `api/nvrs/${encodeURIComponent(id)}/cameras/${encodeURIComponent(cameraNo)}/ptz`, vector),
  renameCamera: (id, cameraNo, name) => call('PUT', `api/nvrs/${encodeURIComponent(id)}/cameras/${encodeURIComponent(cameraNo)}/name`, { name }),
  reconnect: (id) => call('POST', `api/nvrs/${encodeURIComponent(id)}/reconnect`, {}),
  getSettings: (id) => call('GET', `api/nvrs/${encodeURIComponent(id)}/settings`),
  setSettings: (id, patch) => call('PUT', `api/nvrs/${encodeURIComponent(id)}/settings`, patch),
  getCameraConfigs: (id) => call('GET', `api/nvrs/${encodeURIComponent(id)}/camera-config`),
  searchCameras: (id) => call('POST', `api/nvrs/${encodeURIComponent(id)}/camera-search`, {}),
  setCameraConfig: (id, channel, patch) => call('PUT', `api/nvrs/${encodeURIComponent(id)}/camera-config/${Number(channel)}`, patch),
  rpc: (id, method, params) => call('POST', `api/nvrs/${encodeURIComponent(id)}/rpc`, { method, params }),
  /** Saved wall views (the built-in "All cameras" view is not stored). */
  listViews: () => call('GET', 'api/views'),
  /** Replaces the whole list of saved views. @param {object[]} views */
  saveViews: (views) => call('PUT', 'api/views', { views }),
  /** Wall tours: saved views and recorders shown in turn. */
  listTours: () => call('GET', 'api/tours'),
  /** Replaces the whole list of tours. @param {object[]} tours */
  saveTours: (tours) => call('PUT', 'api/tours', { tours }),
  /** Why a live tile got no video, when the server knows; { problem: string|null }. */
  liveProblem: (id, streamId) => call('GET', `api/nvrs/${encodeURIComponent(id)}/live-problem/${encodeURIComponent(streamId)}`),
  /** Live start times per stream (technical tools). */
  liveStats: () => call('GET', 'api/live-stats'),
  /** A tile's own timing: { stream, firstFrameMs } or { stream, bufferMs }. */
  reportLive: (body) => call('POST', 'api/live-stats', body),
  /** Settings this app may change, with current values when asked. */
  editable: (id, cameraNo, withValues) => call('GET', `api/nvrs/${encodeURIComponent(id)}/editable?${new URLSearchParams({ ...(cameraNo ? { camera: String(cameraNo) } : {}), ...(withValues ? { values: '1' } : {}) })}`),
  /** One change: { field, camera?, value, confirm? }; read back by the server, with undo. */
  changeSetting: (id, body) => call('POST', `api/nvrs/${encodeURIComponent(id)}/changes`, body),
  settingChange: (id, changeId) => call('GET', `api/nvrs/${encodeURIComponent(id)}/changes/${encodeURIComponent(changeId)}`),
  settingChanges: (id) => call('GET', `api/nvrs/${encodeURIComponent(id)}/changes`),
  undoSetting: (id, changeId, confirm) => call('POST', `api/nvrs/${encodeURIComponent(id)}/changes/${encodeURIComponent(changeId)}/undo`, { confirm: Boolean(confirm) }),
  settingsBackups: (id) => call('GET', `api/nvrs/${encodeURIComponent(id)}/settings-backups`),
  backUpSettings: (id) => call('POST', `api/nvrs/${encodeURIComponent(id)}/settings-backups`, {}),
  restoreSettings: (id, backupId, confirm) => call('POST', `api/nvrs/${encodeURIComponent(id)}/settings-backups/${encodeURIComponent(backupId)}/restore`, { confirm: Boolean(confirm) }),
  /** Live alerts and talk on this server: { events, talk, kinds, recorders, recent }. */
  alerts: () => call('GET', 'api/alerts'),
  liveAlerts: (id) => call('GET', `api/nvrs/${encodeURIComponent(id)}/live-alerts`),
  /** { enabled: true, types, confirm: true } turns alerts on (changes the recorder); { enabled: false } puts it back. */
  setLiveAlerts: (id, body) => call('PUT', `api/nvrs/${encodeURIComponent(id)}/live-alerts`, body),
  talk: (id) => call('GET', `api/nvrs/${encodeURIComponent(id)}/talk`),
  snapshotUrl: (id, streamId) => `api/nvrs/${encodeURIComponent(id)}/snapshot/${encodeURIComponent(streamId)}`,
});
