import {
  askStepUp, createAuthFetch, goToSignIn,
} from './auth/auth-fetch.js';

const STEP_UP_CANCELLED = 'You need to confirm it\'s you to do this. Try again when you\'re ready.';
/** Plain words for the policy's refusals (spec §9.9); other codes keep the server's own words. */
const POLICY_WORDS = Object.freeze({
  NOT_IN_PLAN: 'Not in your plan. Ask an owner of your organisation about upgrading.',
  SUPPORT_READ_ONLY: 'You\'re in a read-only support session, so changes can\'t be made here.',
  ESCALATION: 'You can\'t give more access than you have.',
  MFA_SETUP_REQUIRED: 'This organisation requires two-step sign-in. Turn it on in Your account (top right), then try again.',
});

/** Seconds from a Retry-After header, or 0. @param {Response} res */
const retryAfterOf = (res) => {
  const seconds = Number(res.headers?.get?.('Retry-After'));
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : 0;
};

const readOnlyWatchers = new Set();
/** Calls fn() whenever the server refuses a change because the session is read-only support. */
export function onSupportReadOnly(fn) {
  readOnlyWatchers.add(fn);
  return () => readOnlyWatchers.delete(fn);
}

/**
 * The error for an answer that is not { success: true }, with the code, status and Retry-After.
 * Shared by every caller that reads the envelope itself.
 * @param {Response} res @param {any} json
 */
export function envelopeError(res, json) {
  const code = json?.code;
  if (code === 'SUPPORT_READ_ONLY') readOnlyWatchers.forEach((fn) => fn());
  return Object.assign(new Error(POLICY_WORDS[code] || json?.error || `Something went wrong (code ${res.status}). Try again.`), {
    code, details: json?.details ?? [], warning: json?.warning, parts: json?.parts,
    status: res.status, retryAfter: retryAfterOf(res),
  });
}

export const OFFLINE_MESSAGE = 'This app\'s server isn\'t responding. Make sure it is running, then try again.';

/**
 * One request: unwraps the { success, data, error } envelope. A 204 answer is null.
 * @param {(url: string, init: RequestInit) => Promise<Response>} fetchImpl
 */
async function send(fetchImpl, method, url, body, keepalive, headers = {}) {
  let res;
  try {
    res = await fetchImpl(url, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
      ...(keepalive ? { keepalive } : {}),
    });
  } catch {
    throw Object.assign(new Error(OFFLINE_MESSAGE), { code: 'OFFLINE' });
  }
  if (res.status === 204) return null;
  const json = await res.json().catch(() => null);
  if (!json?.success) throw envelopeError(res, json);
  return json.data;
}

/**
 * Builds the request function, on auth-fetch.js: a 401 UNAUTHENTICATED goes to sign-in, a
 * 401 STEP_UP_REQUIRED asks the person again and sends the request once more (spec §9.9).
 * With sign-in off (NVR_APP_AUTH=off) the server never sends either code, so nothing changes.
 * Requests marked { handle: false } (the sign-in pages' own) get every error back as it is.
 * @param {{ fetchImpl?: (url: string, init: RequestInit) => Promise<Response>,
 *   onUnauthenticated?: () => void, onStepUp?: (err: object) => Promise<boolean> }} [deps]
 * @returns {(method: string, url: string, body?: unknown,
 *   opts?: { handle?: boolean, keepalive?: boolean, headers?: Record<string, string> }) => Promise<any>}
 */
export function createRequest({ fetchImpl = (url, init) => fetch(url, init), onUnauthenticated, onStepUp } = {}) {
  const handled = createAuthFetch({ fetchImpl, onUnauthenticated, onStepUp });
  return async function request(method, url, body, { handle = true, keepalive = false, headers } = {}) {
    try {
      return await send(handle ? handled : fetchImpl, method, url, body, keepalive, headers);
    } catch (err) {
      // Still asked after the dialog: the person cancelled it (or the server asked twice).
      if (handle && onStepUp && err.code === 'STEP_UP_REQUIRED') err.message = STEP_UP_CANCELLED;
      throw err;
    }
  };
}

/** The app's request function: also used by recordings, the sign-in pages and the account page. */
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
