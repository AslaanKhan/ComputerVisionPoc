/**
 * The roles editor's grouping of permissions (spec §13: Live, Recordings, Recorders, Settings,
 * Sharing, Administration) and what each switch may do. The catalogue itself comes from the server
 * (GET /api/permissions); a key not listed here goes under "Other", so a new permission still shows.
 */

export const CATEGORIES = Object.freeze([
  ['Live', ['live.view', 'live.hd', 'live.lowLatency', 'live.audio', 'ptz.control', 'talk.use', 'clips.record',
    'views.read', 'views.manage', 'tours.manage']],
  ['Recordings', ['playback.view', 'previews.view', 'events.view', 'exports.create', 'exports.read', 'exports.download',
    'exports.manage', 'evidence.create', 'evidence.read', 'evidence.download', 'evidence.manage', 'bookmarks.read',
    'bookmarks.write', 'bookmarks.manage']],
  ['Recorders', ['recorders.read', 'recorders.manage', 'recorders.approveCertificate', 'recorders.reconnect', 'health.view',
    'sites.manage']],
  ['Settings', ['settings.read', 'settings.write', 'settings.backup', 'settings.restore', 'alerts.view', 'alerts.manage']],
  ['Sharing', ['grants.manage', 'grants.crossOrg', 'shareLinks.manage']],
  ['Administration', ['members.read', 'members.manage', 'groups.manage', 'roles.manage', 'audit.read', 'apiKeys.manage',
    'org.settings', 'support.approve', 'customers.manage', 'billing.manage', 'org.owner', 'lab.use']],
]);

export const NOT_IN_PLAN = 'Not in your plan';
export const NOT_YOURS = 'You don\'t have this yourself';

/**
 * The catalogue in categories, in the order above; platform permissions are left out.
 * @param {{ key: string }[]} catalogue
 * @returns {{ name: string, items: object[] }[]}
 */
export function groupPermissions(catalogue) {
  const byKey = new Map(catalogue.filter((p) => !String(p.key).startsWith('platform.')).map((p) => [p.key, p]));
  const groups = CATEGORIES.map(([name, keys]) => ({ name, items: keys.filter((k) => byKey.has(k)).map((k) => byKey.get(k)) }));
  const listed = new Set(CATEGORIES.flatMap(([, keys]) => keys));
  const other = [...byKey.values()].filter((p) => !listed.has(p.key));
  return [...groups, { name: 'Other', items: other }].filter((g) => g.items.length);
}

/**
 * Whether a switch can be changed, and why not (§7.3: never give what you don't hold; a custom role
 * never holds what the plan lacks).
 * @param {{ key: string, entitled?: boolean }} perm
 * @param {{ readOnly: boolean, mine: Set<string>|null }} ctx  mine: null when unknown (the server decides)
 * @returns {{ disabled: boolean, reason: string }}
 */
export function switchState(perm, { readOnly, mine }) {
  if (perm.entitled === false) return { disabled: true, reason: NOT_IN_PLAN };
  if (mine && !mine.has(perm.key)) return { disabled: true, reason: NOT_YOURS };
  return { disabled: readOnly, reason: '' };
}

/**
 * The permissions a copy of a role starts with: only those that could be given here.
 * @param {string[]} permissions @param {{ key: string, entitled?: boolean }[]} catalogue @param {Set<string>|null} mine
 */
export function copyablePermissions(permissions, catalogue, mine) {
  const entitled = new Set(catalogue.filter((p) => p.entitled !== false).map((p) => p.key));
  return permissions.filter((k) => entitled.has(k) && (!mine || mine.has(k)));
}
