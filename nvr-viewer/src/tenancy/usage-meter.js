// The metered limits of saved video (spec §6.3, T4.2) as the clip and evidence code uses them. bind()
// is called while a request is handled and keeps that request's scope and its write org's entitlements,
// so the counting done later (an export that ends minutes after its request, a pack built from the queue)
// still goes to the org that asked. Each call is one tenant transaction on the counters (src/tenancy/usage.js).
//
// No meter (JSON mode) means unlimited, and so does a request with no write org: nothing is counted there.
// The legacy principal's plan (internal) is unlimited too, so its checks always pass.
import { addStorage, checkExportMinutes, checkStorage, recordExportMinutes, removeStorage } from './usage.js';

/**
 * @typedef {{
 *   beforeExport: (seconds: number) => Promise<unknown>,
 *   beforeStore: (bytes?: number) => Promise<unknown>,
 *   exportDone: (seconds: number) => Promise<void>,
 *   stored: (bytes: number) => Promise<void>,
 *   freed: (bytes: number) => Promise<void>,
 * }} BoundMeter  before*: throw TenancyError LIMIT_REACHED (409) when it does not fit
 * @typedef {{ bind: () => BoundMeter|null }} UsageMeter
 */

/**
 * @param {{ db: import('../db/tx.js').Db, current: () => (import('../web/request-scope.js').RequestScope|undefined),
 *   now?: () => number }} deps  current: the scope of the request being handled (request-scope.js currentScope)
 * @returns {UsageMeter}
 */
export function createUsageMeter({ db, current, now = Date.now }) {
  if (!db?.tenant || typeof current !== 'function') throw new TypeError('the usage meter needs db and current');
  return Object.freeze({
    bind() {
      const here = current();
      const orgId = here?.scope?.writeOrgId;
      if (!orgId) return null;
      const { scope, entitlements } = here;
      const tx = (fn) => db.tenant(scope, fn);
      const whole = (n) => (Number.isFinite(n) && n > 0 ? n : 0);
      return Object.freeze({
        beforeExport: (seconds) => tx((q) => checkExportMinutes(q, { orgId, entitlements, seconds: whole(seconds), now: now() })),
        // A size not known yet still needs one byte to fit: a full storage refuses.
        beforeStore: (bytes = 0) => tx((q) => checkStorage(q, { orgId, entitlements, bytes: Math.max(1, whole(bytes)) })),
        exportDone: (seconds) => tx((q) => recordExportMinutes(q, { orgId, seconds: whole(seconds), now: now() })),
        stored: (bytes) => tx((q) => addStorage(q, { orgId, bytes: whole(bytes) })),
        freed: (bytes) => tx((q) => removeStorage(q, { orgId, bytes: whole(bytes) })),
      });
    },
  });
}
