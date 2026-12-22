// The metered limits of saved video (spec §6.3, T4.2) as the clip and evidence code uses them. bind()
// is called while a request is handled and keeps that request's scope and its write org's entitlements,
// so the counting done later (an export that ends minutes after its request, a pack built from the queue)
// still goes to the org that asked. Each check and count is one tenant transaction on the counters
// (src/tenancy/usage.js).
//
// A save takes its place up front (review M1): reserve() checks the export minutes and the storage next to
// what saves still running have reserved, and holds the place until the save ends. settle() then counts the
// real amount (and frees the place); release() frees it when nothing was kept. So saves started at the same
// moment cannot together go past the plan. The places are kept in memory, per database and org, like the
// saves themselves (ffmpeg jobs, the evidence queue): a restart ends those saves and their places with them,
// and nothing reserved is ever left in the counters. One lock per org orders the checks and the counting, so
// a check never sees a save twice (counted and still reserved) or not at all.
//
// No meter (JSON mode) means unlimited, and so does a request with no write org: nothing is counted there.
// The legacy principal's plan (internal) is unlimited too, so its checks always pass.
import { addStorage, checkExportMinutes, checkStorage, monthKey, recordExportMinutes, removeStorage, toMinutes } from './usage.js';

/**
 * What a second of saved video is expected to take before its real size is known: 4 Mbit/s, a 4 MP main
 * stream at a usual rate. A save is refused when this much does not fit; the real size is counted at the end.
 */
export const ESTIMATED_VIDEO_BYTES_PER_SEC = 512 * 1024;

/** @param {number} seconds @returns {number} the bytes `seconds` of saved video are expected to take */
export const estimatedVideoBytes = (seconds) => Math.ceil(Math.max(0, Number(seconds) || 0) * ESTIMATED_VIDEO_BYTES_PER_SEC);

/**
 * @typedef {{
 *   settle: (real?: { seconds?: number, bytes?: number }) => Promise<void>,
 *   release: () => void,
 * }} Reservation  settle: counts what was kept (an export's minutes in the month it was checked against, and
 *   its bytes), once; release: gives the place back when nothing was kept. Either ends the reservation.
 * @typedef {{
 *   reserve: (want: { seconds?: number, bytes?: number }) => Promise<Reservation>,
 *   freed: (bytes: number) => Promise<void>,
 * }} BoundMeter  reserve: throws TenancyError LIMIT_REACHED (409) when it does not fit. `seconds` (an export)
 *   checks the month's minutes too; `bytes` is the expected size, and a size not known still needs one byte
 * @typedef {{ bind: () => BoundMeter|null }} UsageMeter
 */

/** @typedef {{ month: string, minutes: number, bytes: number }} Place */

/** db -> the places taken and the locks, per org: one server's clip routes and evidence queue share them. */
const LEDGERS = new WeakMap();

function ledgerOf(db) {
  let ledger = LEDGERS.get(db);
  if (!ledger) {
    ledger = { places: new Map(), tails: new Map() };
    LEDGERS.set(db, ledger);
  }
  return ledger;
}

/** Runs fn once every earlier call for this org has finished. */
async function locked(ledger, orgId, fn) {
  const before = ledger.tails.get(orgId) ?? Promise.resolve();
  let done;
  const mine = new Promise((resolve) => { done = resolve; });
  const tail = before.then(() => mine);
  ledger.tails.set(orgId, tail);
  await before;
  try {
    return await fn();
  } finally {
    done();
    if (ledger.tails.get(orgId) === tail) ledger.tails.delete(orgId);
  }
}

/** @returns {Set<Place>} */
function placesOf(ledger, orgId) {
  let set = ledger.places.get(orgId);
  if (!set) {
    set = new Set();
    ledger.places.set(orgId, set);
  }
  return set;
}

function drop(ledger, orgId, place) {
  const set = ledger.places.get(orgId);
  set?.delete(place);
  if (set?.size === 0) ledger.places.delete(orgId);
}

const sum = (places, pick) => [...places].reduce((total, p) => total + pick(p), 0);
const whole = (n) => (Number.isFinite(n) && n > 0 ? n : 0);

/**
 * @param {{ db: import('../db/tx.js').Db, current: () => (import('../web/request-scope.js').RequestScope|undefined),
 *   now?: () => number }} deps  current: the scope of the request being handled (request-scope.js currentScope)
 * @returns {UsageMeter}
 */
export function createUsageMeter({ db, current, now = Date.now }) {
  if (!db?.tenant || typeof current !== 'function') throw new TypeError('the usage meter needs db and current');
  const ledger = ledgerOf(db);
  return Object.freeze({
    bind() {
      const here = current();
      const orgId = here?.scope?.writeOrgId;
      if (!orgId) return null;
      const { scope, entitlements } = here;
      const tx = (fn) => db.tenant(scope, fn);

      /** @param {Place} place @returns {Reservation} */
      function reservationOf(place) {
        let open = true;
        const end = () => {
          if (!open) return false;
          open = false;
          drop(ledger, orgId, place);
          return true;
        };
        return Object.freeze({
          release: () => { end(); },
          settle: ({ seconds = 0, bytes = 0 } = {}) => locked(ledger, orgId, async () => {
            if (!open) return;
            try {
              await tx(async (q) => {
                if (place.minutes > 0) {
                  await recordExportMinutes(q, { orgId, seconds: whole(seconds), now: Date.parse(`${place.month}-01T00:00:00Z`) });
                }
                await addStorage(q, { orgId, bytes: whole(bytes) });
              });
            } finally {
              end();
            }
          }),
        });
      }

      return Object.freeze({
        reserve: ({ seconds = 0, bytes = 0 } = {}) => {
          const wantSecs = whole(seconds);
          const wantBytes = Math.max(1, Math.round(whole(bytes)));
          const at = now();
          const month = monthKey(at);
          return locked(ledger, orgId, async () => {
            const taken = placesOf(ledger, orgId);
            try {
              await tx(async (q) => {
                if (wantSecs > 0) {
                  const pendingMinutes = sum(taken, (p) => (p.month === month ? p.minutes : 0));
                  await checkExportMinutes(q, { orgId, entitlements, seconds: wantSecs, now: at, pendingMinutes });
                }
                await checkStorage(q, { orgId, entitlements, bytes: wantBytes, pendingBytes: sum(taken, (p) => p.bytes) });
              });
            } catch (err) {
              if (taken.size === 0) ledger.places.delete(orgId);
              throw err;
            }
            const place = Object.freeze({ month, minutes: wantSecs > 0 ? toMinutes(wantSecs) : 0, bytes: wantBytes });
            taken.add(place);
            return reservationOf(place);
          });
        },
        freed: (bytes) => tx((q) => removeStorage(q, { orgId, bytes: whole(bytes) })),
      });
    },
  });
}
