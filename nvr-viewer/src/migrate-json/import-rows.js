// The rows the migration writes with its own SQL (spec §5.3): recorders (with their live-alert
// settings), views, tours, bookmarks and clips. The repositories would give new ids or new times, so
// these keep the old ids, positions and times as they are. Each kind is one system transaction; every
// insert is "on conflict do nothing", keyed by the old id, so a second run adds nothing. A row whose id
// is taken by another org is counted, never overwritten. Recorder secrets are encrypted with the org's
// key before the transaction (PGlite has one connection, src/crypto/org-keys.js).
import { randomUUID } from 'node:crypto';
import { readKeyVersion } from '../crypto/envelope.js';
import { parseClipId } from '../clips/mp4-jobs.js';
import { columnsOf, secretOf, secretPlace } from '../repos/recorder-row.js';
import { CLOCK_IN } from '../repos/pg-common.js';
import { NVR_RE } from '../repos/settings-rules.js';

/**
 * How one kind went: found in JSON, added now, there from an earlier run, held by another org (or
 * clashing with one, e.g. a device ID), and left out (it points at a recorder that is not there).
 * @typedef {{ inJson: number, added: number, already: number, otherOrg: number, leftOut: number }} Count
 * @typedef {<T>(fn: (q: import('../db/tx.js').Queryable) => Promise<T>) => Promise<T>} InSystem
 * @typedef {{ orgId: string, siteId: string }} Target
 */

/** @returns {Count} */
export const countOf = (inJson, { added = 0, already = 0, otherOrg = 0, leftOut = 0 } = {}) =>
  Object.freeze({ inJson, added, already, otherOrg, leftOut });

/** The org of each id already in a table (any org: the migration reads as nvr_system). */
async function ownersOf(q, table, column, ids) {
  if (!ids.length) return new Map();
  const { rows } = await q.query(`select ${column} as id, org_id from ${table} where ${column} = any ($1::text[])`, [ids]);
  return new Map(rows.map((r) => [String(r.id).trim(), r.org_id]));
}

/** Splits ids into those here already, those another org holds, and the new ones. */
function sortOut(items, owners, orgId) {
  const already = items.filter((i) => owners.get(i.id) === orgId).length;
  const otherOrg = items.filter((i) => owners.has(i.id) && owners.get(i.id) !== orgId).length;
  return { already, otherOrg, fresh: items.filter((i) => !owners.has(i.id)) };
}

/**
 * @param {{ inSystem: InSystem, orgKeys: { encryptField: Function }, target: Target,
 *   records: Record<string, any>[], liveAlerts: Record<string, object> }} io
 * @returns {Promise<{ recorders: Count, liveAlerts: Count }>}
 */
export async function importRecorders({ inSystem, orgKeys, target, records, liveAlerts }) {
  const valid = records.filter((r) => NVR_RE.test(String(r?.id)));
  const owners = await inSystem((q) => ownersOf(q, 'app.recorders', 'public_id', valid.map((r) => r.id)));
  const { already, otherOrg, fresh } = sortOut(valid, owners, target.orgId);
  const sealed = [];
  for (const record of fresh) {
    const rowId = randomUUID();
    const plain = secretOf(record);
    const blob = plain === null ? null : await orgKeys.encryptField(target.orgId, secretPlace(rowId), plain);
    sealed.push({ record, rowId, blob });
  }
  const now = new Date().toISOString();
  const inserted = await inSystem(async (q) => {
    const ids = new Set();
    for (const { record, rowId, blob } of sealed) {
      const columns = {
        id: rowId, public_id: record.id, org_id: target.orgId, site_id: target.siteId, ...columnsOf(record),
        secret_ciphertext: blob, secret_key_version: blob ? readKeyVersion(blob) : null,
        live_alerts: JSON.stringify(liveAlerts[record.id] ?? {}),
        created_at: record.createdAt ?? now, updated_at: record.updatedAt ?? record.createdAt ?? now,
      };
      const names = Object.keys(columns);
      const out = await q.query(`insert into app.recorders (${names.join(', ')}) values (${names.map((_, i) => `$${i + 1}`).join(', ')})
        on conflict do nothing`, Object.values(columns));
      if (out.rowCount > 0) ids.add(record.id);
    }
    return ids;
  });
  const clashed = fresh.length - inserted.size; // e.g. a device ID another org's recorder claims
  const kept = new Set(valid.map((r) => r.id));
  const alertIds = Object.keys(liveAlerts).filter((id) => kept.has(id));
  const ours = (id) => owners.get(id) === target.orgId;
  return {
    recorders: countOf(records.length, { added: inserted.size, already, otherOrg: otherOrg + clashed, leftOut: records.length - valid.length }),
    liveAlerts: countOf(Object.keys(liveAlerts).length, {
      added: alertIds.filter((id) => inserted.has(id)).length,
      already: alertIds.filter(ours).length,
      otherOrg: alertIds.filter((id) => !inserted.has(id) && !ours(id)).length,
      leftOut: Object.keys(liveAlerts).length - alertIds.length,
    }),
  };
}

/** The list tables: item -> the values after org_id and slug, and the list's name in org_list_versions. */
const LISTS = Object.freeze({
  views: {
    table: 'app.views', columns: 'name, layout, shape, focus, tiles',
    values: (v) => [v.name, v.layout, v.shape === undefined ? null : JSON.stringify(v.shape), v.focus === true, JSON.stringify(v.tiles)],
  },
  tours: {
    table: 'app.tours', columns: 'name, secs, skip_offline, steps',
    values: (t) => [t.name, t.secs, t.skipOffline, JSON.stringify(t.steps)],
  },
});

/**
 * A whole list (views or tours) with its positions, times and version.
 * @param {{ inSystem: InSystem, target: Target, list: 'views'|'tours', items: readonly any[], version: number }} io
 * @returns {Promise<Count>}
 */
export async function importList({ inSystem, target, list, items, version }) {
  const spec = LISTS[list];
  const width = spec.columns.split(',').length;
  const params = Array.from({ length: width }, (_, i) => `$${i + 3}`).join(', ');
  const added = await inSystem(async (q) => {
    let n = 0;
    for (const [position, item] of items.entries()) {
      n += (await q.query(`insert into ${spec.table} (org_id, slug, ${spec.columns}, position, updated_at)
        values ($1, $2, ${params}, $${width + 3}, coalesce($${width + 4}::timestamptz, now())) on conflict (org_id, slug) do nothing`,
      [target.orgId, item.id, ...spec.values(item), position, item.updatedAt ?? null])).rowCount;
    }
    await q.query('insert into app.org_list_versions (org_id, list, version) values ($1, $2, $3) on conflict do nothing',
      [target.orgId, list, version]);
    return n;
  });
  return countOf(items.length, { added, already: items.length - added });
}

/**
 * @param {{ inSystem: InSystem, target: Target, bookmarks: Record<string, any>[] }} io
 * @returns {Promise<Count>}
 */
export async function importBookmarks({ inSystem, target, bookmarks }) {
  return inSystem(async (q) => {
    const { already, otherOrg, fresh } = sortOut(bookmarks, await ownersOf(q, 'app.bookmarks', 'id', bookmarks.map((b) => b.id)), target.orgId);
    let added = 0;
    for (const b of fresh) {
      added += (await q.query(`insert into app.bookmarks (id, org_id, recorder_id, camera_no, start_at, end_at, note, created_at, updated_at)
        select $1, $2, r.id, $4, ${CLOCK_IN('$5')}, ${CLOCK_IN('$6')}, $7, $8, $9 from app.recorders r
        where r.org_id = $2 and r.public_id = $3
        on conflict do nothing`,
      [b.id, target.orgId, b.nvrId, b.cameraNo, b.start, b.end ?? null, b.note ?? '', b.createdAt, b.updatedAt])).rowCount;
    }
    return countOf(bookmarks.length, { added, already, otherOrg, leftOut: fresh.length - added });
  });
}

/** The camera of a clip: its note's, else from its id (a live clip's source is a stream id, camera × 100 + n). */
const cameraOf = (clip, parsed) => clip.note?.cameraNo ?? (parsed.kind === 'live' ? Math.floor(parsed.source / 100) : parsed.source);

/**
 * One row per saved video or export note, with the note's columns.
 * @param {{ inSystem: InSystem, target: Target, clips: import('./sources.js').ClipSource[] }} io
 * @returns {Promise<Count>}
 */
export async function importClips({ inSystem, target, clips }) {
  return inSystem(async (q) => {
    const { already, otherOrg, fresh } = sortOut(clips, await ownersOf(q, 'app.clips', 'id', clips.map((c) => c.id)), target.orgId);
    let added = 0;
    for (const clip of fresh) {
      const parsed = parseClipId(clip.id);
      const note = clip.note ?? {};
      const state = clip.bytes !== null || note.containedSecs !== undefined ? 'done' : 'saving';
      added += (await q.query(`insert into app.clips (id, org_id, recorder_id, recorder_public_id, camera_no, kind, state,
          start_at, end_at, recorder_name, contained_secs, partial, started_at, bytes, created_at)
        values ($1, $2, (select id from app.recorders where org_id = $2 and public_id = $3), $3, $4, $5, $6,
          ${CLOCK_IN('$7')}, ${CLOCK_IN('$8')}, $9, $10, $11, ${CLOCK_IN('$12')}, $13, coalesce($14::timestamptz, now()))
        on conflict do nothing`,
      [clip.id, target.orgId, parsed.nvrId, cameraOf(clip, parsed), parsed.kind === 'live' ? 'live' : 'export', state,
        note.start ?? null, note.end ?? null, clip.note ? note.recorderName : null, note.containedSecs ?? null,
        note.containedSecs === undefined ? null : note.partial === true, note.startedAt ?? null, clip.bytes, clip.createdAt])).rowCount;
    }
    return countOf(clips.length, { added, already, otherOrg });
  });
}
