// The best few pictures of each sighting (sighting_pictures): the lab sends a person's current best
// 3–5 (sharpest, spread in time) with every sighting update; pictures it sent before come without
// their JPEG. Each update makes the stored set match: new ones are added, ones no longer chosen are
// removed (their files are returned for deleting), the rest are kept as they are.
import { thumbUrl } from './findings-thumbs.js';

/**
 * Makes the stored pictures of one sighting match `list` (null: leave them as they are).
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} sightingId
 * @param {ReadonlyArray<{ at: number, sharpness: number | null, heightPx: number | null, angle: string | null, main: boolean }> | null} list
 * @param {Map<number, string>} saved picture time → the thumb file just saved for it
 * @returns {string[]} thumb files no longer pointed at
 */
export function syncPictures(db, sightingId, list, saved) {
  if (!list) return [...saved.values()];
  const old = new Map(db.prepare('SELECT id, at, thumb FROM sighting_pictures WHERE sighting_id = ?').all(sightingId).map((r) => [r.at, r]));
  const wanted = new Set(list.map((p) => p.at));
  const dropped = [];
  const del = db.prepare('DELETE FROM sighting_pictures WHERE id = ?');
  for (const [at, r] of old) {
    if (!wanted.has(at)) { del.run(r.id); dropped.push(r.thumb); }
  }
  const update = db.prepare('UPDATE sighting_pictures SET sharpness = COALESCE(?, sharpness), height_px = COALESCE(?, height_px), angle = COALESCE(?, angle), main = ? WHERE id = ?');
  const insert = db.prepare('INSERT INTO sighting_pictures (sighting_id, at, thumb, sharpness, height_px, angle, main) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const p of list) {
    const had = old.get(p.at);
    const file = saved.get(p.at);
    if (had) {
      update.run(p.sharpness, p.heightPx, p.angle, p.main ? 1 : 0, had.id);
      if (file) dropped.push(file); // sent again: the copy stored first stays
    } else if (file) {
      insert.run(sightingId, p.at, file, p.sharpness, p.heightPx, p.angle, p.main ? 1 : 0);
    }
  }
  return dropped;
}

/** The thumb files of the pictures of these sightings (to delete with them). */
export function pictureThumbs(db, sightingIds) {
  if (!sightingIds.length) return [];
  return db.prepare('SELECT thumb FROM sighting_pictures WHERE sighting_id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(sightingIds)).map((r) => r.thumb);
}

/** sighting id → its pictures, in time order. */
export function picturesOf(db, sightingIds) {
  const out = new Map();
  if (!sightingIds.length) return out;
  const rows = db.prepare(`SELECT sighting_id, at, thumb, sharpness, height_px, angle, main FROM sighting_pictures
    WHERE sighting_id IN (SELECT value FROM json_each(?)) ORDER BY sighting_id, at`).all(JSON.stringify(sightingIds));
  for (const r of rows) {
    const list = out.get(r.sighting_id) ?? [];
    list.push({ at: r.at, thumb: thumbUrl(r.thumb), sharpness: r.sharpness, heightPx: r.height_px, angle: r.angle, main: r.main === 1 });
    out.set(r.sighting_id, list);
  }
  return out;
}
