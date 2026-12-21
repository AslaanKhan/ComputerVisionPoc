import { icon } from './icons.js';

const STORAGE_KEY = 'nvr-theme';
const MODES = Object.freeze([
  { id: 'dark', icon: 'moon', title: 'Theme: dark (click for light)' },
  { id: 'light', icon: 'sun', title: 'Theme: light (click to follow this computer)' },
  { id: 'auto', icon: 'circle-half', title: 'Theme: same as this computer (click for dark)' },
]);

/** Dark is the default: a CCTV wall is easier to watch on a dark surround. */
const DEFAULT_MODE = 'dark';

const readSaved = () => {
  try { return localStorage.getItem(STORAGE_KEY) ?? DEFAULT_MODE; } catch { return DEFAULT_MODE; }
};

/**
 * Cycles the theme between dark, light and system, and remembers the choice.
 * A first visit (nothing saved) starts dark.
 * @param {HTMLButtonElement} button
 */
export function initThemeToggle(button) {
  let index = Math.max(0, MODES.findIndex((m) => m.id === readSaved()));

  const apply = () => {
    const mode = MODES[index];
    if (mode.id === 'auto') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = mode.id;
    try { localStorage.setItem(STORAGE_KEY, mode.id); } catch { /* private mode: not remembered */ }
    button.title = mode.title;
    button.setAttribute('aria-label', mode.title);
    button.replaceChildren(icon(mode.icon));
  };

  button.addEventListener('click', () => { index = (index + 1) % MODES.length; apply(); });
  apply();
}
