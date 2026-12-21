// Server calls used only by the Add-recorder flow. URLs are relative (the app may live under a base path).
import { api } from './api.js';

/** @param {unknown} info @returns {{ enabled: boolean, port: number|null }|null} */
const readListener = (info) => {
  if (!info || typeof info !== 'object') return null;
  const port = Number(info.port);
  return { enabled: Boolean(info.enabled), port: Number.isInteger(port) && port > 0 ? port : null };
};

/**
 * Whether this app accepts recorders that connect in from another site, and on which ports:
 * `autoConnect` for CP Plus, `isup` for Hikvision (platform access).
 * @returns {Promise<{ autoConnect: ReturnType<typeof readListener>, isup: ReturnType<typeof readListener> }|null>}
 *   null when the server does not say
 */
export async function readRemoteAccess() {
  try {
    const status = await api.status();
    return { autoConnect: readListener(status?.autoConnect), isup: readListener(status?.isup) };
  } catch {
    return null;
  }
}

/** CP Plus Auto Connect only (kept for existing callers). */
export async function readAutoConnect() {
  return (await readRemoteAccess())?.autoConnect ?? null;
}

/**
 * Saves changes to an existing recorder (PUT api/nvrs/:id).
 * Rejects with code UNSUPPORTED when the server has no such route yet.
 * @param {string} id
 * @param {object} input
 * @returns {Promise<object>} the saved public recorder
 */
export async function updateNvr(id, input) {
  let res;
  try {
    res = await fetch(`api/nvrs/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  } catch {
    throw Object.assign(new Error('This app\'s server isn\'t responding. Make sure it is running, then try again.'), { code: 'OFFLINE' });
  }
  const json = await res.json().catch(() => null);
  if (json?.success) return json.data;
  const missingRoute = (res.status === 404 && json?.error === 'Not found.') || res.status === 405;
  throw Object.assign(new Error(json?.error || `Something went wrong (code ${res.status}). Try again.`), {
    code: missingRoute ? 'UNSUPPORTED' : json?.code,
    details: json?.details ?? [],
  });
}
