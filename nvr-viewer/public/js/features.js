/**
 * Which features this page may show, as the server says (/api/status). Every check of a feature
 * goes through featureOn(), so the source can change in one place: today the server's own
 * settings, later each organisation's feature switches (investigation/multi-tenant-plan.md §6a).
 *
 * Today there is one: the AI lab ("ai.lab", NVR_APP_LAB=1, on in the local lab server only). It is
 * internal and never shown to customers, so anything unknown, missing or failed counts as off.
 */

import { caps } from './caps.js';

export const FEATURE = Object.freeze({ AI_LAB: 'ai.lab' });

/**
 * The feature switches in a /api/status answer. Pure, for tests.
 * @param {unknown} status  the answer's data, or null when it could not be read
 * @returns {Readonly<Record<string, boolean>>}
 */
export function featuresFrom(status) {
  return Object.freeze({ [FEATURE.AI_LAB]: status?.lab?.enabled === true });
}

let loaded = null;

/**
 * Asks the server once; later calls share that answer. A failed ask counts as all off.
 * @param {() => Promise<unknown>} [readStatus]  defaults to GET api/status
 * @returns {Promise<Readonly<Record<string, boolean>>>}
 */
export function loadFeatures(readStatus = defaultStatus) {
  loaded ??= Promise.resolve().then(readStatus).then(featuresFrom, () => featuresFrom(null));
  return loaded;
}

/**
 * On when the server has it on and, for a signed-in person, the org's plan has it too (caps.js;
 * with sign-in off there is no plan, so only the server's setting counts, as before).
 * @param {string} name  e.g. FEATURE.AI_LAB @returns {Promise<boolean>}
 */
export async function featureOn(name) {
  return (await loadFeatures())[name] === true && caps.feature(name);
}

async function defaultStatus() {
  const { api } = await import('./api.js');
  return api.status();
}

/** Forgets the answer (tests only). */
export function resetFeatures() {
  loaded = null;
}
