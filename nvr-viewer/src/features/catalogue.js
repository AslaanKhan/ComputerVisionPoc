// THE list of feature keys (spec §6.2). Every capability is a switch, and some carry a limit. Plans
// (plans.js) are named presets of these; an org's entitlements (entitlements.js) are its plan plus
// per-org overrides, under the platform kill switches and its parent's ceiling.
//
// `platformOnly`: only the platform org may have it on (internal tools, the AI lab).
// `requires`: feature keys that must be on as well; `requiredBy`: the features that require this one
// (both direct). Turning a switch on turns on what it requires, and turning it off turns off what
// requires it (dependencies.js). The graph is checked when this module loads: every key exists, no cycles.

import { ownValue } from '../policy/frozen.js';
import { assertRequiresGraph } from './graph.js';

/** @typedef {'count'|'gb'|'minutes'|'days'} LimitUnit */
/**
 * @typedef {Readonly<{
 *   key: string, kind: 'switch'|'limit', category: string, name: string, description: string,
 *   platformOnly: boolean, requires: readonly string[], requiredBy: readonly string[], unit: LimitUnit|null,
 * }>} Feature
 */

/** @type {readonly LimitUnit[]} */
export const LIMIT_UNITS = Object.freeze(['count', 'gb', 'minutes', 'days']);

// [key, name, description, options]
const SWITCHES = {
  live: [
    ['live.view', 'Live video', 'Watch cameras live (sub streams), snapshots'],
    ['live.hd', 'HD live video', 'Main streams in live video and snapshots'],
    ['live.lowLatency', 'Low-latency live', 'WebRTC live video'],
    ['live.audio', 'Live sound', 'Sound in live video'],
    ['live.ptz', 'Move and zoom', 'Pan, tilt and zoom cameras'],
    ['live.talk', 'Two-way talk', 'Talk through the camera speaker'],
    ['live.views', 'Saved views', 'Saved camera layouts'],
    ['live.customLayouts', 'Custom layouts', 'Draw your own layout shapes', { requires: ['live.views'] }],
    ['live.tours', 'Tours', 'Views that cycle by themselves'],
    ['live.wall', 'Video wall', 'Full-screen wall mode'],
    ['live.popout', 'Pop-out windows', 'Open a camera in its own window'],
    ['live.replay', 'Instant replay', 'Replay the last moments on a tile'],
    ['live.clips', 'Clips from live', 'Record a clip from live video'],
    ['live.shareQr', 'QR links', 'Show a QR code that opens a camera'],
  ],
  recordings: [
    ['recordings.playback', 'Playback', 'Recordings, calendar and playback'],
    ['recordings.sync', 'Synced playback', 'Play several cameras in step'],
    ['recordings.previews', 'Timeline pictures', 'Preview pictures along the timeline'],
    ['recordings.events', 'Event log', 'The recorder event log'],
    ['recordings.export', 'Save videos', 'Save recordings as MP4 files'],
    ['recordings.evidence', 'Evidence packs', 'Signed evidence packs', { requires: ['recordings.export'] }],
    ['recordings.bookmarks', 'Bookmarks', 'Bookmarks on recordings'],
  ],
  recorders: [
    ['recorders.direct', 'Recorders by address', 'Add a recorder by its address'],
    ['recorders.autoConnect', 'CP Plus Auto Connect', 'CP Plus recorders over Auto Connect'],
    ['recorders.isup', 'Hikvision ISUP', 'Hikvision recorders over ISUP'],
    ['recorders.qrScan', 'Add by QR code', 'Add a recorder by scanning its QR code'],
    ['org.sites', 'Sites', 'More than one site'],
    ['health.recorder', 'Recorder health', 'Health and disks of each recorder'],
    ['health.fleet', 'Fleet health', 'Health across all recorders'],
    ['tools.reconnect', 'Reconnect', 'Reconnect a recorder from the app'],
  ],
  settings: [
    ['settings.read', 'Read settings', 'See recorder and camera settings'],
    ['settings.write', 'Change settings', 'Change recorder and camera settings, undo'],
    ['settings.writeCpplus', 'Change CP Plus settings', 'Settings writes on CP Plus recorders',
      { requires: ['settings.write'] }],
    ['settings.backup', 'Settings backups', 'Back up and restore settings'],
    ['alerts.live', 'Live alerts', 'Alerts from recorders as they happen'],
  ],
  admin: [
    ['members.invite', 'Members', 'Invite and manage members'],
    ['members.groups', 'Groups', 'Groups of members'],
    ['roles.custom', 'Custom roles', 'Make your own roles'],
    ['sharing.grants', 'Sharing', 'Share sites, recorders or cameras with people'],
    ['sharing.schedules', 'Scheduled sharing', 'Shares that start, end or follow a weekly schedule',
      { requires: ['sharing.grants'] }],
    ['sharing.ipAllowlist', 'IP allow lists', 'Limit access to chosen networks'],
    ['sharing.crossOrg', 'Share outside', 'Share with people or orgs outside your org',
      { requires: ['sharing.grants'] }],
    ['sharing.guestLinks', 'Guest links', 'Links that open without an account'],
    ['audit.log', 'Audit log', 'Who did what, and when'],
    ['audit.export', 'Audit export', 'Download the audit log as CSV', { requires: ['audit.log'] }],
    ['security.require2fa', 'Require 2FA', 'Everyone must use two-factor sign-in'],
    ['security.sso', 'Single sign-on', 'Google and Microsoft sign-in enforced'],
    ['support.approvalRequired', 'Support approval', 'Support access needs our approval'],
    ['api.keys', 'API keys', 'Machine access with API keys'],
    ['api.webhooks', 'Webhooks', 'Event webhooks'],
    ['integrator.customers', 'Customer orgs', 'Create and manage customer orgs'],
    ['integrator.transfer', 'Recorder transfer', 'Hand a recorder to a customer org'],
    ['whiteLabel', 'Branding', 'Your own branding'],
    ['ai.lab', 'AI lab', 'The AI lab', { platformOnly: true }],
  ],
  internal: [
    ['tools.rpcConsole', 'RPC console', 'Raw recorder commands', { platformOnly: true }],
    ['tools.diagnostics', 'Diagnostics', 'Logs, diagnostics and live stats of every org', { platformOnly: true }],
  ],
};

// [key, unit, name, description]
const LIMITS = [
  ['limit.recorders', 'count', 'Recorders', 'Recorders in the org'],
  ['limit.cameras', 'count', 'Cameras', 'Cameras present on the org\'s recorders'],
  ['limit.members', 'count', 'Members', 'Active members plus pending invitations'],
  ['limit.concurrentStreams', 'count', 'Open streams', 'Live and playback streams open at once'],
  ['limit.storageGb', 'gb', 'Storage', 'Saved videos and evidence packs'],
  ['limit.exportMinutesMonth', 'minutes', 'Export minutes', 'Minutes of video saved each month'],
  ['limit.playbackDays', 'days', 'Playback days', 'How far back playback, events and previews go'],
  ['limit.views', 'count', 'Views', 'Shared and personal views'],
  ['limit.guestLinks', 'count', 'Guest links', 'Active guest links'],
  ['limit.guestLinkDays', 'days', 'Guest link life', 'Longest guest link life'],
  ['limit.apiKeys', 'count', 'API keys', 'Active API keys'],
  ['limit.customerOrgs', 'count', 'Customer orgs', 'Customer orgs under an integrator'],
  ['audit.retentionDays', 'days', 'Audit retention', 'Days audit records are kept'],
];

function feature(key, kind, category, name, description, { platformOnly = false, requires = [], unit = null } = {}) {
  return { key, kind, category, name, description, platformOnly, requires: Object.freeze([...requires]), unit };
}

const rows = [
  ...Object.entries(SWITCHES).flatMap(([category, list]) =>
    list.map(([key, name, description, opts]) => feature(key, 'switch', category, name, description, opts))),
  ...LIMITS.map(([key, unit, name, description]) => feature(key, 'limit', 'limits', name, description, { unit })),
];
assertRequiresGraph(Object.fromEntries(rows.map((f) => [f.key, f])));

/** @type {Feature[]} */
const all = rows.map((f) => Object.freeze({
  ...f, requiredBy: Object.freeze(rows.filter((d) => d.requires.includes(f.key)).map((d) => d.key)),
}));

/** @type {Readonly<Record<string, Feature>>} */
export const FEATURES = Object.freeze(Object.fromEntries(all.map((f) => [f.key, f])));
/** @type {readonly string[]} */
export const FEATURE_KEYS = Object.freeze(all.map((f) => f.key));

/**
 * @param {string} key
 * @returns {Feature | null}
 */
export function getFeature(key) {
  return ownValue(FEATURES, key);
}
