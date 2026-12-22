// What was asked for when a recording was saved, as columns of the clip in app.clips: the Postgres
// export-note repository (spec §3.11, §5.1). forScope(scope) gives the JSON repository's methods
// (note, read, forget, prune). The saved videos stay files in <data>/clips; a clip row is made by the
// first note about it. Forgetting a note clears its columns and keeps the row (share links point at
// clips); prune also marks the clip deleted, since its video is gone.
import { parseClipId } from '../clips/mp4-jobs.js';
import { cleanNote } from '../clips/export-notes.js';
import { CLOCK_IN, CLOCK_OUT, writeOrgOf } from './pg-common.js';

/** @typedef {import('../clips/export-notes.js').ExportNote} ExportNote */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const NOTE = `camera_no, ${CLOCK_OUT('start_at')} as start_at, ${CLOCK_OUT('end_at')} as end_at, recorder_name,
  contained_secs, partial, ${CLOCK_OUT('started_at')} as started_at`;
const CLEAR_NOTE = 'start_at = null, end_at = null, recorder_name = null, contained_secs = null, partial = null, started_at = null';

/** The columns a note sets, after the clip's own ($1 id … $5 kind): $6 onwards. */
const NOTE_VALUES = `$6, ${CLOCK_IN('$7')}, ${CLOCK_IN('$8')}, $9, $10, $11, ${CLOCK_IN('$12')}, $13`;
// created_by ($14): who asked for the save; set by the first note and never changed after.
const UPSERT = (onlyNew) => `insert into app.clips (id, org_id, recorder_id, recorder_public_id, kind,
    camera_no, start_at, end_at, recorder_name, contained_secs, partial, started_at, state, created_by)
  values ($1, $2, $3, $4, $5, ${NOTE_VALUES}, $14::uuid)
  on conflict (id) do update set camera_no = excluded.camera_no, start_at = excluded.start_at, end_at = excluded.end_at,
    recorder_name = excluded.recorder_name, contained_secs = excluded.contained_secs, partial = excluded.partial,
    started_at = excluded.started_at, state = excluded.state, deleted_at = null,
    created_by = coalesce(app.clips.created_by, excluded.created_by)
  ${onlyNew ? 'where app.clips.start_at is null' : ''}`;

/** @returns {ExportNote} */
function toNote(r) {
  const done = r.contained_secs === null ? {} : { containedSecs: Number(r.contained_secs), partial: r.partial === true };
  const first = r.started_at === null ? {} : { startedAt: r.started_at };
  return Object.freeze({ cameraNo: r.camera_no, start: r.start_at, end: r.end_at, recorderName: r.recorder_name ?? '', ...done, ...first });
}

/**
 * @param {{ db: import('../db/tx.js').Db, logger?: { warn: Function } }} deps
 */
export function createClipsPg({ db, logger = { warn() {} } }) {
  if (!db?.tenant) throw new TypeError('the clip repository needs db');

  /** @param {import('./pg-common.js').Scope} scope */
  const forScope = (scope) => {
    const tx = (fn) => db.tenant(scope, fn);

    /**
     * @param {string} id @param {ExportNote} raw
     * @param {{ onlyNew?: boolean, createdBy?: string|null }} [opts]  onlyNew: keep a note already there (it may
     *   already say how it ended); createdBy: the user who asked for the save (kept from the first note)
     * @returns {Promise<boolean>} whether the note was written
     */
    async function note(id, raw, { onlyNew = false, createdBy = null } = {}) {
      const clip = parseClipId(id);
      const value = cleanNote(raw);
      if (!clip || !value) return false;
      try {
        const org = writeOrgOf(scope);
        const out = await tx(async (q) => {
          const recorder = (await q.query('select id from app.recorders where public_id = $1 and org_id = $2', [clip.nvrId, org])).rows[0];
          return q.query(UPSERT(onlyNew), [
            id, org, recorder?.id ?? null, clip.nvrId, clip.kind === 'live' ? 'live' : 'export',
            value.cameraNo, value.start, value.end, value.recorderName, value.containedSecs ?? null, value.partial ?? null,
            value.startedAt ?? null, value.containedSecs === undefined ? 'saving' : 'done', UUID.test(String(createdBy)) ? createdBy : null,
          ]);
        });
        return out.rowCount > 0;
      } catch (err) {
        logger.warn(`Could not note what was saved in ${id}: ${err.message}`);
        return false;
      }
    }

    /** @param {string} id @returns {Promise<ExportNote|null>} */
    async function read(id) {
      if (!parseClipId(id)) return null;
      const row = await tx(async (q) => (await q.query(`select ${NOTE} from app.clips where id = $1 and start_at is not null`, [id])).rows[0]);
      return row ? toNote(row) : null;
    }

    /** @param {string} id */
    async function forget(id) {
      if (!parseClipId(id) || !scope.writeOrgId) return;
      await tx((q) => q.query(`update app.clips set ${CLEAR_NOTE} where id = $1 and org_id = $2`, [id, scope.writeOrgId]));
    }

    /** Clears the notes whose saved video is gone. @param {(id: string) => Promise<unknown>} exists */
    async function prune(exists) {
      const org = writeOrgOf(scope);
      const ids = (await tx(async (q) => (await q.query(
        'select id from app.clips where org_id = $1 and start_at is not null', [org],
      )).rows)).map((r) => r.id);
      const gone = (await Promise.all(ids.map(async (id) => ((await exists(id)) ? null : id)))).filter(Boolean);
      if (gone.length) {
        await tx((q) => q.query(`update app.clips set ${CLEAR_NOTE}, deleted_at = now() where org_id = $1 and id = any ($2::text[])`, [org, gone]));
      }
      return gone.length;
    }

    /** The saved recordings this user asked for, by id (one's own are always listed, spec §9.3). @param {string} userId */
    async function madeBy(userId) {
      if (!UUID.test(String(userId))) return [];
      return (await tx(async (q) => (await q.query(
        'select id from app.clips where created_by = $1 and deleted_at is null', [userId],
      )).rows)).map((r) => r.id);
    }

    return Object.freeze({ note, read, forget, prune, madeBy });
  };

  return Object.freeze({ forScope });
}
