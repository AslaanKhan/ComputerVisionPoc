// The recordings table of the findings database: one row per video file, so the replay page can
// find which file holds a moment. Files are "<camera dir>/<name>" under <findings>/video/.
// started_at and ended_at are this computer's clock when the first and last pictures arrived;
// media_ms is how much video the file holds by its own timestamps. The two differ when the link
// from the recorder is slower than the video (the file then holds less time than it spans), so the
// replay page maps a moment into the file in proportion. A kept recording (kept = 1) is never
// deleted by the video retention; its note says why it was kept.
import { MAX_TIME } from './findings-validate.js';

export const MAX_RECORDINGS = 2000;
const URL_PREFIX = '/lab-findings/video/';

const view = (r) => ({
  id: r.id,
  camera: r.camera_key,
  startedAt: r.started_at,
  endedAt: r.ended_at,
  file: r.file,
  url: `${URL_PREFIX}${r.file}`,
  bytes: r.bytes,
  mediaMs: r.media_ms,
  codec: r.codec,
  width: r.width,
  height: r.height,
  kept: r.kept === 1,
  note: r.note ?? null,
});

/** @param {import('node:sqlite').DatabaseSync} db */
export function createRecordingsStore(db) {
  const st = {
    add: db.prepare('INSERT INTO recordings (camera_key, started_at, ended_at, file, bytes, codec, width, height) VALUES (?, ?, NULL, ?, 0, ?, ?, ?)'),
    finish: db.prepare('UPDATE recordings SET started_at = ?, ended_at = ?, bytes = ?, media_ms = ? WHERE id = ?'),
    unfinished: db.prepare('SELECT * FROM recordings WHERE ended_at IS NULL ORDER BY id'),
    remove: db.prepare('DELETE FROM recordings WHERE file = ?'),
    files: db.prepare('SELECT file FROM recordings'),
    kept: db.prepare('SELECT file FROM recordings WHERE kept = 1'),
    byId: db.prepare('SELECT * FROM recordings WHERE id = ?'),
    mark: db.prepare('UPDATE recordings SET kept = COALESCE(?, kept), note = CASE WHEN ? THEN ? ELSE note END WHERE id = ?'),
  };

  /** Recordings overlapping [from, to] (either may be null), optionally for one camera, oldest first. */
  function list({ camera = null, from = null, to = null } = {}) {
    const rows = db.prepare(`
      SELECT * FROM recordings
      WHERE (? IS NULL OR camera_key = ?) AND (? IS NULL OR COALESCE(ended_at, ?) >= ?) AND (? IS NULL OR started_at <= ?)
      ORDER BY started_at, id LIMIT ?`).all(camera, camera, from, MAX_TIME, from, to, to, MAX_RECORDINGS);
    return rows.map(view);
  }

  return Object.freeze({
    add: ({ camera, startedAt, file, codec, width, height }) => Number(st.add.run(camera, startedAt, file, codec ?? null, width ?? null, height ?? null).lastInsertRowid),
    /** A finished recording made elsewhere (the import script). */
    insert: (r) => Number(db.prepare(`INSERT INTO recordings (camera_key, started_at, ended_at, file, bytes, media_ms, codec, width, height, kept, note)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(r.camera, r.startedAt, r.endedAt, r.file, r.bytes, r.mediaMs ?? null, r.codec ?? null,
      r.width ?? null, r.height ?? null, r.kept ? 1 : 0, r.note ?? null).lastInsertRowid),
    finish: (id, { startedAt, endedAt, bytes, mediaMs = null }) => { st.finish.run(startedAt, endedAt, bytes, mediaMs, id); },
    unfinished: () => st.unfinished.all().map(view),
    remove: (file) => { st.remove.run(file); },
    files: () => new Set(st.files.all().map((r) => r.file)),
    keptFiles: () => new Set(st.kept.all().map((r) => r.file)),
    /** Sets `kept` and/or `note` (null clears it); returns the row, or throws 404. */
    mark: (id, { kept, note }) => {
      st.mark.run(kept === undefined ? null : Number(kept), note === undefined ? 0 : 1, note ?? null, id);
      const r = st.byId.get(id);
      if (!r) throw Object.assign(new Error('No such recording'), { status: 404 });
      return view(r);
    },
    list,
  });
}
