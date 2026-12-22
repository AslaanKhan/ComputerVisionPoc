// THE list of permissions (spec §7.1 org permissions, §7.2 platform permissions). The database table
// app.permissions is seeded from here (T1.5); the code is the source of truth.
//
// Flags: W = a write (refused in a read-only support session), S = sensitive (needs a sign-in within the
// last 10 minutes: step-up). `feature` is the feature key the permission needs (null: a management action
// with no feature behind it).

/** @typedef {'org'|'site'|'recorder'|'camera'} ResourceLevel */
/**
 * @typedef {Readonly<{
 *   key: string, scope: 'org'|'platform', level: ResourceLevel, feature: string|null,
 *   isWrite: boolean, isSensitive: boolean, description: string,
 * }>} Permission
 */

/** @type {readonly ResourceLevel[]} */
export const RESOURCE_LEVELS = Object.freeze(['org', 'site', 'recorder', 'camera']);

// [key, level, feature, flags, description]
const ORG_ROWS = [
  ['recorders.read', 'recorder', null, '', 'See the recorder in lists, its status and overview'],
  ['live.view', 'camera', 'live.view', '', 'Watch live (sub stream), snapshot, live problems'],
  ['live.hd', 'camera', 'live.hd', '', 'Watch the main stream'],
  ['live.lowLatency', 'camera', 'live.lowLatency', '', 'Low-latency live video (WebRTC)'],
  ['live.audio', 'camera', 'live.audio', '', 'Hear sound'],
  ['ptz.control', 'camera', 'live.ptz', 'W', 'Move and zoom the camera'],
  ['talk.use', 'camera', 'live.talk', 'W', 'Two-way talk'],
  ['clips.record', 'camera', 'live.clips', 'W', 'Record a clip from live'],
  ['playback.view', 'camera', 'recordings.playback', '', 'Recordings, calendar, playback'],
  ['previews.view', 'camera', 'recordings.previews', '', 'Timeline pictures'],
  ['events.view', 'recorder', 'recordings.events', '', 'The recorder event log (camera entries filtered)'],
  ['exports.create', 'camera', 'recordings.export', 'W', 'Save a recording as MP4'],
  ['exports.read', 'camera', 'recordings.export', '', 'List, see and play saved videos'],
  ['exports.download', 'camera', 'recordings.export', '', 'Download a saved video'],
  ['exports.manage', 'org', 'recordings.export', 'W', 'Stop or delete anyone\'s saved videos'],
  ['evidence.create', 'camera', 'recordings.evidence', 'W', 'Make an evidence pack'],
  ['evidence.read', 'camera', 'recordings.evidence', '', 'List and see evidence packs'],
  ['evidence.download', 'camera', 'recordings.evidence', '', 'Download an evidence pack'],
  ['evidence.manage', 'org', 'recordings.evidence', 'W', 'Delete evidence packs'],
  ['bookmarks.read', 'camera', 'recordings.bookmarks', '', 'See bookmarks'],
  ['bookmarks.write', 'camera', 'recordings.bookmarks', 'W', 'Add bookmarks; edit or delete one\'s own'],
  ['bookmarks.manage', 'org', 'recordings.bookmarks', 'W', 'Edit or delete anyone\'s bookmarks'],
  ['health.view', 'recorder', 'health.recorder', '', 'Recorder health and disks'],
  ['settings.read', 'recorder', 'settings.read', '', 'Read settings, changes and backups'],
  ['settings.write', 'recorder', 'settings.write', 'W', 'Change settings, undo'],
  ['settings.backup', 'recorder', 'settings.backup', 'W', 'Take a settings backup'],
  ['settings.restore', 'recorder', 'settings.backup', 'WS', 'Restore a settings backup'],
  ['alerts.view', 'recorder', 'alerts.live', '', 'Live alerts'],
  ['alerts.manage', 'recorder', 'alerts.live', 'W', 'Turn alerts on or off, triggers'],
  ['views.read', 'org', 'live.views', '', 'See shared views and tours'],
  ['views.manage', 'org', 'live.views', 'W', 'Change shared views'],
  ['tours.manage', 'org', 'live.tours', 'W', 'Change shared tours'],
  ['recorders.manage', 'site', null, 'W', 'Add, edit and remove recorders in the site'],
  ['recorders.approveCertificate', 'recorder', 'recorders.autoConnect', 'WS',
    'Approve or forget a CP Plus certificate'],
  ['recorders.reconnect', 'recorder', 'tools.reconnect', 'W', 'Reconnect a recorder'],
  ['sites.manage', 'org', 'org.sites', 'W', 'Create, rename and delete sites'],
  ['members.read', 'org', null, '', 'See the member list'],
  ['members.manage', 'org', 'members.invite', 'W', 'Invite, remove, change roles'],
  ['groups.manage', 'org', 'members.groups', 'W', 'Groups and their members'],
  ['roles.manage', 'org', 'roles.custom', 'W', 'Custom roles'],
  ['grants.manage', 'org', 'sharing.grants', 'W', 'Grants inside the org'],
  ['grants.crossOrg', 'org', 'sharing.crossOrg', 'W', 'Grants to outside users and orgs'],
  ['shareLinks.manage', 'org', 'sharing.guestLinks', 'W', 'Guest links'],
  ['audit.read', 'org', 'audit.log', '', 'The org audit log'],
  ['apiKeys.manage', 'org', 'api.keys', 'WS', 'API keys'],
  ['org.settings', 'org', null, 'WS', 'The org name and security settings'],
  ['support.approve', 'org', 'support.approvalRequired', 'W',
    'Approve or deny support access requests, end support sessions'],
  ['customers.manage', 'org', 'integrator.customers', 'W', 'Create and manage customer orgs'],
  ['billing.manage', 'org', null, 'WS', 'Billing'],
  ['org.owner', 'org', null, 'WS', 'Transfer ownership, delete the org'],
  ['lab.use', 'org', 'ai.lab', '', 'The AI lab'],
];

// Platform permissions are held only through platform_staff, never in a customer org's role.
// §7.2 gives only the S column; W marks the ones that change something.
const PLATFORM_ROWS = [
  ['platform.orgs.read', '', 'List and search orgs, see plans, usage and health'],
  ['platform.orgs.manage', 'WS', 'Create, suspend and restore orgs; change plans; move an org under an integrator'],
  ['platform.orgs.delete', 'WS', 'Delete an org (30-day grace, then crypto-shred)'],
  ['platform.orgs.enter', '', 'Enter an organisation as oneself'],
  ['platform.impersonate', 'S', 'View as a user, read-only'],
  ['platform.impersonate.write', 'WS', 'Elevate an impersonation to writes'],
  ['platform.orgs.enter.write', 'WS', 'Elevate an "enter" session to writes (step-up and a reason)'],
  ['platform.features.manage', 'WS', 'Plans and per-org overrides'],
  ['platform.killSwitch', 'WS', 'Global kill switches'],
  ['platform.staff.manage', 'WS', 'Staff, their platform roles and org lists'],
  ['platform.audit.read', '', 'The platform audit log'],
  ['platform.billing', '', 'Billing data'],
  ['platform.diagnostics', '', 'Logs, diagnostics, live-stats across orgs, the RPC console'],
  ['platform.breakGlass', 'WS', 'Break-glass entry into an org that requires approval'],
];

/** @returns {Permission} */
function permission(key, scope, level, feature, flags, description) {
  return Object.freeze({
    key, scope, level, feature, isWrite: flags.includes('W'), isSensitive: flags.includes('S'), description,
  });
}

const orgPerms = ORG_ROWS.map(([key, level, feature, flags, description]) =>
  permission(key, 'org', level, feature, flags, description));
const platformPerms = PLATFORM_ROWS.map(([key, flags, description]) =>
  permission(key, 'platform', 'org', null, flags, description));

/** @type {Readonly<Record<string, Permission>>} */
export const PERMISSIONS = Object.freeze(Object.fromEntries(
  [...orgPerms, ...platformPerms].map((p) => [p.key, p]),
));

/** @type {readonly string[]} */
export const ORG_PERMISSION_KEYS = Object.freeze(orgPerms.map((p) => p.key));
/** @type {readonly string[]} */
export const PLATFORM_PERMISSION_KEYS = Object.freeze(platformPerms.map((p) => p.key));
/** @type {readonly string[]} */
export const PERMISSION_KEYS = Object.freeze([...ORG_PERMISSION_KEYS, ...PLATFORM_PERMISSION_KEYS]);

/**
 * The permission entry, or a throw: asking for an unknown permission is a programming error.
 * @param {string} key
 * @returns {Permission}
 */
export function getPermission(key) {
  if (typeof key === 'string' && Object.hasOwn(PERMISSIONS, key)) return PERMISSIONS[key];
  throw new Error(`unknown permission: ${String(key)}`);
}
