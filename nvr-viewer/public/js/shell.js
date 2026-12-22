/**
 * The app shell: the section rail (Home, Live, Recordings, AI Lab, Settings) and the hash routes
 * behind it. Each section is a panel marked data-section-panel="<section>"; switching only hides
 * and shows panels, so the live wall keeps its tiles. Sections hear enter(sub) and leave().
 */
import {
  SECTION_TITLES, allowedRoute, isItemHash, parseRoute, routeHash, sameRoute,
} from './router.js';
import { parseDeepLink } from './deep-link.js';
import { parseRecordingsLink } from './recordings-link.js';
import { el } from './dom.js';
import { icon } from './icons.js';
import { isSignedIn } from './auth/session.js';

const APP_NAME = 'NVR Viewer';

/**
 * @param {{ sections: Record<string, { enter?: (sub: string) => void, leave?: () => void }>,
 *   onLink?: (link: import('./deep-link.js').DeepLink) => void,
 *   onRecordingsLink?: (link: import('./recordings-link.js').RecordingsLink) => void }} options
 *   onLink: a deep link was opened (#/live?…); onRecordingsLink: a moment of a recording (#/recordings?…)
 * @returns {{ go: (section: string, sub?: string) => void, current: () => import('./router.js').Route,
 *   setLab: (presence: import('./router.js').LabPresence) => void, labPresence: () => import('./router.js').LabPresence,
 *   onChange: (fn: (route: import('./router.js').Route) => void) => void }}
 */
export function createShell({ sections, onLink = () => undefined, onRecordingsLink = () => undefined }) {
  let lab = /** @type {import('./router.js').LabPresence} */ ('checking');
  let route = null;
  let focusOnNext = false;
  const listeners = new Set();

  const panels = () => document.querySelectorAll('[data-section-panel]');
  const navLinks = () => document.querySelectorAll('.app-nav [data-nav]');
  const title = document.getElementById('section-title');

  function showPanels(section) {
    panels().forEach((panel) => {
      const on = panel.dataset.sectionPanel === section;
      panel.hidden = !on;
      panel.toggleAttribute('inert', !on);
    });
    navLinks().forEach((link) => {
      if (link.dataset.nav === section) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    document.body.dataset.section = section;
    title.textContent = SECTION_TITLES[section];
    document.title = `${SECTION_TITLES[section]} · ${APP_NAME}`;
  }

  function apply() {
    // A deep link is read before the address is tidied (that drops its "?…"), so a reload does not repeat it.
    const link = parseDeepLink(location.hash);
    if (link) onLink(link);
    const moment = parseRecordingsLink(location.hash);
    if (moment) onRecordingsLink(moment);
    const wanted = parseRoute(location.hash);
    const next = allowedRoute(wanted, lab, isSignedIn());
    if (!sameRoute(wanted, next) || (location.hash !== routeHash(next) && !isItemHash(location.hash))) {
      history.replaceState(history.state, '', routeHash(next)); // fix the address without a history entry
    }
    if (route && sameRoute(route, next)) return;
    const before = route;
    route = next;
    if (!before || before.section !== next.section) {
      if (before) sections[before.section]?.leave?.();
      showPanels(next.section);
    }
    sections[next.section]?.enter?.(next.sub);
    if (focusOnNext) title.focus({ preventScroll: true });
    focusOnNext = false;
    listeners.forEach((fn) => fn(next));
  }

  /** The AI Lab entry in the section rail, after Recordings, and its section's name. */
  function addLabEntry() {
    if (document.getElementById('nav-lab')) return;
    const item = el('li', { attrs: { id: 'nav-lab' } }, [
      el('a', { className: 'app-nav-link', attrs: { href: '#/lab', 'data-nav': 'lab' } }, [icon('flask', { size: 20 }), el('span', { text: SECTION_TITLES.lab })]),
    ]);
    document.querySelector('.app-nav [data-nav="recordings"]')?.closest('li')?.after(item);
    document.getElementById('section-lab')?.setAttribute('aria-label', SECTION_TITLES.lab);
    if (route?.section === 'lab') showPanels('lab'); // marks the new entry as the current page
  }

  function go(section, sub = '') {
    const hash = routeHash({ section, sub });
    if (location.hash === hash) return;
    location.hash = hash; // a history entry, so Back returns here; hashchange applies it
  }

  // A click on the rail moves focus to the section's title, so keyboard users land in the new section.
  document.querySelector('.app-nav')?.addEventListener('click', (e) => {
    if (e.target.closest('a[data-nav]')) focusOnNext = true;
  });
  window.addEventListener('hashchange', apply);

  return Object.freeze({
    go,
    current: () => route,
    labPresence: () => lab,
    /**
     * Called once the lab check is done: adds the AI Lab entry where the lab is there (the page
     * has no trace of it otherwise, see features.js), and leaves a lab route if absent.
     */
    setLab(presence) {
      lab = presence;
      if (presence === 'present') addLabEntry();
      else document.getElementById('nav-lab')?.remove();
      route = route && allowedRoute(route, lab, isSignedIn()) === route ? route : null;
      apply();
    },
    onChange: (fn) => { listeners.add(fn); },
    start: apply,
  });
}
