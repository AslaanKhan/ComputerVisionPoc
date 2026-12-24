// Other angles as the camera_angles column of app.recorders: the Postgres repository (migration 0035).
// Writing it is not an edit of the recorder: updated_at stays, so running sessions and streams are kept.
import { storedAngles } from '../camera-angles.js';
import { fromJson, writeOrgOf } from './pg-common.js';

/** @param {{ db: import('../db/tx.js').Db }} deps */
export function createCameraAnglesPg({ db }) {
  if (!db?.tenant) throw new TypeError('the camera-angle repository needs db');
  /** @param {import('./pg-common.js').Scope} scope */
  const forScope = (scope) => {
    const write = async (nvrId, pairs) => {
      const org = writeOrgOf(scope);
      const out = await db.tenant(scope, (q) => q.query('update app.recorders set camera_angles = $3 where public_id = $1 and org_id = $2',
        [nvrId, org, JSON.stringify(pairs)]));
      return out.rowCount > 0;
    };
    return Object.freeze({
      /** @param {string} nvrId */
      async get(nvrId) {
        const row = await db.tenant(scope, async (q) => (await q.query('select camera_angles from app.recorders where public_id = $1', [nvrId])).rows[0]);
        return storedAngles(fromJson(row?.camera_angles));
      },
      async set(nvrId, pairs) { if (!(await write(nvrId, pairs))) throw new Error('That recorder does not exist.'); },
      remove: async (nvrId) => { await write(nvrId, []); },
    });
  };
  return Object.freeze({ forScope });
}
