// The face gallery: hand corrections to what the lab grouped (remove or move one face picture, pick a
// profile picture, fix or delete a sighting), and everything about one person or face for the
// Findings page's person view. Edits return { result, dropped } where `dropped` are thumb files to
// remove once the transaction has committed. Every value from a request is a bound parameter.
import { cosine, embeddingOf } from './findings-read.js';
import { ANGLES } from './findings-angle.js';
import { thumbUrl } from './findings-thumbs.js';
import { pictureThumbs, picturesOf } from './findings-pictures.js';
import { createGroup, dropGroupIfEmpty, notFound } from './findings-groups.js';

export const SAME_FRAME_MS = 50; // two faces this close in time on one camera were in the same picture
export const MAX_GALLERY_SIGHTINGS = 1000;
const TOP_SAMPLES = 3; // a picture's likeness to its group: the mean of its best this-many matches (as the lab does)

const conflict = (message) => Object.assign(new Error(message), { status: 409 });
const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

function sampleOf(db, id) {
  const s = db.prepare('SELECT id, group_id, camera_key, seen_at, thumb FROM face_samples WHERE id = ?').get(id);
  if (!s) throw notFound('face picture');
  return s;
}

function requireGroup(db, groupId) {
  const g = db.prepare('SELECT id, person_id FROM face_groups WHERE id = ?').get(groupId);
  if (!g) throw notFound('face group');
  return g;
}

/** Deletes one face picture; an emptied group goes too, and a person left with no faces. */
export function removeSample(db, id) {
  const s = sampleOf(db, id);
  db.prepare('DELETE FROM face_samples WHERE id = ?').run(id);
  const left = dropGroupIfEmpty(db, s.group_id);
  return { result: { sampleId: id, groupId: s.group_id, removed: true, ...left }, dropped: [s.thumb] };
}

/** True when the group already holds a face from the same picture (same camera, same moment) as `s`. */
function sameFrameIn(db, groupId, s) {
  return Boolean(db.prepare(`SELECT 1 FROM face_samples WHERE group_id = ? AND camera_key = ? AND id <> ?
    AND seen_at BETWEEN ? AND ?`).get(groupId, s.camera_key, s.id, s.seen_at - SAME_FRAME_MS, s.seen_at + SAME_FRAME_MS));
}

/**
 * Moves one face picture to another group (null: a new group of its own). Two faces from one picture
 * are different people, so a group already holding a face from the same picture is refused. A
 * moved picture is marked as placed by hand (never dropped to make room). If its old group is left
 * empty it is deleted and its sightings follow the picture.
 */
export function moveSample(db, id, targetId) {
  const s = sampleOf(db, id);
  if (targetId === s.group_id) return { result: { sampleId: id, groupId: targetId, fromGroupId: targetId, moved: false }, dropped: [] };
  if (targetId !== null) {
    requireGroup(db, targetId);
    if (sameFrameIn(db, targetId, s)) {
      throw conflict('That face already has a picture from the same moment on the same camera: two faces in one picture are different people.');
    }
  }
  const groupId = targetId ?? createGroup(db, null, s.seen_at);
  db.prepare('UPDATE face_samples SET group_id = ?, by_hand = 1 WHERE id = ?').run(groupId, id);
  db.prepare('UPDATE face_groups SET last_seen_at = MAX(last_seen_at, ?) WHERE id = ?').run(s.seen_at, groupId);
  db.prepare('UPDATE face_groups SET cover_sample_id = NULL WHERE cover_sample_id = ? AND id <> ?').run(id, groupId);
  db.prepare(`UPDATE people SET cover_sample_id = NULL WHERE cover_sample_id = ?
    AND id IS NOT (SELECT person_id FROM face_groups WHERE id = ?)`).run(id, groupId);
  const left = dropGroupIfEmpty(db, s.group_id, groupId);
  return { result: { sampleId: id, groupId, fromGroupId: s.group_id, moved: true, newGroup: targetId === null, ...left }, dropped: [] };
}

/** Picks a group's profile picture (one of its own); null goes back to its best-scoring picture. */
export function setGroupCover(db, groupId, sampleId) {
  requireGroup(db, groupId);
  if (sampleId !== null && sampleOf(db, sampleId).group_id !== groupId) throw badRequest('That picture is not one of this face\'s pictures');
  db.prepare('UPDATE face_groups SET cover_sample_id = ? WHERE id = ?').run(sampleId, groupId);
  return { groupId, coverSampleId: sampleId };
}

/** Picks a person's profile picture (from any of their faces); null goes back to their best-scoring picture. */
export function setPersonCover(db, personId, sampleId) {
  if (!db.prepare('SELECT 1 FROM people WHERE id = ?').get(personId)) throw notFound('person');
  if (sampleId !== null) {
    const owner = db.prepare('SELECT g.person_id FROM face_groups g WHERE g.id = ?').get(sampleOf(db, sampleId).group_id);
    if (owner?.person_id !== personId) throw badRequest('That picture is not one of this person\'s faces');
  }
  db.prepare('UPDATE people SET cover_sample_id = ? WHERE id = ?').run(sampleId, personId);
  return { personId, coverSampleId: sampleId };
}

function sightingOf(db, id) {
  const s = db.prepare('SELECT id, thumb FROM sightings WHERE id = ?').get(id);
  if (!s) throw notFound('sighting');
  return s;
}

/** Links a sighting to another face group, or to none (null). */
export function linkSighting(db, id, groupId) {
  sightingOf(db, id);
  if (groupId !== null) requireGroup(db, groupId);
  db.prepare('UPDATE sightings SET face_group_id = ? WHERE id = ?').run(groupId, id);
  return { sightingId: id, faceGroupId: groupId };
}

export function removeSighting(db, id) {
  const s = sightingOf(db, id);
  const pictures = pictureThumbs(db, [id]);
  db.prepare('DELETE FROM sightings WHERE id = ?').run(id); // its pictures' rows cascade
  return { result: { sightingId: id, removed: true }, dropped: [s.thumb, ...pictures] };
}

/** How like the rest of its group each picture is (null for a group of one), rounded to 0.01. */
function likeness(rows) {
  const vectors = rows.map((r) => embeddingOf(r.embedding));
  return rows.map((r, i) => {
    const sims = rows.flatMap((o, j) => (j !== i && o.group_id === r.group_id ? [cosine(vectors[i], vectors[j])] : []))
      .sort((a, b) => b - a).slice(0, TOP_SAMPLES);
    return sims.length ? Math.round((sims.reduce((t, x) => t + x, 0) / sims.length) * 100) / 100 : null;
  });
}

const sampleView = (labels) => (r, i, similarity) => ({
  id: r.id, groupId: r.group_id, groupLabel: labels.get(r.group_id), camera: r.camera_key, cameraName: r.camera_name,
  seenAt: r.seen_at, sizePx: r.size_px, score: r.score, sharpness: r.sharpness, yaw: r.yaw, byHand: r.by_hand === 1,
  similarity: similarity[i], thumb: thumbUrl(r.thumb),
});

const sightingView = (r) => ({
  id: r.id, camera: r.camera_key, cameraName: r.camera_name, trackId: r.track_id, label: r.label, firstAt: r.first_at,
  lastAt: r.last_at, score: r.best_score, groupId: r.face_group_id, thumb: thumbUrl(r.thumb), colors: r.colors ? JSON.parse(r.colors) : null,
});

/** Each sighting with its best pictures (sighting_pictures), in time order. */
function withPictures(db, sightings) {
  const pictures = picturesOf(db, sightings.map((s) => s.id));
  return sightings.map((s) => ({ ...s, pictures: pictures.get(s.id) ?? [] }));
}

function subjectOf(db, { personId, groupId }) {
  if (personId !== null && personId !== undefined) {
    const p = db.prepare('SELECT id, name, cover_sample_id FROM people WHERE id = ?').get(personId);
    if (!p) throw notFound('person');
    const groups = db.prepare('SELECT id, label, person_id, cover_sample_id FROM face_groups WHERE person_id = ? ORDER BY last_seen_at DESC, id').all(personId);
    return { kind: 'person', id: p.id, name: p.name, label: null, personId: p.id, cover: p.cover_sample_id, groups };
  }
  const g = db.prepare(`SELECT g.id, g.label, g.person_id, g.cover_sample_id, p.name FROM face_groups g
    LEFT JOIN people p ON p.id = g.person_id WHERE g.id = ?`).get(groupId);
  if (!g) throw notFound('face group');
  return { kind: 'group', id: g.id, name: g.name, label: g.label, personId: g.person_id, cover: g.cover_sample_id, groups: [g] };
}

/**
 * Everything about one person (all their face groups) or one face group: every face picture with
 * its angle and likeness to the rest of its group, how many pictures per angle, and the newest
 * sightings (with clothing colours) linked to those groups.
 * @param {{ personId?: number | null, groupId?: string | null }} who
 */
export function gallery(db, who) {
  const subject = subjectOf(db, who);
  const ids = JSON.stringify(subject.groups.map((g) => g.id));
  const rows = db.prepare(`SELECT id, group_id, camera_key, camera_name, seen_at, size_px, score, sharpness, embedding, thumb, yaw, by_hand
    FROM face_samples WHERE group_id IN (SELECT value FROM json_each(?)) ORDER BY seen_at DESC, id DESC`).all(ids);
  const labels = new Map(subject.groups.map((g) => [g.id, g.label]));
  const similarity = likeness(rows);
  const view = sampleView(labels);
  const samples = rows.map((r, i) => view(r, i, similarity));
  const sightings = db.prepare(`SELECT * FROM sightings WHERE face_group_id IN (SELECT value FROM json_each(?))
    ORDER BY first_at DESC, id DESC LIMIT ?`).all(ids, MAX_GALLERY_SIGHTINGS + 1);
  const cover = samples.find((s) => s.id === subject.cover)
    ?? [...samples].sort((a, b) => b.score - a.score || b.sharpness - a.sharpness || b.id - a.id).find((s) => s.thumb);
  const angles = Object.fromEntries([...ANGLES, 'unknown'].map((a) => [a, samples.filter((s) => (s.yaw ?? 'unknown') === a).length]));
  return {
    kind: subject.kind, id: subject.id, name: subject.name, label: subject.label, personId: subject.personId,
    coverSampleId: samples.some((s) => s.id === subject.cover) ? subject.cover : null, coverThumb: cover?.thumb ?? null,
    groups: subject.groups.map((g) => ({
      id: g.id, label: g.label, samples: samples.filter((s) => s.groupId === g.id).length,
      coverSampleId: samples.some((s) => s.id === g.cover_sample_id && s.groupId === g.id) ? g.cover_sample_id : null,
    })),
    angles,
    samples,
    sightings: withPictures(db, sightings.slice(0, MAX_GALLERY_SIGHTINGS).map(sightingView)),
    moreSightings: sightings.length > MAX_GALLERY_SIGHTINGS,
  };
}
