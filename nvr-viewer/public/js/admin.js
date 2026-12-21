// Admin mode: technical tools (raw command console, reconnect, detailed logs, device internals)
// are shown only when the operator turns this on. Remembered per browser.
const STORAGE_KEY = 'nvr-viewer-admin';
const listeners = new Set();

let enabled = (() => {
  try { return localStorage.getItem(STORAGE_KEY) === '1'; } catch { return false; }
})();

/** @returns {boolean} whether admin mode is on */
export function isAdmin() {
  return enabled;
}

/** Turns admin mode on or off, remembers it, and notifies listeners. @param {boolean} on */
export function setAdmin(on) {
  const next = Boolean(on);
  if (next === enabled) return;
  enabled = next;
  try { localStorage.setItem(STORAGE_KEY, next ? '1' : '0'); } catch { /* private mode: not remembered */ }
  document.documentElement.toggleAttribute('data-admin', next);
  listeners.forEach((fn) => fn(next));
}

/** Calls `fn(isAdmin)` whenever admin mode changes. @returns {() => void} unsubscribe */
export function onAdminChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

document.documentElement.toggleAttribute('data-admin', enabled);
