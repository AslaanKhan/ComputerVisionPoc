/**
 * For a signed-in person only: the Settings section's pages (spec §13) — Recorders (the page that
 * was always there), Sites, Members, Groups, Roles, the Audit log, Usage and an integrator's Customers (#/settings/<page>) — with a row of tabs on top. A tab the person can't use is hidden (caps.js);
 * opening its address anyway says so. With sign-in off this file is never loaded and Settings is
 * exactly as before.
 */
import { el } from '../dom.js';
import { isBusy, keepFresh } from '../fresh-page.js';
import { icon } from '../icons.js';
import { parseRoute } from '../router.js';

/** @typedef {{ enter: () => void }} OrgPage */

/** The tabs, in order. `perm`: any of; `cap`: features needed. */
export const SETTINGS_PAGES = Object.freeze([
  { sub: '', label: 'Recorders', icon: 'hard-drives', perm: 'recorders.read' },
  { sub: 'sites', label: 'Sites', icon: 'map-pin', perm: 'recorders.read' },
  { sub: 'members', label: 'Members', icon: 'users', perm: 'members.read' },
  { sub: 'groups', label: 'Groups', icon: 'users-three', perm: 'groups.manage', cap: 'members.groups' },
  { sub: 'sharing', label: 'Sharing', icon: 'share-network', perm: 'grants.manage', cap: 'sharing.grants' },
  { sub: 'links', label: 'Guest links', icon: 'link-simple', perm: 'shareLinks.manage', cap: 'sharing.guestLinks' },
  { sub: 'roles', label: 'Roles', icon: 'identification-badge', perm: 'members.read' },
  { sub: 'audit', label: 'Audit log', icon: 'scroll', perm: 'audit.read', cap: 'audit.log' },
  { sub: 'usage', label: 'Usage', icon: 'chart-bar', perm: 'members.read' },
  { sub: 'api-keys', label: 'API keys', icon: 'key', perm: 'apiKeys.manage', cap: 'api.keys' },
  { sub: 'customers', label: 'Customers', icon: 'buildings', perm: 'customers.manage', cap: 'integrator.customers' },
  { sub: 'security', label: 'Support access', icon: 'headset', perm: 'support.approve audit.read org.owner' },
]);

/** Which page an address shows ('' for Recorders and anything unknown). @param {string} hash */
export function settingsPageOf(hash) {
  const route = parseRoute(hash);
  if (route.section !== 'settings') return null;
  return SETTINGS_PAGES.some((p) => p.sub === route.sub) ? route.sub : '';
}

function tabBar() {
  const links = SETTINGS_PAGES.map((p) => el('a', {
    className: 'org-tab',
    attrs: { href: `#/settings${p.sub ? `/${p.sub}` : ''}`, 'data-sub': p.sub, 'data-perm': p.perm, ...(p.cap ? { 'data-cap': p.cap } : {}) },
  }, [icon(p.icon, { size: 16 }), el('span', { text: p.label })]));
  return { node: el('nav', { className: 'org-tabs', attrs: { 'aria-label': 'Settings pages' } }, links), links };
}

function deniedPage(label) {
  return el('div', { className: 'page org-page' }, [el('div', { className: 'home-block' }, [
    el('h2', { className: 'org-denied-title', text: label }),
    el('p', { className: 'muted', text: 'You don\'t have access to this page. Ask an owner or admin of your organisation.' }),
  ])]);
}

/**
 * @param {{ caps: { can: Function, feature: Function }, makePage: (sub: string, root: HTMLElement) => OrgPage,
 *   doc?: Document }} deps
 */
export function startSettingsPages({ caps, makePage, doc = document }) {
  const root = doc.getElementById('section-settings');
  if (!root) return null;
  const recorders = root.querySelector('.page.settings');
  const { node: tabs, links } = tabBar();
  root.prepend(tabs);
  /** @type {Map<string, { node: HTMLElement, page: OrgPage|null }>} */
  const pages = new Map();

  const allowed = (p) => (!p.perm || p.perm.split(' ').some((perm) => caps.can(perm))) && (!p.cap || caps.feature(p.cap));

  function pageFor(sub) {
    if (pages.has(sub)) return pages.get(sub);
    const node = el('div', { className: 'org-page-host' });
    root.append(node);
    const entry = { node, page: makePage(sub, node) };
    pages.set(sub, entry);
    return entry;
  }

  function show() {
    const sub = settingsPageOf(location.hash);
    if (sub === null) return;
    links.forEach((a) => {
      if (a.getAttribute('data-sub') !== sub) { a.removeAttribute('aria-current'); return; }
      a.setAttribute('aria-current', 'page');
      a.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); // the tab row scrolls on a phone
    });
    if (recorders) recorders.hidden = sub !== '';
    pages.forEach((entry, key) => { entry.node.hidden = key !== sub; });
    if (sub === '') return;
    const spec = SETTINGS_PAGES.find((p) => p.sub === sub);
    const entry = pageFor(sub);
    entry.node.hidden = false;
    if (!allowed(spec)) { entry.node.replaceChildren(deniedPage(spec.label)); return; }
    entry.page.enter();
  }

  // The open tab chosen again, or the window come back to: read anew (the address stays the same).
  links.forEach((a) => a.addEventListener('click', () => { if (a.getAttribute('aria-current') && !isBusy(root, doc)) show(); }));
  keepFresh({ root, doc, isShown: () => Boolean(settingsPageOf(location.hash)), again: show });
  window.addEventListener('hashchange', show);
  show();
  return Object.freeze({ show, element: tabs });
}
