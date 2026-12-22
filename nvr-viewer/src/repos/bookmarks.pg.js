// Bookmarks on recordings in app.bookmarks: the Postgres bookmark repository (spec §3.11, §5.2).
// forScope(scope) gives the JSON repository's methods (reads are async here). A bookmark points at its
// recorder by row id; callers keep using the recorder's public id (nvrId). Moments are wall-clock
// times of the recordings, kept as UTC so they come back unchanged (pg-common.js).
import { randomBytes } from 'node:crypto';
import { BookmarkError, selectBookmarks } from '../bookmarks/store.js';
import { MAX_BOOKMARKS, rangeIsValid } from '../bookmarks/validate.js';
import { CLOCK_IN, CLOCK_OUT, isUniqueViolation, writeOrgOf } from './pg-common.js';

/** Attempts at a free id (ids are unique across every org). */
const MAX_ID_TRIES = 5;
const ROW = `b.id, r.public_id, b.camera_no, ${CLOCK_OUT('b.start_at')} as start_at, ${CLOCK_OUT('b.end_at')} as end_at,
  b.note, b.created_at, b.updated_at`;
const FROM = 'app.bookmarks b join app.recorders r on r.id = b.recorder_id';

/** @typedef {import('../bookmarks/store.js').Bookmark} Bookmark */

/** @returns {Bookmark} */
const toBookmark = (r) => Object.freeze({
  id: r.id, nvrId: r.public_id, cameraNo: r.camera_no, start: r.start_at, end: r.end_at ?? null, note: r.note,
  createdAt: new Date(r.created_at).toISOString(), updatedAt: new Date(r.updated_at).toISOString(),
});

const notFound = () => new BookmarkError('NOT_FOUND', 'That bookmark does not exist.');

/** Serialises the adds of one org, so the bookmark limit holds under concurrent requests. */
const lockOrg = (q, org) => q.query("select pg_advisory_xact_lock(hashtext('bookmarks:' || $1::text))", [org]);

/**
 * @param {{ db: import('../db/tx.js').Db, now?: () => string, newId?: () => string }} deps now and newId are for tests
 */
export function createBookmarksPg({ db, now = () => new Date().toISOString(), newId = () => randomBytes(6).toString('hex') }) {
  if (!db?.tenant) throw new TypeError('the bookmark repository needs db');

  /** @param {import('./pg-common.js').Scope} scope */
  const forScope = (scope) => {
    const tx = (fn) => db.tenant(scope, fn);
    const rowsWhere = async (where, params) => (await tx(async (q) => (await q.query(
      `select ${ROW} from ${FROM} ${where}`, params,
    )).rows)).map(toBookmark);

    return Object.freeze({
      /** @param {Parameters<typeof selectBookmarks>[1]} [query] @returns {Promise<readonly Bookmark[]>} */
      async list(query = {}) {
        const { nvrId = null, cameraNo = null } = query;
        const all = await rowsWhere('where ($1::text is null or r.public_id = $1) and ($2::int is null or b.camera_no = $2)', [nvrId, cameraNo]);
        return Object.freeze(selectBookmarks(all, query));
      },
      get: async (id) => (await rowsWhere('where b.id = $1', [id]))[0] ?? null,
      count: async () => (await tx(async (q) => (await q.query('select count(*)::int n from app.bookmarks')).rows[0].n)),
      /** Who added it (the user id), or null: unknown, or added with no user (an API key, the JSON era). */
      creatorOf: async (id) => (await tx(async (q) => (await q.query(
        'select created_by::text as c from app.bookmarks where id = $1', [id])).rows[0]?.c ?? null)),
      add: (input) => addBookmark({ tx, scope, now, newId }, input),
      update: (id, patch) => updateBookmark({ tx, scope, now }, id, patch),
      async remove(id) {
        const org = writeOrgOf(scope);
        return (await tx((q) => q.query('delete from app.bookmarks where id = $1 and org_id = $2', [id, org]))).rowCount > 0;
      },
    });
  };

  return Object.freeze({ forScope });
}

/** @param {{ nvrId: string, cameraNo: number, start: string, end?: string|null, note: string }} input */
async function addBookmark({ tx, scope, now, newId }, input) {
  const org = writeOrgOf(scope);
  const stamp = now();
  for (let attempt = 1; ; attempt += 1) {
    const bookmark = Object.freeze({ id: newId(), ...input, end: input.end ?? null, createdAt: stamp, updatedAt: stamp });
    try {
      await tx(async (q) => {
        await lockOrg(q, org);
        const recorder = (await q.query('select id from app.recorders where public_id = $1 and org_id = $2', [input.nvrId, org])).rows[0];
        if (!recorder) throw new BookmarkError('NOT_FOUND', 'That recorder does not exist.');
        const { n } = (await q.query('select count(*)::int n from app.bookmarks where org_id = $1', [org])).rows[0];
        if (n >= MAX_BOOKMARKS) throw new BookmarkError('LIMIT', `There are already ${MAX_BOOKMARKS} bookmarks. Delete some first.`);
        await q.query(`insert into app.bookmarks (id, org_id, recorder_id, camera_no, start_at, end_at, note, created_by, created_at, updated_at)
          values ($1, $2, $3, $4, ${CLOCK_IN('$5')}, ${CLOCK_IN('$6')}, $7, $8, $9, $9)`,
        [bookmark.id, org, recorder.id, input.cameraNo, input.start, bookmark.end, input.note ?? '', scope.userId || null, stamp]);
      });
      return bookmark;
    } catch (err) {
      if (isUniqueViolation(err, 'bookmarks_pkey') && attempt < MAX_ID_TRIES) continue;
      throw err;
    }
  }
}

/** @param {string} id @param {{ start?: string, end?: string|null, note?: string }} patch */
async function updateBookmark({ tx, scope, now }, id, patch) {
  const org = writeOrgOf(scope);
  return tx(async (q) => {
    const row = (await q.query(`select ${ROW} from ${FROM} where b.id = $1 and b.org_id = $2 for update of b`, [id, org])).rows[0];
    if (!row) throw notFound();
    const changed = Object.freeze({ ...toBookmark(row), ...patch, updatedAt: now() });
    if (!rangeIsValid(changed)) throw new BookmarkError('VALIDATION', 'The end must be after the start, and at most a day later.');
    await q.query(`update app.bookmarks set start_at = ${CLOCK_IN('$2')}, end_at = ${CLOCK_IN('$3')}, note = $4, updated_at = $5
      where id = $1`, [id, changed.start, changed.end ?? null, changed.note, changed.updatedAt]);
    return changed;
  });
}
