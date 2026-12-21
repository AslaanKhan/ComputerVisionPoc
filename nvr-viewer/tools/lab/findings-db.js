// The lab's findings on this computer: the faces it grouped and named, and the moving things it saw
// on each camera, so they can be looked at again later. One SQLite file (findings.db) and a thumbs/
// folder, outside the project so they are never committed, zipped or deployed. They show people:
// keep the folder private. Findings are kept with no time limit unless LAB_FINDINGS_DAYS sets one
// (recorded video has its own rolling limit). Pictures no row points at are swept up hourly.
import { mkdirSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { yawOf } from './findings-angle.js';
import { gallery, linkSighting, moveSample, removeSample, removeSighting, setGroupCover, setPersonCover } from './findings-gallery.js';
import { createGroup, notFound, pruneIfEmpty } from './findings-groups.js';
import { counts, listGroups, listPeople, referencedThumbs, timeline } from './findings-read.js';
import { pictureThumbs, syncPictures } from './findings-pictures.js';
import { createFramesStore } from './frames-store.js';
import { inTransaction, openDatabase } from './findings-schema.js';
import { createThumbs } from './findings-thumbs.js';
import { createRecordingsStore } from './recordings-db.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** LAB_FINDINGS_DIR (relative to the project, like LAB_DATA_DIR), by default next to the project. */
export const FINDINGS_DIR = path.resolve(HERE, '..', '..', process.env.LAB_FINDINGS_DIR || '../nvr-lab-findings');
export { faceLetters } from './findings-groups.js';
export const DEFAULT_DAYS = 0; // 0: kept with no time limit
export const MAX_DAYS = 3650;
export const LARGE_BYTES = 5 * 1024 ** 3; // past this the Findings page mentions the disk use
export const MAX_SAMPLES = 24;
export const DAY_MS = 24 * 60 * 60 * 1000;
export const PURGE_EVERY_MS = 60 * 60 * 1000;
const STRAY_GRACE_MS = 10 * 60 * 1000;
const TRACK_LINK_MS = 60 * 1000; // a face may be seen just before its sighting starts
const DB_FILES = ['findings.db', 'findings.db-wal', 'findings.db-shm'];

/** Retention days from LAB_FINDINGS_DAYS (1..3650); unset, 0 or anything else: 0, kept with no time limit. */
export function retentionDays(env = process.env) {
  const n = Number(env.LAB_FINDINGS_DAYS);
  return Number.isInteger(n) && n >= 1 && n <= MAX_DAYS ? n : DEFAULT_DAYS;
}

/** Pictures of a group never dropped to make room: its best, its best per angle, profile pictures, and those placed by hand. */
function protectedSamples(db, groupId) {
  const rows = db.prepare(`
    SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY COALESCE(yaw, '?') ORDER BY score DESC, sharpness DESC, id DESC) AS n
      FROM face_samples WHERE group_id = ?) WHERE n = 1
    UNION SELECT id FROM (SELECT id FROM face_samples WHERE group_id = ? ORDER BY score DESC, sharpness DESC, id DESC LIMIT 1)
    UNION SELECT id FROM face_samples WHERE group_id = ? AND by_hand = 1
    UNION SELECT cover_sample_id FROM face_groups WHERE id = ? AND cover_sample_id IS NOT NULL
    UNION SELECT cover_sample_id FROM people WHERE cover_sample_id IS NOT NULL`).all(groupId, groupId, groupId, groupId);
  return new Set(rows.map((r) => r.id));
}

/**
 * Keeps the newest MAX_SAMPLES pictures of a group (a person sitting in view would otherwise add
 * thousands a day), never dropping a protected one. Returns the dropped thumbs.
 */
function trimSamples(db, groupId) {
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM face_samples WHERE group_id = ?').get(groupId);
  if (n <= MAX_SAMPLES) return [];
  const keep = protectedSamples(db, groupId);
  const drop = db.prepare('SELECT id, thumb FROM face_samples WHERE group_id = ? ORDER BY seen_at, id').all(groupId)
    .filter((r) => !keep.has(r.id)).slice(0, n - MAX_SAMPLES);
  const del = db.prepare('DELETE FROM face_samples WHERE id = ?');
  for (const r of drop) del.run(r.id);
  return drop.map((r) => r.thumb);
}

function insertFace(db, face, thumb) {
  const exists = face.groupId && db.prepare('SELECT 1 FROM face_groups WHERE id = ?').get(face.groupId);
  if (face.groupId && !exists) throw notFound('face group');
  const groupId = face.groupId ?? createGroup(db, face.label, face.seenAt);
  const { lastInsertRowid } = db.prepare(`
    INSERT INTO face_samples (group_id, camera_key, camera_name, track_id, seen_at, size_px, score, sharpness, embedding, thumb, landmarks, yaw)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(groupId, face.camera, face.cameraName, face.trackId, face.seenAt,
    face.sizePx, face.score, face.sharpness, face.embedding, thumb, face.landmarks ?? null,
    face.landmarks ? yawOf(JSON.parse(face.landmarks)) : null);
  db.prepare('UPDATE face_groups SET last_seen_at = MAX(last_seen_at, ?) WHERE id = ?').run(face.seenAt, groupId);
  if (face.trackId !== null) linkTrack(db, face, groupId);
  return { groupId, sampleId: Number(lastInsertRowid), dropped: trimSamples(db, groupId) };
}

/** Marks the track's latest sighting on that camera with the face group, if it has none yet. */
function linkTrack(db, face, groupId) {
  db.prepare(`
    UPDATE sightings SET face_group_id = ? WHERE face_group_id IS NULL AND id = (
      SELECT id FROM sightings WHERE camera_key = ? AND track_id = ? AND first_at <= ? ORDER BY first_at DESC LIMIT 1)`)
    .run(groupId, face.camera, face.trackId, face.seenAt + TRACK_LINK_MS);
}

function upsertSighting(db, s, thumb) {
  const groupOk = s.faceGroupId && db.prepare('SELECT 1 FROM face_groups WHERE id = ?').get(s.faceGroupId);
  const faceGroupId = groupOk ? s.faceGroupId : null; // a group forgotten meanwhile: keep the sighting, drop the link
  const old = db.prepare('SELECT * FROM sightings WHERE camera_key = ? AND track_id = ? AND first_at = ?').get(s.camera, s.trackId, s.firstAt);
  if (!old) {
    const { lastInsertRowid } = db.prepare(`
      INSERT INTO sightings (camera_key, camera_name, track_id, label, first_at, last_at, best_score, box, colors, face_group_id, thumb)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(s.camera, s.cameraName, s.trackId, s.label, s.firstAt, s.lastAt,
      s.score, s.box, s.colors, faceGroupId, thumb);
    return { id: Number(lastInsertRowid), dropped: [] };
  }
  const better = s.score >= old.best_score;
  const useNewThumb = Boolean(thumb) && (better || !old.thumb);
  db.prepare(`
    UPDATE sightings SET camera_name = COALESCE(?, camera_name), label = ?, last_at = MAX(last_at, ?), best_score = MAX(best_score, ?),
      box = ?, colors = COALESCE(?, colors), face_group_id = COALESCE(?, face_group_id), thumb = ? WHERE id = ?`)
    .run(s.cameraName, better ? s.label : old.label, s.lastAt, s.score, better ? s.box : old.box, s.colors, faceGroupId,
      useNewThumb ? thumb : old.thumb, old.id);
  return { id: old.id, dropped: [useNewThumb ? old.thumb : thumb] };
}

function personByName(db, name, at) {
  const found = db.prepare('SELECT id FROM people WHERE name = ?').get(name);
  if (found) return found.id;
  return Number(db.prepare('INSERT INTO people (name, created_at) VALUES (?, ?)').run(name, at).lastInsertRowid);
}

function setGroupPerson(db, groupId, personId) {
  const group = db.prepare('SELECT person_id FROM face_groups WHERE id = ?').get(groupId);
  if (!group) throw notFound('face group');
  db.prepare('UPDATE face_groups SET person_id = ? WHERE id = ?').run(personId, groupId);
  if (group.person_id !== personId) pruneIfEmpty(db, group.person_id);
}

const groupView = (db, groupId) => {
  const g = db.prepare('SELECT g.id, g.label, g.person_id, p.name FROM face_groups g LEFT JOIN people p ON p.id = g.person_id WHERE g.id = ?').get(groupId);
  return { groupId: g.id, label: g.label, personId: g.person_id, name: g.name };
};

function removeGroupRows(db, groupId) {
  const thumbs = db.prepare('SELECT thumb FROM face_samples WHERE group_id = ? AND thumb IS NOT NULL').all(groupId).map((r) => r.thumb);
  db.prepare('DELETE FROM face_groups WHERE id = ?').run(groupId); // samples cascade, sightings lose the link
  return thumbs;
}

function purgeRows(db, cutoff) {
  const thumbsOf = (sql) => db.prepare(sql).all(cutoff).map((r) => r.thumb).filter(Boolean);
  const dropped = [
    ...thumbsOf('SELECT thumb FROM face_samples WHERE seen_at < ?'),
    ...thumbsOf('SELECT thumb FROM sightings WHERE last_at < ?'),
    ...thumbsOf('SELECT p.thumb FROM sighting_pictures p JOIN sightings s ON s.id = p.sighting_id WHERE s.last_at < ?'),
  ];
  const faces = db.prepare('DELETE FROM face_samples WHERE seen_at < ?').run(cutoff).changes;
  const sightings = db.prepare('DELETE FROM sightings WHERE last_at < ?').run(cutoff).changes;
  const groups = db.prepare(`DELETE FROM face_groups WHERE last_seen_at < ?
    AND NOT EXISTS (SELECT 1 FROM face_samples s WHERE s.group_id = face_groups.id)`).run(cutoff).changes;
  const people = db.prepare(`DELETE FROM people WHERE created_at < ?
    AND NOT EXISTS (SELECT 1 FROM face_groups g WHERE g.person_id = people.id)`).run(cutoff).changes;
  return { faces, sightings, groups, people, dropped };
}

async function diskBytes(dir, thumbs) {
  const sizes = await Promise.all(DB_FILES.map((f) => stat(path.join(dir, f)).then((i) => i.size, () => 0)));
  const files = await thumbs.list();
  return { thumbs: files.length, bytes: sizes.reduce((a, b) => a + b, 0) + files.reduce((a, f) => a + f.bytes, 0) };
}

/**
 * @param {{ dir?: string, days?: number, now?: () => number }} [options]
 */
export function createFindings({ dir = FINDINGS_DIR, days = retentionDays(), now = Date.now } = {}) {
  mkdirSync(dir, { recursive: true });
  const db = openDatabase(path.join(dir, 'findings.db'));
  const thumbs = createThumbs(path.join(dir, 'thumbs'));
  const tx = (fn) => inTransaction(db, fn);

  /** Saves the picture first, then the row; removes the picture again if the row fails. */
  async function withThumb(kind, bytes, write) {
    const name = bytes ? await thumbs.save(kind, bytes) : null;
    try {
      const { dropped, ...result } = tx(() => write(name));
      await thumbs.remove(dropped);
      return result;
    } catch (err) {
      await thumbs.remove([name]);
      throw err;
    }
  }

  /** A sighting and its new pictures: the picture files first, then the rows in one transaction. */
  async function addSighting(s) {
    const saved = new Map();
    try {
      for (const p of s.pictures ?? []) if (p.thumb) saved.set(p.at, await thumbs.save('picture', p.thumb));
      return await withThumb('sighting', s.thumb, (name) => {
        const row = upsertSighting(db, s, name);
        return { ...row, dropped: [...row.dropped, ...syncPictures(db, row.id, s.pictures, saved)] };
      });
    } catch (err) {
      await thumbs.remove([...saved.values()]);
      throw err;
    }
  }

  async function forgetGroup(groupId) {
    const dropped = tx(() => {
      const g = db.prepare('SELECT person_id FROM face_groups WHERE id = ?').get(groupId);
      if (!g) throw notFound('face group');
      const names = removeGroupRows(db, groupId);
      pruneIfEmpty(db, g.person_id);
      return names;
    });
    await thumbs.remove(dropped);
    return { groupId, forgotten: true };
  }

  /** Forgets the person, all their face groups and samples, and the sightings linked to those groups. */
  async function forgetPerson(personId) {
    const dropped = tx(() => {
      if (!db.prepare('SELECT 1 FROM people WHERE id = ?').get(personId)) throw notFound('person');
      const groupIds = db.prepare('SELECT id FROM face_groups WHERE person_id = ?').all(personId).map((r) => r.id);
      const sightingThumbs = groupIds.flatMap((id) => db.prepare('SELECT thumb FROM sightings WHERE face_group_id = ? AND thumb IS NOT NULL').all(id).map((r) => r.thumb));
      const sightingIds = groupIds.flatMap((id) => db.prepare('SELECT id FROM sightings WHERE face_group_id = ?').all(id).map((r) => r.id));
      sightingThumbs.push(...pictureThumbs(db, sightingIds));
      for (const id of groupIds) db.prepare('DELETE FROM sightings WHERE face_group_id = ?').run(id);
      const faceThumbs = groupIds.flatMap((id) => removeGroupRows(db, id));
      db.prepare('DELETE FROM people WHERE id = ?').run(personId);
      return [...sightingThumbs, ...faceThumbs];
    });
    await thumbs.remove(dropped);
    return { personId, forgotten: true };
  }

  function renamePerson(personId, name) {
    return tx(() => {
      if (!db.prepare('SELECT 1 FROM people WHERE id = ?').get(personId)) throw notFound('person');
      const other = db.prepare('SELECT id FROM people WHERE name = ? AND id <> ?').get(name, personId);
      if (!other) {
        db.prepare('UPDATE people SET name = ? WHERE id = ?').run(name, personId);
        return { personId, name };
      }
      db.prepare('UPDATE face_groups SET person_id = ? WHERE person_id = ?').run(other.id, personId); // same name: one person
      db.prepare('DELETE FROM people WHERE id = ?').run(personId);
      return { personId: other.id, name };
    });
  }

  /** Rows past the time limit (none when kept with no limit), then pictures no row points at. */
  async function purge() {
    const none = { faces: 0, sightings: 0, groups: 0, people: 0, dropped: [] };
    const { dropped, ...removed } = days > 0 ? tx(() => purgeRows(db, now() - days * DAY_MS)) : none;
    await thumbs.remove(dropped);
    const strayFiles = await thumbs.sweep(referencedThumbs(db), now(), STRAY_GRACE_MS);
    return { ...removed, strayFiles };
  }

  /** Purges now and every hour; returns a function that stops it. */
  function startRetention(onError = () => {}) {
    const run = () => purge().catch(onError);
    run();
    const timer = setInterval(run, PURGE_EVERY_MS);
    timer.unref();
    return () => clearInterval(timer);
  }

  /** Runs a gallery edit in one transaction, then removes the pictures it let go. */
  async function edit(fn) {
    const { result, dropped } = tx(fn);
    await thumbs.remove(dropped);
    return result;
  }

  async function stats() {
    const disk = await diskBytes(dir, thumbs);
    return { ...counts(db), ...disk, retentionDays: days, keptForever: days === 0, large: disk.bytes > LARGE_BYTES, largeBytes: LARGE_BYTES };
  }

  return Object.freeze({
    dir,
    days,
    addFace: (face) => withThumb('face', face.thumb, (name) => insertFace(db, face, name)),
    addSighting,
    groups: (options) => listGroups(db, options),
    people: () => listPeople(db),
    nameGroup: (groupId, name) => tx(() => {
      setGroupPerson(db, groupId, personByName(db, name, now()));
      return groupView(db, groupId);
    }),
    attachGroup: (groupId, personId) => tx(() => {
      if (personId !== null && !db.prepare('SELECT 1 FROM people WHERE id = ?').get(personId)) throw notFound('person');
      setGroupPerson(db, groupId, personId);
      return groupView(db, groupId);
    }),
    renamePerson,
    forgetGroup,
    forgetPerson,
    timeline: (q) => timeline(db, q),
    readThumb: (name) => thumbs.read(name),
    recordings: createRecordingsStore(db),
    frames: createFramesStore({ db, dir: path.join(dir, 'frames'), now }),
    stats,
    gallery: (who) => gallery(db, who),
    removeSample: (id) => edit(() => removeSample(db, id)),
    moveSample: (id, groupId) => edit(() => moveSample(db, id, groupId)),
    setGroupCover: (groupId, sampleId) => tx(() => setGroupCover(db, groupId, sampleId)),
    setPersonCover: (personId, sampleId) => tx(() => setPersonCover(db, personId, sampleId)),
    linkSighting: (id, groupId) => tx(() => linkSighting(db, id, groupId)),
    removeSighting: (id) => edit(() => removeSighting(db, id)),
    purge,
    startRetention,
    close: () => db.close(),
  });
}
