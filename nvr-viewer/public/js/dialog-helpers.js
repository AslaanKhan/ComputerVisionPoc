/**
 * Small helpers for windows the app opens over the page (menus, Show QR, the QR scanner).
 */

let counter = 0;

/** A CSS-safe attribute value (CSS.escape where the browser has it). */
const cssEscape = (value) => (globalThis.CSS?.escape ? globalThis.CSS.escape(value) : String(value).replace(/["\\]/g, '\\$&'));

/**
 * Gives focus back to what opened a window. A list may have been redrawn meanwhile: then the
 * button with the same data-key is found again (as menus do).
 * @param {HTMLElement|null} opener @param {Pick<Document, 'querySelector'>} [doc]
 * @returns {HTMLElement|null} what got focus
 */
export function focusBack(opener, doc = globalThis.document) {
  if (!opener) return null;
  const key = opener.dataset?.key;
  const target = opener.isConnected ? opener : key ? doc.querySelector(`[data-key="${cssEscape(key)}"]`) : null;
  target?.focus();
  return target ?? null;
}

/** @param {string} prefix @returns {string} an id no other element of this page has, e.g. "qr-share-3" */
export const uniqueId = (prefix) => `${prefix}-${(counter += 1)}`;

/**
 * Runs one task at a time: a call while the last one is still running is ignored (resolves
 * undefined). For "open a window" buttons pressed twice quickly.
 * @returns {<T>(task: () => Promise<T>) => Promise<T|undefined>}
 */
export function oneAtATime() {
  let busy = false;
  return async (task) => {
    if (busy) return undefined;
    busy = true;
    try {
      return await task();
    } finally {
      busy = false;
    }
  };
}
