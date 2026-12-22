// Cameras of the saved recorders in app.cameras (spec §3.5, §5.1). Recorders report their cameras;
// nothing is typed in. The rows exist so grants, share links and limits can point at one camera, so a
// camera with no row can never be reached: every camera list read from a recorder is written here
// (seen), and anything that must point at a camera first makes sure its row exists (ensure).
//
// Writing these rows is bookkeeping of what the recorder reported, not a user's change, so it is done
// even for a read-only scope: the recorder is first looked up with the caller's scope (a recorder the
// caller cannot see is not touched), then its cameras are written in a transaction limited to that
// recorder's org. Row-level security still applies to both transactions. An empty list marks nothing
// gone: a recorder that answers with no cameras at all is far more often failing than emptied.
//
// ensure() is not bookkeeping: it runs before a grant or a share link is made, so it needs a scope that
// may write the recorder's org, and makes rows in that transaction only.
//
// seenForDevice() on the root is the same bookkeeping with no request (a recorder that dialled in, the
// previews scheduler): db.system('device-lookup'), one transaction, the rows in the recorder's own org.
import { writeOrgOf } from './pg-common.js';

const MAX_CAMERA_NO = 256;
const MAX_NAME = 80;
const ROW = 'id, camera_no, name, present, first_seen_at, last_seen_at';

/** @param {unknown} n */
const isCameraNo = (n) => Number.isInteger(n) && n >= 1 && n <= MAX_CAMERA_NO;
/** @param {unknown} name */
const cleanName = (name) => (typeof name === 'string' ? name.replace(/[\x00-\x1f\x7f]/g, '').slice(0, MAX_NAME) : null);

/** One camera row as callers see it. */
const toCamera = (r) => Object.freeze({
  id: r.id, cameraNo: r.camera_no, name: r.name, present: r.present,
  firstSeenAt: new Date(r.first_seen_at).toISOString(), lastSeenAt: new Date(r.last_seen_at).toISOString(),
});

/** The cameras a recorder reported, checked and without repeats (the first of each number wins). */
function reported(cameras) {
  const byNo = new Map();
  for (const c of Array.isArray(cameras) ? cameras : []) {
    if (isCameraNo(c?.cameraNo) && !byNo.has(c.cameraNo)) byNo.set(c.cameraNo, cleanName(c.name));
  }
  return { nos: [...byNo.keys()], names: [...byNo.values()] };
}

const UPSERT_SEEN = `insert into app.cameras (org_id, recorder_id, camera_no, name, present, last_seen_at)
  select $1, $2, u.no, u.name, true, now() from unnest($3::int[], $4::text[]) as u(no, name)
  on conflict (recorder_id, camera_no) do update
    set name = excluded.name, present = true, last_seen_at = excluded.last_seen_at`;
const MARK_GONE = `update app.cameras set present = false
  where recorder_id = $1 and present and not (camera_no = any ($2::int[]))`;
const INSERT_MISSING = `insert into app.cameras (org_id, recorder_id, camera_no)
  select $1, $2, no from unnest($3::int[]) as u(no)
  on conflict (recorder_id, camera_no) do nothing`;

/** Writes the reported cameras of one recorder row (the caller's transaction decides the org). */
async function writeSeen(q, rec, cameras) {
  const { nos, names } = reported(cameras);
  if (nos.length === 0) return;
  await q.query(UPSERT_SEEN, [rec.org_id, rec.id, nos, names]);
  await q.query(MARK_GONE, [rec.id, nos]);
}

/**
 * @param {{ db: import('../db/tx.js').Db, system?: import('../db/tx.js').SystemDb|null }} deps
 *   system: systemFor('src/repos/cameras.pg.js'), for seenForDevice (without it, that refuses)
 */
export function createCamerasPg({ db, system = null }) {
  if (!db?.tenant) throw new TypeError('the camera repository needs db');

  /** @param {import('./pg-common.js').Scope} scope */
  const forScope = (scope) => {
    /** The recorder of a public id, as the scope sees it, or null. */
    const recorderOf = (publicId) => db.tenant(scope, async (q) => (await q.query(
      'select id, org_id from app.recorders where public_id = $1', [publicId],
    )).rows[0] ?? null);

    /** Runs fn in a transaction that may write the recorder's org only. */
    const inRecorderOrg = (rec, fn) => db.tenant({
      userId: scope.userId ?? null, requestId: scope.requestId ?? null, orgIds: [rec.org_id], writeOrgId: rec.org_id,
    }, fn);

    return Object.freeze({
      /**
       * Notes the cameras a recorder just listed: new ones get rows, listed ones are present (with the
       * name the recorder gives), unlisted ones are kept but marked not present.
       * @param {string} publicId @param {readonly { cameraNo: number, name?: string }[]} cameras
       * @returns {Promise<boolean>} false when the scope cannot see the recorder
       */
      async seen(publicId, cameras) {
        const rec = await recorderOf(publicId);
        if (!rec) return false;
        await inRecorderOrg(rec, (q) => writeSeen(q, rec, cameras));
        return true;
      },
      /**
       * Makes sure the given cameras of a recorder have rows (before a grant or a share link points at
       * one that was never listed). Existing rows are left as they are. Only for a recorder of the
       * scope's write org (a read-only scope is refused, like any write).
       * @param {string} publicId @param {readonly number[]} cameraNos
       * @returns {Promise<readonly object[]|null>} those cameras' rows, or null when the scope cannot
       *   see the recorder or it is in another org than the write org
       */
      async ensure(publicId, cameraNos) {
        const org = writeOrgOf(scope);
        const nos = [...new Set(cameraNos.filter(isCameraNo))];
        const rows = await db.tenant(scope, async (q) => {
          const rec = (await q.query('select id from app.recorders where public_id = $1 and org_id = $2', [publicId, org])).rows[0];
          if (!rec) return null;
          if (nos.length) await q.query(INSERT_MISSING, [org, rec.id, nos]);
          return (await q.query(`select ${ROW} from app.cameras where recorder_id = $1 and camera_no = any ($2::int[])
            order by camera_no`, [rec.id, nos])).rows;
        });
        return rows === null ? null : Object.freeze(rows.map(toCamera));
      },
      /** @param {string} publicId @returns {Promise<readonly object[]>} the recorder's camera rows, by number */
      list: async (publicId) => Object.freeze((await db.tenant(scope, async (q) => (await q.query(
        `select ${ROW} from app.cameras
          where recorder_id = (select id from app.recorders where public_id = $1) order by camera_no`, [publicId],
      )).rows)).map(toCamera)),
    });
  };

  /**
   * seen() with no request: the recorder of this public id in any org, its cameras written in its org.
   * @param {string} publicId @param {readonly { cameraNo: number, name?: string }[]} cameras
   * @returns {Promise<boolean>} false for an unknown recorder
   */
  async function seenForDevice(publicId, cameras) {
    if (typeof system?.system !== 'function') throw new TypeError('seenForDevice needs the camera repository\'s system capability');
    return system.system('device-lookup', async (q) => {
      const rec = (await q.query('select id, org_id from app.recorders where public_id = $1', [publicId])).rows[0];
      if (!rec) return false;
      await writeSeen(q, rec, cameras);
      return true;
    });
  }

  return Object.freeze({ forScope, seenForDevice });
}
