// The findings database's tables. Faces are grouped ("Face A") and a group can be given a person's
// name; sightings are one row per moving thing per camera visit; recordings index the recorded video
// files (version 2; version 3 added kept and note). Version 4 added the face gallery: each face's
// landmarks and angle (yaw), samples moved by hand, and a chosen profile picture for faces and people.
// Version 5 added the best 3–5 pictures of each sighting (sighting_pictures) and the "keep every frame"
// test (frame_sessions, frame_crops, frame_picks); new tables only, so older files open unchanged.
// addMissingColumns brings older files up to date without touching their rows. Times are milliseconds since 1970.
import { DatabaseSync } from 'node:sqlite';

export const SCHEMA_VERSION = 5;

const TABLES = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS people (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  created_at INTEGER NOT NULL,
  cover_sample_id INTEGER REFERENCES face_samples(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS face_groups (
  id TEXT PRIMARY KEY,
  person_id INTEGER REFERENCES people(id) ON DELETE SET NULL,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  cover_sample_id INTEGER REFERENCES face_samples(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS face_samples (
  id INTEGER PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES face_groups(id) ON DELETE CASCADE,
  camera_key TEXT NOT NULL,
  camera_name TEXT,
  track_id INTEGER,
  seen_at INTEGER NOT NULL,
  size_px INTEGER NOT NULL,
  score REAL NOT NULL,
  sharpness REAL NOT NULL,
  embedding BLOB NOT NULL,
  thumb TEXT,
  landmarks TEXT,
  yaw TEXT,
  by_hand INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sightings (
  id INTEGER PRIMARY KEY,
  camera_key TEXT NOT NULL,
  camera_name TEXT,
  track_id INTEGER NOT NULL,
  label TEXT NOT NULL,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  best_score REAL NOT NULL,
  box TEXT NOT NULL,
  colors TEXT,
  face_group_id TEXT REFERENCES face_groups(id) ON DELETE SET NULL,
  thumb TEXT,
  UNIQUE (camera_key, track_id, first_at)
);
CREATE TABLE IF NOT EXISTS recordings (
  id INTEGER PRIMARY KEY,
  camera_key TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  file TEXT NOT NULL UNIQUE,
  bytes INTEGER NOT NULL DEFAULT 0,
  media_ms INTEGER,
  codec TEXT,
  width INTEGER,
  height INTEGER,
  kept INTEGER NOT NULL DEFAULT 0,
  note TEXT
);
CREATE TABLE IF NOT EXISTS sighting_pictures (
  id INTEGER PRIMARY KEY,
  sighting_id INTEGER NOT NULL REFERENCES sightings(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  thumb TEXT NOT NULL,
  sharpness REAL,
  height_px INTEGER,
  angle TEXT,
  main INTEGER NOT NULL DEFAULT 0,
  UNIQUE (sighting_id, at)
);
CREATE TABLE IF NOT EXISTS frame_sessions (
  id INTEGER PRIMARY KEY,
  camera_key TEXT NOT NULL,
  camera_name TEXT,
  source TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  stopped_at INTEGER,
  stop_reason TEXT,
  crops INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  dropped INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS frame_crops (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES frame_sessions(id) ON DELETE CASCADE,
  track_id INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL,
  first_at INTEGER,
  sharpness REAL NOT NULL,
  box TEXT NOT NULL,
  file TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  UNIQUE (session_id, track_id, seq)
);
CREATE TABLE IF NOT EXISTS frame_picks (
  session_id INTEGER NOT NULL REFERENCES frame_sessions(id) ON DELETE CASCADE,
  track_id INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  PRIMARY KEY (session_id, track_id, seq, kind)
);
CREATE INDEX IF NOT EXISTS sighting_pictures_sighting ON sighting_pictures(sighting_id, at);
CREATE INDEX IF NOT EXISTS frame_crops_track ON frame_crops(session_id, track_id, sharpness);
CREATE INDEX IF NOT EXISTS recordings_camera ON recordings(camera_key, started_at);
CREATE INDEX IF NOT EXISTS face_groups_person ON face_groups(person_id);
CREATE INDEX IF NOT EXISTS face_groups_seen ON face_groups(last_seen_at);
CREATE INDEX IF NOT EXISTS face_samples_group ON face_samples(group_id, seen_at);
CREATE INDEX IF NOT EXISTS face_samples_seen ON face_samples(seen_at);
CREATE INDEX IF NOT EXISTS face_samples_camera ON face_samples(camera_key, seen_at);
CREATE INDEX IF NOT EXISTS sightings_last ON sightings(last_at);
CREATE INDEX IF NOT EXISTS sightings_camera ON sightings(camera_key, last_at);
CREATE INDEX IF NOT EXISTS sightings_group ON sightings(face_group_id);
`;

/** Columns added after a table first shipped: [table, column, definition]. */
const ADDED_COLUMNS = Object.freeze([
  ['recordings', 'media_ms', 'INTEGER'],
  ['recordings', 'kept', 'INTEGER NOT NULL DEFAULT 0'],
  ['recordings', 'note', 'TEXT'],
  ['face_samples', 'landmarks', 'TEXT'],
  ['face_samples', 'yaw', 'TEXT'],
  ['face_samples', 'by_hand', 'INTEGER NOT NULL DEFAULT 0'],
  ['face_groups', 'cover_sample_id', 'INTEGER REFERENCES face_samples(id) ON DELETE SET NULL'],
  ['people', 'cover_sample_id', 'INTEGER REFERENCES face_samples(id) ON DELETE SET NULL'],
]);

/** Adds the columns an older file lacks (SQLite has no ADD COLUMN IF NOT EXISTS). */
function addMissingColumns(db) {
  for (const [table, column, definition] of ADDED_COLUMNS) {
    const has = db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column);
    if (!has) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

/** Opens (and if needed creates or upgrades) the database file. */
export function openDatabase(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 2000;');
  db.exec(TABLES);
  addMissingColumns(db);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  return db;
}

/** Runs `fn` inside one transaction; rolls back and rethrows on error. `fn` must not await. */
export function inTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
