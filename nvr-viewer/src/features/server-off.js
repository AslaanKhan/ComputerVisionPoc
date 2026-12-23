// Features this server does not run at all, whatever an org's plan says. Their permissions are not offered
// in the role editor (GET /api/permissions): a switch for something that cannot happen here only confuses.
// Today one: the AI lab, internal and local only (NVR_APP_LAB=1 on the lab server, never on a deployed one).

import { readLabSwitch } from '../config.js';

/**
 * @param {Record<string, string|undefined>} env
 * @returns {ReadonlySet<string>} feature keys
 */
export function serverOffFeatures(env) {
  return Object.freeze(new Set(readLabSwitch(env.NVR_APP_LAB) ? [] : ['ai.lab']));
}
