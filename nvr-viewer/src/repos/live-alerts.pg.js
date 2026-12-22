// Live alert settings as the live_alerts column of app.recorders: the Postgres live-alert repository
// (spec §3.5, §5.1). forScope(scope) gives the JSON repository's methods (reads are async here). The
// entry holds on/off, the chosen kinds and the backup of the recorder's triggers taken before they were
// changed. Writing it is not an edit of the recorder: updated_at stays (migration 0011), so running
// sessions and streams are kept.
import { fromJson, writeOrgOf } from './pg-common.js';

const OFF = Object.freeze({ enabled: false, types: Object.freeze([]), changed: Object.freeze([]), backup: null });

/**
 * @param {{ db: import('../db/tx.js').Db }} deps
 */
export function createLiveAlertsPg({ db }) {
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
      enabled: async () => new Map((await tx(async (q) => (await q.query(
        "select public_id, live_alerts from app.recorders where live_alerts <> '{}'::jsonb order by public_id",
      )).rows)).map((r) => [r.public_id, fromJson(r.live_alerts)]).filter(([, v]) => v?.enabled)
        .map(([id, v]) => [id, new Set(v.types ?? [])])),
    });
  };

  return Object.freeze({ forScope });
}
