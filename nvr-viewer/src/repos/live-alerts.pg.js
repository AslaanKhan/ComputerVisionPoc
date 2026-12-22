// Live alert settings as the live_alerts column of app.recorders: the Postgres live-alert repository
// (spec §3.5, §5.1). forScope(scope) gives the JSON repository's methods (reads are async here). The
// entry holds on/off, the chosen kinds and the backup of the recorder's triggers taken before they were
// changed. Writing it is not an edit of the recorder: updated_at stays (migration 0011), so running
// sessions and streams are kept.
//
// enabledAcrossOrgs() is for the alert hub, which matches gateway events to recorders with no request:
// it reads every org through db.system() (reason device-lookup, SYSTEM_CALLERS).
import { fromJson, writeOrgOf } from './pg-common.js';

const OFF = Object.freeze({ enabled: false, types: Object.freeze([]), changed: Object.freeze([]), backup: null });

/** Rows of (public_id, live_alerts) as the map callers use: recorders with alerts on -> chosen kinds. */
const enabledMap = (rows) => new Map(rows.map((r) => [r.public_id, fromJson(r.live_alerts)])
  .filter(([, v]) => v?.enabled).map(([id, v]) => [id, new Set(v.types ?? [])]));
const ENABLED_SQL = "select public_id, live_alerts from app.recorders where live_alerts <> '{}'::jsonb order by public_id";

/**
 * @param {{ db: import('../db/tx.js').Db, system?: import('../db/tx.js').SystemDb|null }} deps
 *   system: systemFor('src/repos/live-alerts.pg.js'), for enabledAcrossOrgs
 */
export function createLiveAlertsPg({ db, system = null }) {
  if (!db?.tenant) throw new TypeError('the live-alert repository needs db');

  /** @param {import('./pg-common.js').Scope} scope */
  const forScope = (scope) => {
    const tx = (fn) => db.tenant(scope, fn);
    /** Writes one recorder's entry in the write org: true when the recorder is there. */
    const write = async (nvrId, value) => {
      const org = writeOrgOf(scope);
      const out = await tx((q) => q.query('update app.recorders set live_alerts = $3 where public_id = $1 and org_id = $2',
        [nvrId, org, JSON.stringify(value)]));
      return out.rowCount > 0;
    };

    return Object.freeze({
      /** @param {string} nvrId */
      async get(nvrId) {
        const row = await tx(async (q) => (await q.query('select live_alerts from app.recorders where public_id = $1', [nvrId])).rows[0]);
        return { ...OFF, ...(fromJson(row?.live_alerts) ?? {}) };
      },
      /**
       * Replaces one recorder's entry. Unlike the JSON file, the entry lives on the recorder's row, so a
       * recorder that is not saved (or not in the write org) is refused rather than given an entry.
       */
      async set(nvrId, value) {
        if (!(await write(nvrId, value ?? {}))) throw new Error('That recorder does not exist.');
      },
      /** Drops one recorder's entry (nothing to do for a recorder that is gone). */
      remove: async (nvrId) => { await write(nvrId, {}); },
      /** Recorders with alerts on (enabled truthy, as the JSON repository reads it): id -> chosen kinds. */
      enabled: async () => enabledMap(await tx(async (q) => (await q.query(ENABLED_SQL)).rows)),
    });
  };

  /** Every org's recorders with alerts on: id -> chosen kinds (the alert hub). */
  async function enabledAcrossOrgs() {
    if (typeof system?.system !== 'function') throw new TypeError('enabledAcrossOrgs needs the system capability');
    return enabledMap(await system.system('device-lookup', async (q) => (await q.query(ENABLED_SQL)).rows));
  }

  return Object.freeze({ forScope, enabledAcrossOrgs });
}
