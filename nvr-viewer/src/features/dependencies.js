// Dependent switches change together (decision 2026-12-22). Turning a switch on also turns on every
// switch it requires, transitively; turning it off also turns off every switch that requires it. If
// something the change needs is blocked (a kill switch, platform-only, or the parent's ceiling), the
// whole change is refused: never half of it. Pure: the caller (the platform console, T4.3) passes the
// org's current switch values and writes the result as overrides.
//
// Limits may also have `requires`; their on/off flag cascades the same way and their value is untouched
// (a limit that resolves off counts as 0, see entitlements.js).

import { FEATURES, FEATURE_KEYS } from './catalogue.js';
import { reachable } from './graph.js';

/** @typedef {'killswitch'|'platformOnly'|'parent'} BlockReason */
/**
 * @typedef {Readonly<{ key: string, on: boolean, reason: 'required'|'dependent'|'repair', cause: string }>} AutoChange
 *   repair: the switch was already on without something it needs (cause), so it is turned off.
 */
/**
 * @typedef {Readonly<{ ok: true, key: string, on: boolean, next: Readonly<Record<string, boolean>>,
 *   changes: readonly AutoChange[], needsConfirmation: boolean }>
 *   | Readonly<{ ok: false, key: string, code: 'FEATURE_BLOCKED'|'REQUIRED_FEATURE_BLOCKED', blocker: string,
 *     blockedBy: BlockReason }>} ToggleResult
 *   needsConfirmation: other switches change too; the UI should list `changes` before saving.
 */

function known(key) {
  if (typeof key !== 'string' || !Object.hasOwn(FEATURES, key)) throw new Error(`unknown feature: ${String(key)}`);
  return FEATURES[key];
}

/**
 * Everything `key` needs, transitively (nearest first).
 * @param {string} key
 * @returns {readonly string[]}
 */
export function requiresClosure(key) {
  known(key);
  return Object.freeze(reachable(key, (k) => FEATURES[k].requires));
}

/**
 * Everything that needs `key`, transitively (nearest first).
 * @param {string} key
 * @returns {readonly string[]}
 */
export function dependentsOf(key) {
  known(key);
  return Object.freeze(reachable(key, (k) => FEATURES[k].requiredBy));
}

/**
 * What the admin screen can say before the click.
 * @param {string} key
 * @returns {{ onAlsoTurnsOn: readonly string[], offAlsoTurnsOff: readonly string[] }}
 */
export function toggleEffects(key) {
  return { onAlsoTurnsOn: requiresClosure(key), offAlsoTurnsOff: dependentsOf(key) };
}

/**
 * The switches an org cannot turn on, and why: kill switches, platform-only features (for any org but the
 * platform org), and anything off in the parent's entitlements.
 * @param {{ orgKind: string, switchedOff?: Iterable<string>,
 *   parent?: import('./entitlements.js').Entitlements|null }} input
 * @returns {ReadonlyMap<string, BlockReason>}
 */
export function ceilingFor({ orgKind, switchedOff = [], parent = null }) {
  const off = new Set(switchedOff);
  const blocked = new Map();
  for (const key of FEATURE_KEYS) {
    if (off.has(key)) blocked.set(key, 'killswitch');
    else if (FEATURES[key].platformOnly && orgKind !== 'platform') blocked.set(key, 'platformOnly');
    else if (parent && !parent.get(key)?.enabled) blocked.set(key, 'parent');
  }
  return blocked;
}

function readState(current) {
  // A Map or a read-only map facade (entitlements), or a plain record.
  const get = typeof current?.get === 'function' ? (k) => current.get(k) : (k) => current?.[k];
  return Object.fromEntries(FEATURE_KEYS.map((k) => {
    const v = get(k);
    return [k, v === true || v?.enabled === true];
  }));
}

// Switches already on without something they need (saved before a requires link existed, or edited in
// the database) are turned off, in catalogue order, until nothing is left unmet.
function repairUnmet(next) {
  const repairs = [];
  let changed = true;
  while (changed) {
    changed = false;
    for (const k of FEATURE_KEYS) {
      const missing = next[k] ? FEATURES[k].requires.find((r) => !next[r]) : undefined;
      if (missing === undefined) continue;
      next[k] = false;
      repairs.push(Object.freeze({ key: k, on: false, reason: 'repair', cause: missing }));
      changed = true;
    }
  }
  return repairs;
}

/**
 * Plan a switch change with its cascade.
 * @param {{ current: ReadonlyMap<string, boolean|{ enabled: boolean }> | Readonly<Record<string, boolean>>,
 *   key: string, on: boolean, ceiling: ReadonlyMap<string, BlockReason> }} input  ceiling: from ceilingFor();
 *   required, so a caller cannot forget the kill switches and the parent by leaving it out.
 * @returns {ToggleResult}
 */
export function planToggle({ current, key, on, ceiling }) {
  known(key);
  if (typeof on !== 'boolean') throw new TypeError('planToggle: on must be a boolean');
  if (typeof ceiling?.has !== 'function' || typeof ceiling.get !== 'function') {
    throw new TypeError('planToggle: a ceiling is required (see ceilingFor)');
  }
  const state = readState(current);
  const cascade = on ? requiresClosure(key) : dependentsOf(key);

  if (on) {
    const blocker = [key, ...cascade].find((k) => ceiling.has(k));
    if (blocker) {
      return Object.freeze({ ok: false, key, code: blocker === key ? 'FEATURE_BLOCKED' : 'REQUIRED_FEATURE_BLOCKED',
        blocker, blockedBy: ceiling.get(blocker) });
    }
  }

  const reason = on ? 'required' : 'dependent';
  const changes = cascade.filter((k) => state[k] !== on)
    .map((k) => Object.freeze({ key: k, on, reason, cause: key }));
  const next = { ...state, [key]: on };
  for (const k of cascade) next[k] = on;
  changes.push(...repairUnmet(next));
  return Object.freeze({
    ok: true, key, on, next: Object.freeze(next), changes: Object.freeze(changes), needsConfirmation: changes.length > 0,
  });
}
