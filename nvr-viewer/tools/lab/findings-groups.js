// Small shared steps on face groups and people, used by the findings store and the gallery edits.
// Each runs inside the caller's transaction.
import { randomBytes } from 'node:crypto';

export const notFound = (what) => Object.assign(new Error(`No such ${what}`), { status: 404 });

/** "A".."Z", "AA".. for the n-th face (1-based). */
export function faceLetters(n) {
  return n <= 26 ? String.fromCharCode(64 + n) : faceLetters(Math.floor((n - 1) / 26)) + String.fromCharCode(65 + ((n - 1) % 26));
}

function nextFaceLabel(db) {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'faces'").get();
  const n = (row?.value ?? 0) + 1;
  db.prepare("INSERT INTO meta (key, value) VALUES ('faces', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(n);
  return `Face ${faceLetters(n)}`;
}

/** A new face group ("Face N" unless a label is given); returns its id. */
export function createGroup(db, label, at) {
  const id = `g_${randomBytes(6).toString('hex')}`;
  db.prepare('INSERT INTO face_groups (id, person_id, label, created_at, last_seen_at) VALUES (?, NULL, ?, ?, ?)')
    .run(id, label ?? nextFaceLabel(db), at, at);
  return id;
}

/** Deletes the person if no face group points at them any more; true when deleted. */
export function pruneIfEmpty(db, personId) {
  if (personId === null || personId === undefined) return false;
  return db.prepare('DELETE FROM people WHERE id = ? AND NOT EXISTS (SELECT 1 FROM face_groups WHERE person_id = people.id)')
    .run(personId).changes > 0;
}

/**
 * After a face sample left a group: a group with no samples left is deleted (its sightings move to
 * `sightingsTo` when given, else lose their link), and so is a person with no groups left.
 * A group that keeps samples gets its last-seen time from them.
 */
export function dropGroupIfEmpty(db, groupId, sightingsTo = null) {
  const group = db.prepare('SELECT person_id FROM face_groups WHERE id = ?').get(groupId);
  if (!group) return { groupRemoved: false, personRemoved: false };
  const left = db.prepare('SELECT MAX(seen_at) AS last FROM face_samples WHERE group_id = ?').get(groupId).last;
  if (left !== null) {
    db.prepare('UPDATE face_groups SET last_seen_at = ? WHERE id = ?').run(left, groupId);
    return { groupRemoved: false, personRemoved: false };
  }
  if (sightingsTo) db.prepare('UPDATE sightings SET face_group_id = ? WHERE face_group_id = ?').run(sightingsTo, groupId);
  db.prepare('DELETE FROM face_groups WHERE id = ?').run(groupId);
  return { groupRemoved: true, personRemoved: pruneIfEmpty(db, group.person_id) };
}
