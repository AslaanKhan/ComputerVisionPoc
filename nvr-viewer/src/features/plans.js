// Built-in plan presets (spec §6.2). A plan is only a named preset of switches and limits; each org can
// then be adjusted one switch at a time with overrides. The values are placeholders for the business to
// set (spec open question Q4); the mechanism does not depend on them.

import { FEATURES, FEATURE_KEYS } from './catalogue.js';
import { frozenMap, ownValue } from '../policy/frozen.js';
import { unmetRequires } from './graph.js';

/** @typedef {Readonly<{ enabled: boolean, limit: number|null }>} PlanValue  limit null = unlimited (limits only) */
/**
 * @typedef {Readonly<{ key: string, name: string, description: string, isBuiltin: boolean,
 *   features: ReadonlyMap<string, PlanValue> }>} Plan
 */

/** @type {readonly string[]} */
export const PLAN_KEYS = Object.freeze(['free', 'pro', 'business', 'integrator', 'enterprise', 'internal']);

const PLAN_INFO = {
  free: ['Free', 'Live view and playback for one recorder'],
  pro: ['Pro', 'Small sites: HD, sharing, saved videos'],
  business: ['Business', 'Several sites, settings, groups and audit'],
  integrator: ['Integrator', 'Installers who look after customer orgs'],
  enterprise: ['Enterprise', 'Large customers: single sign-on, approval for support access'],
  internal: ['Internal', 'Our own organisation (the platform org)'],
};

// Switches: one digit per plan, in PLAN_KEYS order (F P B I E X): 1 on, 0 off.
const SWITCHES = {
  'live.view': '111111', 'live.hd': '011111', 'live.lowLatency': '011111', 'live.audio': '111111',
  'live.ptz': '011111', 'live.talk': '011111', 'live.views': '111111', 'live.customLayouts': '011111',
  'live.tours': '011111', 'live.wall': '111111', 'live.popout': '011111', 'live.replay': '011111',
  'live.clips': '011111', 'live.shareQr': '111111',
  'recordings.playback': '111111', 'recordings.sync': '011111', 'recordings.previews': '011111',
  'recordings.events': '111111', 'recordings.export': '011111', 'recordings.evidence': '001111',
  'recordings.bookmarks': '111111',
  'recorders.direct': '111111', 'recorders.autoConnect': '111111', 'recorders.isup': '111111',
  'recorders.qrScan': '111111', 'org.sites': '001111', 'health.recorder': '111111', 'health.fleet': '001111',
  'tools.reconnect': '011111',
  'settings.read': '011111', 'settings.write': '001111', 'settings.writeCpplus': '000001',
  'settings.backup': '001111', 'alerts.live': '011111',
  'members.invite': '111111', 'members.groups': '001111', 'roles.custom': '001111', 'sharing.grants': '011111',
  'sharing.schedules': '001111', 'sharing.ipAllowlist': '000111', 'sharing.crossOrg': '011111',
  'sharing.guestLinks': '011111', 'audit.log': '001111', 'audit.export': '000111',
  'security.require2fa': '011111', 'security.sso': '000011', 'support.approvalRequired': '000010',
  'api.keys': '001111', 'api.webhooks': '000111', 'integrator.customers': '000100',
  'integrator.transfer': '000100', 'whiteLabel': '000110', 'ai.lab': '000001',
  'tools.rpcConsole': '000001', 'tools.diagnostics': '000001',
};

const INF = null;
// Limits: one value per plan, in PLAN_KEYS order; null = unlimited. Limits are always enabled.
const LIMITS = {
  'limit.recorders': [1, 4, 25, 25, INF, INF],
  'limit.cameras': [8, 32, 256, 256, INF, INF],
  'limit.members': [3, 10, 100, 100, INF, INF],
  'limit.concurrentStreams': [4, 16, 64, 64, 256, INF],
  'limit.storageGb': [1, 10, 100, 100, 1000, INF],
  'limit.exportMinutesMonth': [0, 120, 1200, 1200, INF, INF],
  'limit.playbackDays': [7, 30, 90, 90, INF, INF],
  'limit.views': [5, 50, 500, 500, INF, INF],
  'limit.guestLinks': [0, 10, 100, 100, INF, INF],
  'limit.guestLinkDays': [0, 7, 30, 30, 365, INF],
  'limit.apiKeys': [0, 0, 5, 20, 50, INF],
  'limit.customerOrgs': [0, 0, 0, 50, 0, 0],
  'audit.retentionDays': [30, 90, 365, 365, 730, 730],
};

for (const key of [...Object.keys(SWITCHES), ...Object.keys(LIMITS)]) {
  if (!Object.hasOwn(FEATURES, key)) throw new Error(`plan matrix names unknown feature ${key}`);
}

/** @returns {PlanValue} */
function planValue(featureKey, planIndex) {
  if (FEATURES[featureKey].kind === 'limit') {
    const limit = LIMITS[featureKey]?.[planIndex];
    if (limit === undefined) throw new Error(`plan matrix has no limit for ${featureKey}`);
    return Object.freeze({ enabled: true, limit });
  }
  const digit = SWITCHES[featureKey]?.[planIndex];
  if (digit !== '0' && digit !== '1') throw new Error(`plan matrix has no switch for ${featureKey}`);
  return Object.freeze({ enabled: digit === '1', limit: null });
}

/** @returns {Plan} */
function buildPlan(key, index) {
  const [name, description] = PLAN_INFO[key];
  const features = frozenMap(FEATURE_KEYS.map((fk) => [fk, planValue(fk, index)]));
  return Object.freeze({ key, name, description, isBuiltin: true, features });
}

/** @type {Readonly<Record<string, Plan>>} */
export const PLANS = Object.freeze(Object.fromEntries(PLAN_KEYS.map((key, i) => [key, buildPlan(key, i)])));

// A plan never has a switch on while something it requires is off.
for (const plan of Object.values(PLANS)) {
  const unmet = unmetRequires(plan.features, FEATURES);
  if (unmet.length > 0) throw new Error(`plan ${plan.key}: ${unmet.map(([k, r]) => `${k} needs ${r}`).join(', ')}`);
}

/**
 * @param {string} key
 * @returns {Plan | null}
 */
export function getPlan(key) {
  return ownValue(PLANS, key);
}
