// The routes the org mock gained with the integrator, API key, transfer and platform admin screens
// (spec §7, §10, §12.9), gathered in one place so mock-org-server.js needs one line for them.
// For UI tests only; nothing under public/ imports it.
import { platformAdminHandlers, platformAdminState } from './mock-platform-admin.js';
import { apiKeysHandlers, apiKeysState } from './mock-api-keys.js';
import { PERMISSIONS } from './mock-org-server.js';

/** The state these routes add. */
export const extraState = () => ({
  ...platformAdminState(),
  ...apiKeysState(),
});

/** The handlers, as [method, pattern, (match, body, init, query) => answer]. */
export const extraHandlers = (state) => [
  ...platformAdminHandlers(state),
  ...apiKeysHandlers(state, PERMISSIONS),
];
