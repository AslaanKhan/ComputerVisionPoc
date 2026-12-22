/**
 * The app's sections and their addresses: "#/home", "#/live", "#/recordings", "#/lab/<tool>",
 * "#/settings", "#/account" and "#/platform" (both only when signed in; the platform console checks
 * its own permissions). Pure: nothing here reads or changes the page, so it
 * can be tested on its own.
 * @typedef {'home'|'live'|'recordings'|'lab'|'settings'|'account'|'platform'} Section
 * @typedef {{ section: Section, sub: string }} Route
 * @typedef {'checking'|'present'|'absent'} LabPresence
 */

export const SECTIONS = Object.freeze(['home', 'live', 'recordings', 'lab', 'settings', 'account', 'platform']);
export const DEFAULT_SECTION = 'home';

/** The lab's pages, in the order the lab hub lists them ('' is the hub's overview). */
export const LAB_TOOLS = Object.freeze(['', 'findings', 'watch', 'replay', 'map', 'mark', 'score']);

export const SECTION_TITLES = Object.freeze({
  home: 'Home', live: 'Live', recordings: 'Recordings', lab: 'AI Lab', settings: 'Settings', account: 'Account',
  platform: 'Platform',
});

const SUB_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * Reads a location hash. Anything unknown falls back to Home; a lab page that does not exist
 * falls back to the lab's overview. Upper case and a trailing slash are forgiven.
 * @param {string} hash  e.g. "#/lab/findings"
 * @returns {Route}
 */
export function parseRoute(hash) {
  // "?…" carries a deep link's details (see deep-link.js); the section is what comes before it.
  const [path] = String(hash ?? '').replace(/^#\/?/, '').split('?');
  const parts = path.toLowerCase().split('/').filter(Boolean);
  const [section = DEFAULT_SECTION, sub = ''] = parts;
  if (!SECTIONS.includes(section)) return { section: DEFAULT_SECTION, sub: '' };
  if (section === 'lab') return { section, sub: LAB_TOOLS.includes(sub) ? sub : '' };
  return { section, sub: SUB_PATTERN.test(sub) ? sub : '' };
}

/**
 * Addresses that name one item under a page, kept as they are rather than tidied to the page's own:
 * "#/platform/orgs/<id>", one organisation in the platform console (platform/platform-start.js).
 */
const PLATFORM_ORG_HASH = /^#\/platform\/orgs\/([A-Za-z0-9_-]{1,64})$/;

/** The organisation a console address names, or null. @param {string} hash */
export const platformOrgOf = (hash) => PLATFORM_ORG_HASH.exec(String(hash ?? ''))?.[1] ?? null;

/** The console address of one organisation. @param {string} id */
export const platformOrgHash = (id) => `#/platform/orgs/${id}`;

/** @param {string} hash */
export const isItemHash = (hash) => platformOrgOf(hash) !== null;

/** @param {Route} route @returns {string} the hash for a route, e.g. "#/lab/replay" */
export function routeHash({ section, sub = '' }) {
  return `#/${section}${sub ? `/${sub}` : ''}`;
}

/**
 * The route to show, given whether the lab server is there. The lab is hidden entirely where
 * it is absent; while it is still being checked, the lab route waits (shown as loading).
 * The account page and the platform console exist only for a signed-in person: with sign-in off,
 * "#/account" and "#/platform" are Home, as before.
 * @param {Route} route @param {LabPresence} lab @param {boolean} [signedIn]
 * @returns {Route}
 */
export function allowedRoute(route, lab, signedIn = false) {
  if (route.section === 'lab' && lab === 'absent') return { section: DEFAULT_SECTION, sub: '' };
  if ((route.section === 'account' || route.section === 'platform') && !signedIn) return { section: DEFAULT_SECTION, sub: '' };
  return route;
}

/** @param {Route} a @param {Route} b */
export const sameRoute = (a, b) => a.section === b.section && a.sub === b.sub;
