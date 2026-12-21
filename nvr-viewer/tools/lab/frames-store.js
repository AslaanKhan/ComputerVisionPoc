// The "keep every frame of each person" test on the lab server: test sessions, every saved crop with
// its sharpness, and the frames the lab picked, in the findings database (frame_sessions,
// frame_crops, frame_picks), with the JPEGs in <findings>/frames/<session>/. A session takes crops
// until its time is up (15 minutes unless set) or it is stopped; it is kept until deleted by hand.
// Also the Watch cameras switch per camera (frames/wanted.json), which the watch page follows.
import { mkdirSync } from 'node:fs';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { oldPicturePick, pickStanding, pickSummary } from '../../public/js/lab/frame-rank.js';

const FILE_NAME = /^\d{1,10}-\d{1,13}\.jpg$/;
const notFound = (what) => Object.assign(new Error(`No such ${what}`), { status: 404 });
const ended = () => Object.assign(new Error('This test session has ended'), { status: 409 });

const sessionView = (r) => ({
  id: r.id, camera: r.camera_key, cameraName: r.camera_name, source: r.source, startedAt: r.started_at, endsAt: r.ends_at,
  stoppedAt: r.stopped_at, stopReason: r.stop_reason, crops: r.crops, bytes: r.bytes, dropped: r.dropped,
  people: r.people ?? undefined,
});

/**
 * @param {{ db: import('node:sqlite').DatabaseSync, dir: string, now?: () => number }} options dir: <findings>/frames
 */
export function createFramesStore({ db, dir, now = Date.now }) {
  mkdirSync(dir, { recursive: true });
  const wantedFile = path.join(dir, 'wanted.json');
  const folderOf = (id) => path.join(dir, String(id));
  const sessionRow = (id) => db.prepare('SELECT * FROM frame_sessions WHERE id = ?').get(id);

  function start({ camera, cameraName, source, minutes }) {
    const at = now();
    const { lastInsertRowid } = db.prepare(`INSERT INTO frame_sessions (camera_key, camera_name, source, started_at, ends_at)
      VALUES (?, ?, ?, ?, ?)`).run(camera, cameraName, source, at, at + minutes * 60000);
    const id = Number(lastInsertRowid);
    mkdirSync(folderOf(id), { recursive: true });
    return sessionView(sessionRow(id));
  }

  /** Ends a session whose time is up; true when it is (now) ended. */
  function isOver(row) {
    if (row.stopped_at) return true;
    if (now() < row.ends_at) return false;
    db.prepare("UPDATE frame_sessions SET stopped_at = ends_at, stop_reason = 'time' WHERE id = ? AND stopped_at IS NULL").run(row.id);
    return true;
  }

  /** Saves a batch of crops (files first, then rows) and picks; refused (409) once the session is over. */
  async function addBatch(id, { crops, picks }) {
    const row = sessionRow(id);
    if (!row) throw notFound('test session');
    if (isOver(row)) throw ended();
    const files = crops.map((c) => ({ c, name: `${c.trackId}-${c.seq}.jpg` }));
    await Promise.all(files.map(({ c, name }) => writeFile(path.join(folderOf(id), name), c.jpeg)));
    const insert = db.prepare(`INSERT OR IGNORE INTO frame_crops (session_id, track_id, seq, at, first_at, sharpness, box, file, bytes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const pick = db.prepare('INSERT OR IGNORE INTO frame_picks (session_id, track_id, seq, kind) VALUES (?, ?, ?, ?)');
    db.exec('BEGIN IMMEDIATE');
    try {
      let added = 0;
      let bytes = 0;
      for (const { c, name } of files) {
        if (insert.run(id, c.trackId, c.seq, c.at, c.firstAt ?? null, c.sharpness, c.box, name, c.jpeg.length).changes) { added += 1; bytes += c.jpeg.length; }
      }
      for (const p of picks) pick.run(id, p.trackId, p.seq, p.kind);
      db.prepare('UPDATE frame_sessions SET crops = crops + ?, bytes = bytes + ? WHERE id = ?').run(added, bytes, id);
      db.exec('COMMIT');
      return { saved: added, picks: picks.length, ended: now() >= row.ends_at ? 'time' : null };
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  function stop(id, { dropped }) {
    const row = sessionRow(id);
    if (!row) throw notFound('test session');
    db.prepare("UPDATE frame_sessions SET stopped_at = COALESCE(stopped_at, ?), stop_reason = COALESCE(stop_reason, 'asked'), dropped = dropped + ? WHERE id = ?")
      .run(Math.min(now(), row.ends_at), dropped, id);
    return sessionView(sessionRow(id));
  }

  function list() {
    const query = () => db.prepare(`SELECT s.*, (SELECT COUNT(DISTINCT track_id) FROM frame_crops c WHERE c.session_id = s.id) AS people
      FROM frame_sessions s ORDER BY s.started_at DESC`).all();
    query().forEach(isOver); // ends sessions whose time is up before showing them
    return query().map(sessionView);
  }

  /** Every person's frames (seq, sharpness, box) and picks, with the old picture choice added. */
  function trackData(id) {
    const frames = db.prepare('SELECT track_id, seq, sharpness, box FROM frame_crops WHERE session_id = ? ORDER BY track_id, seq').all(id);
    const picks = db.prepare('SELECT track_id, seq, kind FROM frame_picks WHERE session_id = ?').all(id);
    const byTrack = new Map();
    for (const f of frames) {
      const t = byTrack.get(f.track_id) ?? { trackId: f.track_id, frames: [], picks: [] };
      t.frames.push({ seq: f.seq, sharpness: f.sharpness, box: JSON.parse(f.box) });
      byTrack.set(f.track_id, t);
    }
    for (const p of picks) byTrack.get(p.track_id)?.picks.push({ seq: p.seq, kind: p.kind });
    return [...byTrack.values()].map((t) => {
      const old = oldPicturePick(t.frames, t.picks);
      return old ? { ...t, picks: [...t.picks, old] } : t;
    });
  }

  /** One session: its people (frames, sharpness range, picks) and the summary of the picks by kind. */
  function session(id) {
    const row = sessionRow(id);
    if (!row) throw notFound('test session');
    isOver(row);
    const tracks = trackData(id);
    const best = db.prepare(`SELECT track_id, file, MAX(sharpness) AS sharpness, MIN(at) AS first, MAX(at) AS last, MIN(first_at) AS first_at
      FROM frame_crops WHERE session_id = ? GROUP BY track_id`).all(id);
    const bestOf = new Map(best.map((b) => [b.track_id, b]));
    return {
      ...sessionView(sessionRow(id)),
      summary: pickSummary(tracks),
      people: tracks.map((t) => {
        const b = bestOf.get(t.trackId);
        return {
          trackId: t.trackId, frames: t.frames.length, best: `/lab-findings/frames/files/${id}/${b.file}`, bestSharpness: b.sharpness,
          firstAt: b.first, lastAt: b.last, sightingFirstAt: b.first_at, summary: pickSummary([t]),
        };
      }),
    };
  }

  /** One person's frames, sharpest first, each with the kinds of pick it was and where each pick stands. */
  function track(id, trackId) {
    if (!sessionRow(id)) throw notFound('test session');
    const t = trackData(id).find((x) => x.trackId === trackId);
    if (!t) throw notFound('person in this test');
    const rows = db.prepare('SELECT seq, at, sharpness, box, file FROM frame_crops WHERE session_id = ? AND track_id = ? ORDER BY sharpness DESC, seq')
      .all(id, trackId);
    const all = rows.map((r) => r.sharpness);
    const kinds = new Map();
    for (const p of t.picks) kinds.set(p.seq, [...(kinds.get(p.seq) ?? []), p.kind]);
    return {
      trackId,
      summary: pickSummary([t]),
      frames: rows.map((r) => {
        const picked = kinds.get(r.seq) ?? [];
        return {
          seq: r.seq, at: r.at, sharpness: r.sharpness, box: JSON.parse(r.box), url: `/lab-findings/frames/files/${id}/${r.file}`,
          picked, ...(picked.length ? { standing: pickStanding(all, r.sharpness) } : {}),
        };
      }),
    };
  }

  async function remove(id) {
    if (!sessionRow(id)) throw notFound('test session');
    db.prepare('DELETE FROM frame_sessions WHERE id = ?').run(id); // crops and picks cascade
    await rm(folderOf(id), { recursive: true, force: true });
    return { id, removed: true };
  }

  async function file(id, name) {
    if (!FILE_NAME.test(name)) throw notFound('picture');
    try {
      return await readFile(path.join(folderOf(id), name));
    } catch (err) {
      if (err.code === 'ENOENT') throw notFound('picture');
      throw err;
    }
  }

  async function wanted() {
    let raw = {};
    try { raw = JSON.parse(await readFile(wantedFile, 'utf8')); } catch { raw = {}; }
    const at = now();
    return Object.fromEntries(Object.entries(raw).filter(([, until]) => Number.isFinite(until) && until > at));
  }

  async function setWanted({ camera, on, minutes }) {
    const current = await wanted();
    const next = on ? { ...current, [camera]: now() + minutes * 60000 } : Object.fromEntries(Object.entries(current).filter(([k]) => k !== camera));
    await writeFile(`${wantedFile}.tmp`, JSON.stringify(next));
    await rename(`${wantedFile}.tmp`, wantedFile);
    return next;
  }

  return Object.freeze({ start, addBatch, stop, list, session, track, remove, file, wanted, setWanted });
}
