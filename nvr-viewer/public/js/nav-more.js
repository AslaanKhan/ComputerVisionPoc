/**
 * The "More" button of the section bar on phones: Home, Live and Recordings stay in the bar, and
 * the organisation, AI Lab, Settings, Platform, Status & help and Account open in a sheet. The sheet
 * is part of the bar, so the same entries sit in the rail on a computer, where this button is hidden.
 */

/** Where the bar is short of room: narrow screens, and phones held sideways. The same query is in shell.css. */
export const SMALL_SCREEN = '(max-width: 720px), (max-height: 480px)';

/** Does a click on this entry end the visit to the sheet? One that opens its own menu does not. */
export const leavesSheet = (entry) => Boolean(entry) && entry.getAttribute('aria-haspopup') !== 'menu';

/**
 * @param {{ doc?: Document, win?: Window }} [deps]
 * @returns {{ open: () => void, close: (returnFocus?: boolean) => void } | null}
 */
export function startNavMore({ doc = document, win = window } = {}) {
  const nav = doc.querySelector('.app-nav');
  const sheet = doc.getElementById('nav-sheet');
  const button = doc.getElementById('nav-more-btn');
  const scrim = doc.getElementById('nav-scrim');
  if (!nav || !sheet || !button || !scrim) return null;
  const small = win.matchMedia(SMALL_SCREEN);
  const isOpen = () => nav.classList.contains('more-open');

  /** The organisation and the lab are added by script to the rail; on a phone they belong in the sheet. */
  function gather() {
    const org = doc.getElementById('org-switch');
    const lab = doc.getElementById('nav-lab');
    if (small.matches) {
      if (org) sheet.prepend(org);
      if (lab) sheet.querySelector('.app-nav-end').prepend(lab);
      return;
    }
    if (org) nav.querySelector('.brand-mark').after(org);
    if (lab) nav.querySelector('[data-nav="recordings"]').closest('li').after(lab);
  }

  function open() {
    gather();
    nav.classList.add('more-open');
    scrim.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    [...sheet.querySelectorAll('a, button')].find((e) => e.getClientRects().length)?.focus({ preventScroll: true });
  }

  function close(returnFocus = false) {
    if (!isOpen()) return;
    nav.classList.remove('more-open');
    scrim.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    if (returnFocus) button.focus({ preventScroll: true });
  }

  button.addEventListener('click', () => (isOpen() ? close(true) : open()));
  scrim.addEventListener('click', () => close(true));
  sheet.addEventListener('click', (e) => { if (leavesSheet(e.target.closest('a, button'))) close(); });
  nav.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !isOpen()) return;
    e.stopPropagation();
    close(true);
  });
  win.addEventListener('hashchange', () => close());
  small.addEventListener('change', () => { close(); gather(); });
  return Object.freeze({ open, close });
}
