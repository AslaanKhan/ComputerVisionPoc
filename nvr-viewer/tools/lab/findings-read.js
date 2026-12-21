// Read-only questions to the findings database: the face book, the people, the timeline and counts.
// Every value from a request is passed as a bound parameter; only fixed SQL text is joined.
import { thumbUrl } from './findings-thumbs.js';
import { picturesOf } from './findings-pictures.js';

const EMBEDDING_DECIMALS = 1e6;
export const EMBEDDINGS_PER_GROUP = 24; // the newest this-many of a group's pictures are sent to the lab for matching

/** The 128 numbers of a stored embedding BLOB, rounded to keep the JSON small. */
export function embeddingOf(blob) {
  const bytes = Uint8Array.from(blob);
  return Array.from(new Float32Array(bytes.buffer), (x) => Math.round(x * EMBEDDING_DECIMALS) / EMBEDDING_DECIMALS);
}

/** Cosine similarity of two equal-length number lists (0 when either is all zeros). */
export function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

const plain = (row) => ({ ...row });

function camerasByGroup(db) {
  const rows = db.prepare(`
    SELECT group_id, camera_key, MAX(camera_name) AS camera_name FROM (
      SELECT group_id, camera_key, camera_name FROM face_samples
      UNION ALL
      SELECT face_group_id, camera_key, camera_name FROM sightings WHERE face_group_id IS NOT NULL
    ) GROUP BY group_id, camera_key ORDER BY camera_key`).all();
  return groupRows(rows, (r) => ({ key: r.camera_key, name: r.camera_name }));
}

function embeddingsByGroup(db) {
  const rows = db.prepare(`
    SELECT group_id, embedding FROM (
      SELECT group_id, embedding, seen_at, id, ROW_NUMBER() OVER (PARTITION BY group_id ORDER BY seen_at DESC, id DESC) AS n
      FROM face_samples)
    WHERE n <= ? ORDER BY group_id, seen_at, id`).all(EMBEDDINGS_PER_GROUP);
  return groupRows(rows, (r) => embeddingOf(r.embedding));
}

/** group id → list of `pick(row)`, built locally and handed out as a fresh map. */
function groupRows(rows, pick) {
  const out = new Map();
  for (const r of rows) {
    if (!out.has(r.group_id)) out.set(r.group_id, []);
    out.get(r.group_id).push(pick(r));
  }
  return out;
}

/** A group's chosen profile picture when it is still one of its own, else its best-scoring picture. */
const GROUP_COVER = `COALESCE(
  (SELECT s.thumb FROM face_samples s WHERE s.id = g.cover_sample_id AND s.group_id = g.id AND s.thumb IS NOT NULL),
  (SELECT s.thumb FROM face_samples s WHERE s.group_id = g.id AND s.thumb IS NOT NULL
    ORDER BY s.score DESC, s.sharpness DESC, s.id DESC LIMIT 1))`;

/** Every face group, newest first, with its name, sample count, cameras, profile picture and (optionally) embeddings. */
export function listGroups(db, { embeddings = true } = {}) {
  const rows = db.prepare(`
    SELECT g.id, g.label, g.person_id, p.name AS person_name, g.created_at, g.last_seen_at,
      (SELECT COUNT(*) FROM face_samples s WHERE s.group_id = g.id) AS samples,
      (SELECT s.id FROM face_samples s WHERE s.id = g.cover_sample_id AND s.group_id = g.id) AS cover_id,
      ${GROUP_COVER} AS best_thumb
    FROM face_groups g LEFT JOIN people p ON p.id = g.person_id
    ORDER BY g.last_seen_at DESC, g.id`).all();
  const cameras = camerasByGroup(db);
  const vectors = embeddings ? embeddingsByGroup(db) : null;
  return rows.map((r) => ({
    id: r.id,
    label: r.label,
    personId: r.person_id,
    name: r.person_name,
    samples: r.samples,
    cameras: cameras.get(r.id) ?? [],
    createdAt: r.created_at,
    lastSeenAt: r.last_seen_at,
    bestThumb: thumbUrl(r.best_thumb),
    coverSampleId: r.cover_id,
    ...(vectors ? { embeddings: vectors.get(r.id) ?? [] } : {}),
  }));
}

/** Every named person with how many face groups they have, when they were last seen, and their profile
 * picture: the chosen one while it is still one of their faces, else their best-scoring picture. */
export function listPeople(db) {
  return db.prepare(`
    SELECT q.*,
      (SELECT s.id FROM face_samples s JOIN face_groups g2 ON g2.id = s.group_id
        WHERE s.id = q.cover AND g2.person_id = q.id) AS coverSampleId,
      COALESCE(
        (SELECT s.thumb FROM face_samples s JOIN face_groups g2 ON g2.id = s.group_id
          WHERE s.id = q.cover AND g2.person_id = q.id AND s.thumb IS NOT NULL),
        (SELECT s.thumb FROM face_samples s JOIN face_groups g2 ON g2.id = s.group_id
          WHERE g2.person_id = q.id AND s.thumb IS NOT NULL ORDER BY s.score DESC, s.sharpness DESC, s.id DESC LIMIT 1)) AS coverThumb
    FROM (
      SELECT p.id, p.name, p.created_at AS createdAt, p.cover_sample_id AS cover, COUNT(g.id) AS groups, MAX(g.last_seen_at) AS lastSeenAt
      FROM people p LEFT JOIN face_groups g ON g.person_id = p.id GROUP BY p.id) q
    ORDER BY q.name`).all().map(({ cover, ...r }) => ({ ...r, coverThumb: thumbUrl(r.coverThumb) }));
}

function timelineFilters(q, alias) {
  const at = alias === 's' ? { from: 's.last_at', to: 's.first_at' } : { from: 'f.seen_at', to: 'f.seen_at' };
  const group = alias === 's' ? 's.face_group_id' : 'f.group_id';
  const parts = [
    [q.from !== null, `${at.from} >= ?`, q.from],
    [q.to !== null, `${at.to} <= ?`, q.to],
    [q.camera !== null, `${alias}.camera_key = ?`, q.camera],
    [q.group !== null, `${group} = ?`, q.group],
    [q.person !== null, 'g.person_id = ?', q.person],
  ].filter(([on]) => on);
  return { where: ['1 = 1', ...parts.map(([, sql]) => sql)].join(' AND '), params: parts.map(([, , v]) => v) };
}

function timelineItem(r) {
  return {
    kind: r.kind,
    id: r.id,
    camera: r.camera_key,
    cameraName: r.camera_name,
    at: r.at,
    firstAt: r.first_at,
    lastAt: r.last_at,
    label: r.label,
    score: r.score,
    trackId: r.track_id,
    groupId: r.group_id,
    groupLabel: r.group_label,
    personId: r.person_id,
    personName: r.person_name,
    thumb: thumbUrl(r.thumb),
    box: r.box ? JSON.parse(r.box) : null,
    colors: r.colors ? JSON.parse(r.colors) : null,
    sizePx: r.size_px,
    sharpness: r.sharpness,
  };
}

/** Sightings and face samples, newest first, one page at a time. */
export function timeline(db, q) {
  const s = timelineFilters(q, 's');
  const f = timelineFilters(q, 'f');
  const rows = db.prepare(`
    SELECT * FROM (
      SELECT 'sighting' AS kind, s.id, s.camera_key, s.camera_name, s.last_at AS at, s.first_at, s.last_at,
        s.label, s.best_score AS score, s.track_id, s.face_group_id AS group_id, g.label AS group_label,
        g.person_id, p.name AS person_name, s.thumb, s.box, s.colors, NULL AS size_px, NULL AS sharpness
      FROM sightings s LEFT JOIN face_groups g ON g.id = s.face_group_id LEFT JOIN people p ON p.id = g.person_id
      WHERE ${s.where}
      UNION ALL
      SELECT 'face', f.id, f.camera_key, f.camera_name, f.seen_at, f.seen_at, f.seen_at,
        'face', f.score, f.track_id, f.group_id, g.label, g.person_id, p.name, f.thumb, NULL, NULL, f.size_px, f.sharpness
      FROM face_samples f JOIN face_groups g ON g.id = f.group_id LEFT JOIN people p ON p.id = g.person_id
      WHERE ${f.where}
    ) ORDER BY at DESC, kind, id DESC LIMIT ? OFFSET ?`).all(...s.params, ...f.params, q.limit + 1, q.offset);
  const more = rows.length > q.limit;
  const page = rows.slice(0, q.limit);
  const pictures = picturesOf(db, page.filter((r) => r.kind === 'sighting').map((r) => r.id));
  const items = page.map((r) => ({ ...timelineItem(r), ...(r.kind === 'sighting' ? { pictures: pictures.get(r.id) ?? [] } : {}) }));
  return { items, nextOffset: more ? q.offset + q.limit : null };
}

/** Row counts, the oldest time kept and the cameras seen. */
export function counts(db) {
  const one = (sql) => db.prepare(sql).get();
  const oldest = one(`SELECT MIN(t) AS t FROM (SELECT MIN(first_at) AS t FROM sightings UNION ALL SELECT MIN(seen_at) FROM face_samples)`).t;
  const cameras = db.prepare(`
    SELECT camera_key AS key, MAX(camera_name) AS name FROM (
      SELECT camera_key, camera_name FROM sightings UNION ALL SELECT camera_key, camera_name FROM face_samples
    ) GROUP BY camera_key ORDER BY camera_key`).all().map(plain);
  return {
    people: one('SELECT COUNT(*) AS n FROM people').n,
    groups: one('SELECT COUNT(*) AS n FROM face_groups').n,
    faces: one('SELECT COUNT(*) AS n FROM face_samples').n,
    sightings: one('SELECT COUNT(*) AS n FROM sightings').n,
    oldest: oldest ?? null,
    cameras,
  };
}

/** Every thumb name a row points at. */
export function referencedThumbs(db) {
  const rows = db.prepare(`
    SELECT thumb FROM face_samples WHERE thumb IS NOT NULL
    UNION SELECT thumb FROM sightings WHERE thumb IS NOT NULL
    UNION SELECT thumb FROM sighting_pictures`).all();
  return new Set(rows.map((r) => r.thumb));
}
