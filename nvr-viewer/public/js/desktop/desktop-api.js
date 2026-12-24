// Calls only the desktop app answers (/api/desktop/…), and the server's offer of the app itself.
import { envelopeError, OFFLINE_MESSAGE } from '../api.js';
import { authFetch } from '../auth/auth-fetch.js';

async function call(method, path, body) {
  let res;
  try {
    res = await authFetch(path, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  } catch {
    throw Object.assign(new Error(OFFLINE_MESSAGE), { code: 'OFFLINE' });
  }
  const json = await res.json().catch(() => null);
  if (!json?.success) throw envelopeError(res, json);
  return json.data;
}
const connection = (id) => `api/desktop/recorders/${encodeURIComponent(id)}/connection`;

export const desktopApi = Object.freeze({
  /** The installer this server offers: { version, size, sha256 }, or null. */
  release: () => call('GET', 'api/desktop-app'),
  state: () => call('GET', 'api/desktop/state'),
  saveSettings: (settings) => call('PUT', 'api/desktop/settings', settings),
  /** Recorders and cameras on this PC's network, and on others named like 192.168.3.x: { devices, networks }. Signs in to none. */
  search: (ranges = []) => call('POST', 'api/desktop/search', { ranges }),
  openWindow: () => call('POST', 'api/desktop/window', {}),
  checkUpdate: () => call('POST', 'api/desktop/updates/check', {}),
  installUpdate: () => call('POST', 'api/desktop/updates/install', {}),
  /** What the app finds when it checks itself: { checks, report }. Also before signing in, like the next two. */
  check: () => call('GET', 'api/desktop/check'),
  openLogs: () => call('POST', 'api/desktop/logs', {}),
  restart: () => call('POST', 'api/desktop/restart', {}),
  whatsNew: () => call('GET', 'api/desktop/whats-new'),
  whatsNewSeen: () => call('POST', 'api/desktop/whats-new/seen', {}),
  connection: (id) => call('GET', connection(id)),
  connect: (id, input) => call('POST', connection(id), { ...input, confirm: true }),
  connectionProgress: (id) => call('GET', `${connection(id)}/progress`),
  restartRecorder: (id) => call('POST', `${connection(id)}/restart`, { confirm: true }),
  /** recorderOnly: its entry stays on our server, for someone who may remove it. */
  putBack: (id, { recorderOnly = false } = {}) => call('DELETE', connection(id), { recorderOnly }),
});
