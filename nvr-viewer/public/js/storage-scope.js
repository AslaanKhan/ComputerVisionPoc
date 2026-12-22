/**
 * Keeps this browser's remembered wall per organisation (spec §13, multi-tenant): the wall, the camera
 * list, paused cameras and pop-out windows name recorders and cameras, so each org keeps its own.
 * With sign-in off there is no scope and the keys are exactly as before.
 *
 * A wall built before keys were kept per organisation is not lost: the first time a scope is set in
 * this browser, each old key is copied into that organisation (the person's first or default one),
 * unless it already has its own. That happens once; the old keys are left as they are, so the page
 * with sign-in off still finds them.
 */
const SCOPE = /^[A-Za-z0-9_-]{1,64}$/;
/** The keys that are kept per organisation (prefs.js, popout/popouts.js). */
export const SCOPED_KEYS = Object.freeze(['nvr-wall', 'nvr-rail', 'nvr-paused', 'nvr-popout-layout']);
/** Set once the old keys have been copied into an organisation: the id of that organisation. */
export const ADOPTED_KEY = 'nvr-wall-adopted';
let scope = '';

const storageOf = () => (typeof localStorage === 'undefined' ? null : localStorage);

/**
 * Copies the old unscoped keys into `orgId` once per browser; a key the org already has is kept.
 * @param {string} orgId @param {Storage|null} storage
 * @returns {string[]} the keys copied
 */
export function adoptOldWall(orgId, storage = storageOf()) {
  if (!storage || !orgId) return [];
  try {
    if (storage.getItem(ADOPTED_KEY) !== null) return [];
    const copied = SCOPED_KEYS.filter((key) => {
      const old = storage.getItem(key);
      if (old === null || storage.getItem(`${key}@${orgId}`) !== null) return false;
      storage.setItem(`${key}@${orgId}`, old);
      return true;
    });
    storage.setItem(ADOPTED_KEY, orgId);
    return copied;
  } catch {
    return []; // private mode or full storage: the wall starts empty, as it would anyway
  }
}

/** Called once the organisation is known (before the app reads its remembered state). @param {unknown} orgId */
export function setStorageScope(orgId) {
  scope = typeof orgId === 'string' && SCOPE.test(orgId) ? orgId : '';
  if (scope) adoptOldWall(scope);
}

/** The storage key for this organisation: "nvr-wall@<org id>", or the key as it is with no scope. */
export const scopedKey = (key) => (scope ? `${key}@${scope}` : key);
