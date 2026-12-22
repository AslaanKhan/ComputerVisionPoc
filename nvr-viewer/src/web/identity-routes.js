// Every identity route (user-management spec §12.1), mounted by app.js only with NVR_APP_AUTH=required.
import { authRoutes } from './auth-routes.js';
import { meRoutes } from './me-routes.js';
import { authMfaRoutes } from './auth-mfa-routes.js';
import { stepUpRoutes } from './step-up-routes.js';

/**
 * @typedef {import('./auth-routes.js').AuthRouteDeps & import('./me-routes.js').MeRouteDeps & Partial<import('./auth-mfa-routes.js').MfaRouteDeps> & {
 *   totpForPasskey?: boolean, extraRoutes?: import('./http-utils.js').Route[] }} Identity
 *   extraRoutes: routes of other identity parts (passkeys, recovery) wired by the composition root
 */

/**
 * @param {Identity} identity
 * @returns {import('./http-utils.js').Route[]}
 */
export function identityRoutes(identity) {
  const mfa = identity.mfa ? authMfaRoutes(/** @type {any} */ (identity)) : [];
  const stepUp = identity.stepUp ? stepUpRoutes(/** @type {any} */ (identity)) : [];
  return [...authRoutes(identity), ...meRoutes(identity), ...mfa, ...stepUp, ...(identity.extraRoutes ?? [])];
}
