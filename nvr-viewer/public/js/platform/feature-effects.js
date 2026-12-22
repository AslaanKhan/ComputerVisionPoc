/**
 * Dependent switches, worked out in the browser from the catalogue's `requires` and `requiredBy`
 * (spec §6.5), so a screen can say before the click: "Turning this on also turns on Saved views",
 * "Turning this off also turns off Custom layouts", or why a switch can't come on at all. The server
 * plans the same change again and refuses a save that wasn't confirmed (409 CONFIRMATION_REQUIRED).
 */

/** @typedef {{ key: string, kind: 'switch'|'limit', category: string, name: string, description?: string,
 *   platformOnly?: boolean, requires?: string[], requiredBy?: string[], unit?: string|null }} Feature */

/**
 * Everything reachable from `key` along `edge` ('requires' or 'requiredBy'), nearest first, once each.
 * @param {Map<string, Feature>} byKey @param {string} key @param {'requires'|'requiredBy'} edge
 * @returns {string[]}
 */
export function reachable(byKey, key, edge) {
  const seen = new Set([key]);
  const order = [];
  let frontier = [key];
  while (frontier.length) {
    const next = frontier.flatMap((k) => byKey.get(k)?.[edge] ?? []).filter((k) => !seen.has(k));
    next.forEach((k) => { if (!seen.has(k)) { seen.add(k); order.push(k); } });
    frontier = next;
  }
  return order;
}

/** Headings for the catalogue's categories (spec §6.2). */
export const CATEGORY_NAMES = Object.freeze({
  live: 'Live', recordings: 'Recordings', recorders: 'Recorders and health', settings: 'Settings and alerts',
  admin: 'Sharing, administration, security', internal: 'Platform-only tools', limits: 'Limits',
});

/** @param {Feature[]} features @returns {Map<string, Feature>} */
export const catalogueMap = (features) => new Map(features.map((f) => [f.key, f]));

/**
 * The switches that change with this one, given the current values.
 * @param {Map<string, Feature>} byKey @param {(key: string) => boolean} isOn @param {string} key @param {boolean} on
 * @returns {string[]} keys that flip along with `key`
 */
export function alsoChanges(byKey, isOn, key, on) {
  const cascade = reachable(byKey, key, on ? 'requires' : 'requiredBy');
  return cascade.filter((k) => isOn(k) !== on);
}

/** "A", "A and B", "A, B and C". @param {string[]} names */
export function listWords(names) {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** @param {Map<string, Feature>} byKey @param {string} key */
export const nameOf = (byKey, key) => byKey.get(key)?.name ?? key;

/**
 * "Turning this on also turns on Saved views." (or '' when nothing else changes)
 * @param {Map<string, Feature>} byKey @param {string[]} keys @param {boolean} on
 */
export function effectSentence(byKey, keys, on) {
  if (!keys.length) return '';
  const names = listWords(keys.map((k) => nameOf(byKey, k)));
  return on ? `Turning this on also turns on ${names}.` : `Turning this off also turns off ${names}.`;
}

/** What a feature needs, for a hint under a switch: "Needs Saved views." @param {Map<string, Feature>} byKey */
export function needsSentence(byKey, key) {
  const f = byKey.get(key);
  const parts = [];
  if (f?.requires?.length) parts.push(`Needs ${listWords(f.requires.map((k) => nameOf(byKey, k)))}.`);
  if (f?.requiredBy?.length) parts.push(`${listWords(f.requiredBy.map((k) => nameOf(byKey, k)))} ${f.requiredBy.length === 1 ? 'needs' : 'need'} this.`);
  return parts.join(' ');
}

const BLOCK_WORDS = {
  killswitch: (name) => `${name} is switched off for everyone by a kill switch.`,
  platformOnly: (name) => `${name} is only for the platform organisation.`,
  parent: (name) => `${name} is off for this organisation's integrator, so it can't be on here.`,
};

/**
 * Why a switch can't come on: itself or something it needs is blocked.
 * @param {Map<string, Feature>} byKey @param {string} key @param {string} blocker @param {string} blockedBy
 */
export function blockSentence(byKey, key, blocker, blockedBy) {
  const words = BLOCK_WORDS[blockedBy] ?? ((name) => `${name} can't be turned on here.`);
  const why = words(nameOf(byKey, blocker));
  return blocker === key ? why : `${nameOf(byKey, key)} needs ${nameOf(byKey, blocker)}. ${why}`;
}

/**
 * The first blocked key among `key` and what it needs, or null. `blockOf(k)` gives a block reason or null.
 * @param {Map<string, Feature>} byKey @param {string} key @param {(k: string) => string|null} blockOf
 * @returns {{ blocker: string, blockedBy: string } | null}
 */
export function firstBlock(byKey, key, blockOf) {
  const blocker = [key, ...reachable(byKey, key, 'requires')].find((k) => blockOf(k));
  return blocker ? { blocker, blockedBy: blockOf(blocker) } : null;
}

const SOURCE_WORDS = {
  plan: 'Plan', override: 'Override', killswitch: 'Kill switch', platformOnly: 'Platform only', parent: 'Integrator',
};

/** The "Source" column. @param {Map<string, Feature>} byKey @param {{ source: string, requires?: string }} effective */
export function sourceText(byKey, effective) {
  if (effective?.source === 'requires') return `Needs ${nameOf(byKey, effective.requires ?? '')}`;
  return SOURCE_WORDS[effective?.source] ?? effective?.source ?? '—';
}

const UNIT_WORDS = { gb: 'GB', minutes: 'min', days: 'days' };

/** A limit's value: "25", "Unlimited", "100 GB". @param {number|null} limit @param {string|null} unit */
export function limitText(limit, unit) {
  if (limit === null || limit === undefined) return 'Unlimited';
  return UNIT_WORDS[unit] ? `${limit} ${UNIT_WORDS[unit]}` : String(limit);
}

/** A cell's value: On / Off, or the limit. */
export function valueText(feature, value) {
  if (!value) return '—';
  if (feature?.kind === 'limit') return value.enabled === false ? 'Off' : limitText(value.limit, feature.unit);
  return value.enabled ? 'On' : 'Off';
}

/** Plain words for a refused feature change (409s of §6.5). @param {Map<string, Feature>} byKey */
export function featureErrorMessage(byKey, key, err) {
  if (err?.code === 'FEATURE_BLOCKED' || err?.code === 'REQUIRED_FEATURE_BLOCKED') {
    return blockSentence(byKey, key, err.details?.blocker ?? key, err.details?.blockedBy);
  }
  if (err?.code === 'ABOVE_PARENT') return 'That is more than the integrator\'s own plan has.';
  return err?.message || 'That didn\'t work. Try again.';
}
