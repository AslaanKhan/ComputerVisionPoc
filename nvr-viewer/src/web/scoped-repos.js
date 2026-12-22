// The Postgres repositories as the app's handlers and services use them (user-management spec §4.2, §5.2):
// one object per repository with the JSON repository's method names, each call bound to the scope of the
// request it runs for (request-scope.js, set by access.js) with the write org's entitlements.
//
// Outside a request (the previews scheduler, the ISUP key sync, live alerts, the media proxy's stream
// check until T3.9 gives the upgrade its own principal) the recorders can still be read: list() and get()
// then come from the system read of every org's recorders (allForScheduler), cached for a few seconds.
// Outside a request, only the bookkeeping in BACKGROUND_WRITES is written, through the root's narrow system
// method (device-lookup), into the org that owns the recorder: a certificate waiting for approval (Auto
// Connect) and the cameras a recorder listed. Anything else refuses to be used there.
import { currentScope } from './request-scope.js';

/** How long the system list of recorders is reused outside a request. */
export const BACKGROUND_TTL_MS = 5_000;

/** repository -> method -> the root's system method that does it with no request. */
export const BACKGROUND_WRITES = Object.freeze({
  recorders: Object.freeze({ noteWaitingCertificate: 'noteWaitingForDevice' }),
  cameras: Object.freeze({ seen: 'seenForDevice' }),
});

/** Thrown when a repository is used where no request scope exists. */
export class NoScopeError extends Error {
  constructor(name, method) {
    super(`${name}.${method} needs a request scope`);
    this.name = 'NoScopeError';
    this.code = 'NO_SCOPE';
  }
}

/** The recorders' system reads, shared by every caller outside a request. */
function backgroundRecorders(root, now) {
  let cached = null;
  const list = async () => {
    if (cached && now() - cached.at < BACKGROUND_TTL_MS) return cached.items;
    const items = await root.allForScheduler();
    cached = { at: now(), items };
    return items;
  };
  return Object.freeze({
    list,
    get: async (id) => (await list()).find((r) => r.id === id) ?? null,
    forget: () => { cached = null; },
  });
}

/**
 * One repository, its methods bound to the current request's scope.
 * @param {string} name @param {{ forScope: Function }} root @param {readonly string[]} methods
 * @param {ReturnType<typeof backgroundRecorders>|null} background
 */
function scoped(name, root, methods, background) {
  const bound = () => {
    const current = currentScope();
    return current ? root.forScope(current.scope, { entitlements: current.entitlements ?? undefined }) : null;
  };
  const entries = methods.map((method) => [method, (...args) => {
    const repo = bound();
    if (repo) {
      const out = repo[method](...args);
      if (background && !['list', 'get'].includes(method)) background.forget();
      return out;
    }
    if (background && (method === 'list' || method === 'get')) return background[method](...args);
    const system = BACKGROUND_WRITES[name]?.[method];
    if (system && typeof root[system] === 'function') return root[system](...args);
    throw new NoScopeError(name, method);
  }]);
  return Object.fromEntries(entries);
}

/**
 * @param {Record<string, any>} roots  createPgRepositories()
 * @param {Readonly<Record<string, readonly string[]>>} methods  REPOSITORY_METHODS (without forScope)
 * @param {{ now?: () => number }} [opts]
 * @returns {Record<string, any>} the same names; recorders also keep the root's system methods
 */
export function scopedRepositories(roots, methods, { now = Date.now } = {}) {
  const out = {};
  for (const [name, root] of Object.entries(roots)) {
    if (typeof root?.forScope !== 'function') { out[name] = root; continue; }
    const own = (methods[name] ?? []).filter((m) => m !== 'forScope' && typeof root[m] !== 'function');
    const background = name === 'recorders' ? backgroundRecorders(root, now) : null;
    const rootMethods = Object.fromEntries(Object.entries(root).filter(([k, v]) => k !== 'forScope' && typeof v === 'function'));
    out[name] = Object.freeze({ ...rootMethods, ...scoped(name, root, own, background) });
  }
  return Object.freeze(out);
}
