/**
 * A list page (members, roles, organisations…) is read when it is opened. Coming back to the window after a
 * while, or choosing the tab that is already open, reads it again, so a change made elsewhere shows. Never
 * while somebody is in the middle of something: an open window, a form, or a field with the cursor in it.
 */
export const AWAY_MS = 60_000;

/** @param {HTMLElement} root @param {Document} [doc] */
export function isBusy(root, doc = document) {
  if (doc.querySelector('dialog[open]')) return true;
  const at = doc.activeElement;
  if (at && root.contains(at) && ['INPUT', 'SELECT', 'TEXTAREA'].includes(at.tagName)) return true;
  return [...root.querySelectorAll('form')].some((f) => f.getAttribute('role') !== 'search' && !f.closest('[hidden]'));
}

/**
 * @param {{ root: HTMLElement, isShown: () => boolean, again: () => void, doc?: Document, win?: Window, now?: () => number }} deps
 *   isShown: one of these pages is on the screen; again: open it anew
 */
export function keepFresh({ root, isShown, again, doc = document, win = window, now = Date.now }) {
  let leftAt = null;
  const left = () => { leftAt ??= now(); };
  const back = () => {
    if (leftAt === null || doc.hidden) return;
    const away = now() - leftAt;
    leftAt = null;
    if (away >= AWAY_MS && isShown() && !isBusy(root, doc)) again();
  };
  win.addEventListener('blur', left);
  win.addEventListener('focus', back);
  doc.addEventListener?.('visibilitychange', () => (doc.hidden ? left() : back()));
  return Object.freeze({ left, back });
}
