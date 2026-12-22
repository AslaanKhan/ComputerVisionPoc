/**
 * Keeps this browser's remembered wall per organisation (spec §13, multi-tenant): the wall, the camera
 * list, paused cameras and pop-out windows name recorders and cameras, so each org keeps its own.
 * With sign-in off there is no scope and the keys are exactly as before.
 */
const SCOPE = /^[A-Za-z0-9_-]{1,64}$/;
let scope = '';

/** Called once the organisation is known (before the app reads its remembered state). @param {unknown} orgId */
export function setStorageScope(orgId) {
  scope = typeof orgId === 'string' && SCOPE.test(orgId) ? orgId : '';
}

/** The storage key for this organisation: "nvr-wall@<org id>", or the key as it is with no scope. */
export const scopedKey = (key) => (scope ? `${key}@${scope}` : key);
