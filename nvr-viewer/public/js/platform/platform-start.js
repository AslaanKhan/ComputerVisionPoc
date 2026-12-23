/**
 * The platform console (#/platform, spec §11.7 and §13), for staff only: a "Platform" entry in the
 * section rail when the capability document lists any platform permission, and the console's pages
 * with a row of tabs. Loaded by org/org-start.js for a signed-in person; customers never load the
 * pages' code (each page is imported the first time it is opened).
 */
import { el } from '../dom.js';
import { isBusy, keepFresh } from '../fresh-page.js';
import { icon } from '../icons.js';
import { parseRoute } from '../router.js';
import { createPlatformApi } from './platform-api.js';

/** The tabs, in order. `perm`: any of (platform permissions). */
export const PLATFORM_PAGES = Object.freeze([
  { sub: '', label: 'Organisations', icon: 'buildings', perm: 'platform.orgs.read' },
  { sub: 'features', label: 'Plans and features', icon: 'toggle-right', perm: 'platform.orgs.read' },
  { sub: 'support', label: 'Support sessions', icon: 'headset', perm: 'platform.orgs.read' },
  { sub: 'staff', label: 'Staff', icon: 'identification-badge', perm: 'platform.staff.manage' },
  { sub: 'audit', label: 'Audit log', icon: 'scroll', perm: 'platform.audit.read' },
]);

const PAGES = Object.freeze({
  '': async () => (await import('./orgs-page.js')).createOrgsPage,
  features: async () => (await import('./features-page.js')).createFeaturesPage,
  support: async () => (await import('./support-page.js')).createSupportPage,
  staff: async () => (await import('./staff-page.js')).createStaffPage,
  audit: async () => (await import('./audit-page.js')).createPlatformAuditPage,
});

/** Is this person platform staff (any platform permission)? @param {object|null} doc the capability document */
export const isStaff = (doc) => Array.isArray(doc?.platformPerms) && doc.platformPerms.length > 0;

/** Which console page an address shows ('' for Organisations and anything unknown). @param {string} hash */
export function platformPageOf(hash) {
  const route = parseRoute(hash);
  if (route.section !== 'platform') return null;
  return PLATFORM_PAGES.some((p) => p.sub === route.sub) ? route.sub : '';
}

/** The rail entry, above Settings. */
function navEntry(doc) {
  doc.getElementById('nav-platform')?.remove();
  const item = el('li', { attrs: { id: 'nav-platform' } }, [el('a', {
    className: 'app-nav-link', attrs: { href: '#/platform', 'data-nav': 'platform' },
  }, [icon('globe-simple', { size: 20 }), el('span', { text: 'Platform' })])]);
  const end = doc.querySelector('.app-nav-end');
  end?.prepend(item);
  if (parseRoute(location.hash).section === 'platform') item.firstChild?.setAttribute('aria-current', 'page');
  return item;
}

function tabBar() {
  const links = PLATFORM_PAGES.map((p) => el('a', {
    className: 'org-tab', attrs: { href: `#/platform${p.sub ? `/${p.sub}` : ''}`, 'data-sub': p.sub, 'data-perm': p.perm },
  }, [icon(p.icon, { size: 16 }), el('span', { text: p.label })]));
  return { node: el('nav', { className: 'org-tabs', attrs: { 'aria-label': 'Platform pages' } }, links), links };
}

function denied(label) {
  return el('div', { className: 'page org-page' }, [el('div', { className: 'home-block' }, [
    el('h2', { className: 'org-denied-title', text: label }),
    el('p', { className: 'muted', text: 'Your platform role doesn\'t include this page.' }),
  ])]);
}

/**
 * @param {{ caps: object, request: Function, doc?: Document, loadPage?: (sub: string) => Promise<Function> }} deps
 * @returns {{ show: () => Promise<void> } | null} null when the person isn't staff (nothing is added)
 */
export function startPlatform({ caps, request, doc = document, loadPage = (sub) => PAGES[sub]() }) {
  if (!isStaff(caps.current())) return null;
  navEntry(doc);
  const root = doc.getElementById('section-platform');
  if (!root) return null;
  const api = createPlatformApi(request);
  const { node: tabs, links } = tabBar();
  root.replaceChildren(tabs);
  const hosts = new Map();

  /** A host for a page, made once; the page's code loads the first time it is entered. */
  function pageFor(sub) {
    if (hosts.has(sub)) return hosts.get(sub);
    const node = el('div', { className: 'org-page-host' });
    root.append(node);
    let page = null;
    const entry = {
      node,
      enter: async () => {
        if (!page) page = (await loadPage(sub))(node, { api, caps });
        await page.enter();
      },
    };
    hosts.set(sub, entry);
    return entry;
  }

  function show() {
    const sub = platformPageOf(location.hash);
    if (sub === null) return Promise.resolve();
    links.forEach((a) => (a.getAttribute('data-sub') === sub ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
    hosts.forEach((entry, key) => { entry.node.hidden = key !== sub; });
    const spec = PLATFORM_PAGES.find((p) => p.sub === sub);
    const entry = pageFor(sub);
    entry.node.hidden = false;
    if (!caps.can(spec.perm)) { entry.node.replaceChildren(denied(spec.label)); return Promise.resolve(); }
    return entry.enter().catch((err) => {
      entry.node.replaceChildren(el('div', { className: 'page org-page' }, [el('p', { className: 'auth-message error', text: err?.message || 'This page didn\'t load. Reload to try again.' })]));
    });
  }

  links.forEach((a) => a.addEventListener('click', () => { if (a.getAttribute('aria-current') && a.getAttribute('href') === location.hash && !isBusy(root, doc)) show(); }));
  keepFresh({ root, doc, isShown: () => platformPageOf(location.hash) !== null, again: show });
  window.addEventListener('hashchange', show);
  show();
  return Object.freeze({ show });
}
