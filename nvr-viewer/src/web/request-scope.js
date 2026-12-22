// The database scope of the request being handled (user-management spec §4.2, §9.1): access.js runs each
// handler inside runInScope(…), and the request-bound repositories (src/web/scoped-repos.js) read it with
// currentScope(), so a handler written for the JSON files needs no scope argument of its own. The write
// org's entitlements travel with it: a repository create checks its counted limits with them.
import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * @typedef {import('./context.js').DbScope} DbScope
 * @typedef {{ scope: DbScope, entitlements: import('../features/entitlements.js').Entitlements|null }} RequestScope
 */

const storage = new AsyncLocalStorage();

/**
 * @template T
 * @param {RequestScope} current @param {() => T} fn
 * @returns {T}
 */
export const runInScope = (current, fn) => storage.run(Object.freeze({ ...current }), fn);

/** @returns {RequestScope|undefined} the scope of the request this code runs for, if any */
export const currentScope = () => storage.getStore();
