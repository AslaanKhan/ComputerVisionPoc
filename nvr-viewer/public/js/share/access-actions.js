/**
 * "What they can do", in plain words: each action a person can be given stands for the permissions it
 * needs (src/policy/permissions.js). Pure. The permissions themselves are what is sent; the server finds
 * the role with exactly those, or makes one (src/tenancy/access-roles.js).
 */

/**
 * key: the first permission is the one that says whether a role includes the action. on: the smallest place
 * it works on (a recorder's settings mean nothing on one camera). needs: an action it is no use without.
 */
export const ACTIONS = Object.freeze([
  { key: 'live', label: 'Watch live', words: 'watch live', on: 'camera', perms: ['live.view', 'recorders.read'] },
  { key: 'sound', label: 'Hear sound', words: 'hear sound', on: 'camera', needs: 'live', perms: ['live.audio'] },
  { key: 'hd', label: 'Full-quality picture', words: 'see the full-quality picture', on: 'camera', needs: 'live', perms: ['live.hd'] },
  { key: 'fast', label: 'Less delay on live', words: 'watch with less delay', on: 'camera', needs: 'live', perms: ['live.lowLatency'] },
  { key: 'move', label: 'Move and zoom the camera', words: 'move the camera', on: 'camera', needs: 'live', perms: ['ptz.control'] },
  { key: 'talk', label: 'Talk through the camera', words: 'talk through the camera', on: 'camera', needs: 'live', perms: ['talk.use'] },
  { key: 'clips', label: 'Record clips from live', words: 'record clips', on: 'camera', needs: 'live', perms: ['clips.record'] },
  { key: 'recordings', label: 'Watch recordings', words: 'watch recordings', on: 'camera', perms: ['playback.view', 'previews.view', 'exports.read', 'recorders.read'] },
  { key: 'download', label: 'Download recordings', words: 'download recordings', on: 'camera', needs: 'recordings', perms: ['exports.download', 'exports.create', 'exports.read'] },
  { key: 'bookmarks', label: 'Add bookmarks', words: 'add bookmarks', on: 'camera', needs: 'recordings', perms: ['bookmarks.write', 'bookmarks.read'] },
  { key: 'evidence', label: 'Make evidence packs', words: 'make evidence packs', on: 'camera', needs: 'recordings', perms: ['evidence.create', 'evidence.read', 'evidence.download'] },
  { key: 'alerts', label: 'See alerts and events', words: 'see alerts', on: 'recorder', perms: ['alerts.view', 'events.view', 'recorders.read'] },
  { key: 'health', label: 'See recorder health', words: 'see recorder health', on: 'recorder', perms: ['health.view', 'recorders.read'] },
  { key: 'settings', label: 'Change recorder settings', words: 'change recorder settings', on: 'recorder', perms: ['settings.write', 'settings.read', 'settings.backup', 'recorders.read'] },
]);

/** Every other thing a permission allows, in words, by the level it works at (src/policy/permissions.js). */
const RIGHTS = Object.freeze({
  camera: { 'live.view': 'watch live', 'live.hd': 'see the full-quality picture', 'live.lowLatency': 'watch with less delay',
    'live.audio': 'hear sound', 'ptz.control': 'move the camera', 'talk.use': 'talk through the camera', 'clips.record': 'record clips',
    'playback.view': 'watch recordings', 'previews.view': 'see preview pictures of recordings', 'exports.create': 'save videos of recordings',
    'exports.read': 'see saved videos', 'exports.download': 'download saved videos', 'evidence.create': 'make evidence packs',
    'evidence.read': 'see evidence packs', 'evidence.download': 'download evidence packs', 'bookmarks.read': 'see bookmarks', 'bookmarks.write': 'add bookmarks' },
  recorder: { 'recorders.read': 'see the list of recorders', 'events.view': 'see events', 'alerts.view': 'see alerts', 'alerts.manage': 'turn alerts on or off',
    'health.view': 'see recorder health', 'settings.read': 'see recorder settings', 'settings.write': 'change recorder settings',
    'settings.backup': 'back up settings', 'settings.restore': 'restore settings', 'recorders.approveCertificate': 'approve recorder certificates',
    'recorders.reconnect': 'reconnect recorders' },
  site: { 'recorders.manage': 'add or remove recorders' },
  org: { 'exports.manage': 'delete anyone\'s saved videos', 'evidence.manage': 'delete anyone\'s evidence packs', 'bookmarks.manage': 'change anyone\'s bookmarks',
    'views.read': 'use saved views', 'views.manage': 'change saved views', 'tours.manage': 'change tours', 'sites.manage': 'manage sites',
    'members.read': 'see the members', 'members.manage': 'manage members', 'groups.manage': 'manage groups', 'roles.manage': 'manage roles',
    'grants.manage': 'share access', 'grants.crossOrg': 'share access outside the organisation', 'shareLinks.manage': 'manage guest links',
    'audit.read': 'read the activity log', 'apiKeys.manage': 'manage API keys', 'org.settings': 'change the organisation\'s settings',
    'support.approve': 'approve support access', 'customers.manage': 'manage customer organisations', 'billing.manage': 'manage billing',
    'org.owner': 'act as an Owner', 'lab.use': 'use the lab' },
});
/** Permission -> the level it works at. */
export const RIGHT_LEVELS = new Map(Object.entries(RIGHTS).flatMap(([level, words]) => Object.keys(words).map((p) => [p, level])));

const LEVELS = Object.freeze(['org', 'site', 'recorder', 'camera']);
const byKey = new Map(ACTIONS.map((a) => [a.key, a]));

/** Does the action work when given on this kind of place (or inside it)? */
export const worksOn = (action, type) => LEVELS.indexOf(action.on) >= LEVELS.indexOf(type);
export const actionsFor = (type) => ACTIONS.filter((a) => worksOn(a, type));

/** The actions a set of permissions includes. @param {Iterable<string>} permissions @param {string} [type] a kind of place */
export function actionsOf(permissions, type = 'org') {
  const held = new Set(permissions);
  return actionsFor(type).filter((a) => held.has(a.perms[0])).map((a) => a.key);
}

/**
 * What a set of permissions allows on a kind of place beyond the actions it includes, in words: managing
 * members or recorders, and any part of an action held without the rest of it.
 * @param {Iterable<string>} permissions @param {string} [type] @returns {string[]}
 */
export function extraWords(permissions, type = 'org') {
  const held = new Set(permissions);
  const said = new Set(actionsOf(held, type).flatMap((key) => byKey.get(key).perms));
  // What is given on a recorder includes managing it, though that is a right of its site.
  const works = (level) => LEVELS.indexOf(level === 'site' ? 'recorder' : level) >= LEVELS.indexOf(type);
  return Object.entries(RIGHTS).flatMap(([level, words]) => (works(level) ? Object.entries(words) : []))
    .filter(([p]) => held.has(p) && !said.has(p)).map(([, words]) => words);
}

/**
 * Why an action cannot be given, or ''. Its first permission decides; the others are left out when they
 * cannot be given (permissionsOf).
 * @param {object} action @param {{ entitled: ReadonlySet<string>|null, mine: ReadonlySet<string>|null }} can  null: not known, the server decides
 */
export function whyNot(action, { entitled, mine }) {
  if (entitled && !entitled.has(action.perms[0])) return 'Not in your plan';
  return mine && !mine.has(action.perms[0]) ? 'You don\'t have this yourself' : '';
}

/** The permissions of some actions, sorted, without those the plan or the giver lacks. @returns {string[]} */
export function permissionsOf(keys, { entitled, mine }) {
  const all = keys.flatMap((k) => byKey.get(k)?.perms ?? []);
  return [...new Set(all)].filter((p) => (!entitled || entitled.has(p)) && (!mine || mine.has(p))).sort();
}

/** Ticking an action ticks what it needs; unticking one unticks what needs it. @returns {string[]} in the usual order */
export function toggleAction(keys, key, on) {
  const next = new Set(keys);
  if (on) {
    for (let a = byKey.get(key); a; a = byKey.get(a.needs)) next.add(a.key);
  } else {
    next.delete(key);
    ACTIONS.filter((a) => a.needs === key).forEach((a) => next.delete(a.key));
  }
  return ACTIONS.filter((a) => next.has(a.key)).map((a) => a.key);
}

/** "a, b and c". @param {string[]} list */
export const andList = (list) => (list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`);

/** "watch live, hear sound and move the camera"; '' for none. @param {string[]} keys */
export const actionWords = (keys) => andList(keys.map((k) => byKey.get(k)?.words).filter(Boolean));

/** The role with exactly these (sorted) permissions, as the server will look for it. */
export const exactRole = (roles, permissions) => roles.find((r) => r.permissions?.length === permissions.length
  && [...r.permissions].sort().every((p, i) => p === permissions[i])) ?? null;
