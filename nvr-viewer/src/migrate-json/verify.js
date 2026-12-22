// Verification of the JSON → Postgres migration (spec §5.3): everything is read back through the
// Postgres repositories (as MoreYeahs) and compared with the JSON data, field by field. Recorders are
// compared through toPublic(), and their secrets after decryption, in memory. A difference is reported
// as kind, id and field name only: never a value, so no secret can reach the terminal.
import { createViewsPg } from '../repos/views.pg.js';
import { createToursPg } from '../repos/tours.pg.js';
import { createBookmarksPg } from '../repos/bookmarks.pg.js';
import { createClipsPg } from '../repos/clips.pg.js';
import { createEvidencePg } from '../repos/evidence.pg.js';
import { createSettingsBackupsPg } from '../repos/settings-backups.pg.js';
import { createLiveAlertsPg } from '../repos/live-alerts.pg.js';
import { recordOf, secretPlace } from '../repos/recorder-row.js';
import { toPublic } from '../repos/recorder-rules.js';

/** @typedef {{ kind: string, id: string, field: string }} Mismatch */

const TIME_FIELDS = Object.freeze(new Set(['createdAt', 'updatedAt']));
const SECRET_FIELDS = Object.freeze(['password', 'isupKey']);
const OFF = Object.freeze({ enabled: false, types: [], changed: [], backup: null });

/** A time (ISO text or epoch milliseconds) as milliseconds; NaN-safe for comparing. */
const instant = (v) => String(new Date(v).getTime());

/** JSON text with object keys sorted (jsonb does not keep key order). */
const canon = (value) => JSON.stringify(value, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v));

/** A JSON value with what both stores treat as "nothing" dropped: an empty tlsWaiting. */
const normal = (record) => {
  const { tlsWaiting, ...rest } = record;
  return Array.isArray(tlsWaiting) && tlsWaiting.length === 0 ? rest : record;
};

/**
 * The fields where `actual` differs from `expected`. A time the JSON record does not have is not
 * compared (Postgres had to give it one); times are compared as instants.
 * @returns {string[]}
 */
export function differingFields(expected, actual) {
  const e = normal(expected);
  const a = normal(actual);
  const fields = [...new Set([...Object.keys(e), ...Object.keys(a)])].sort();
  return fields.filter((f) => {
    if (TIME_FIELDS.has(f)) return e[f] !== undefined && instant(e[f]) !== instant(a[f]);
    return canon(e[f]) !== canon(a[f]);
  });
}

/** Adds one mismatch per differing field (or "missing"). */
function compare(out, kind, id, expected, actual) {
  if (actual === null || actual === undefined) out.push({ kind, id, field: 'missing' });
  else for (const field of differingFields(expected, actual)) out.push({ kind, id, field });
}

/** MoreYeahs' recorders as records (secrets decrypted, kept in memory only). */
async function readRecorders(db, orgKeys, scope) {
  const rows = await db.tenant(scope, async (q) => (await q.query(`select id, public_id, name, vendor, device_kind, host,
    http_port, rtsp_port, sdk_port, use_https, device_id, username, secret_ciphertext, tls_pin, tls_waiting, extra,
    created_at, updated_at from app.recorders where org_id = $1`, [scope.orgIds[0]])).rows);
  const out = new Map();
  for (const row of rows) {
    const secret = row.secret_ciphertext
      ? (await orgKeys.decryptField(scope.orgIds[0], secretPlace(row.id), row.secret_ciphertext)).toString('utf8') : null;
    out.set(row.public_id, recordOf(row, secret));
  }
  return out;
}

function compareRecorders(out, expected, stored) {
  for (const record of expected) {
    const got = stored.get(record.id) ?? null;
    compare(out, 'recorders', record.id, toPublic(record), got && toPublic(got));
    if (got) for (const f of SECRET_FIELDS) if (record[f] !== got[f]) out.push({ kind: 'recorders', id: record.id, field: f });
  }
}

async function compareList(out, kind, repo, { items, version }) {
  const stored = new Map((await repo.list()).map((item) => [item.id, item]));
  for (const item of items) compare(out, kind, item.id, item, stored.get(item.id) ?? null);
  if ((await repo.version()) !== version) out.push({ kind, id: '-', field: 'version' });
}

/** Recorder-bound kinds: settings backups, bookmarks and alerts of recorders not in nvrs.json were left out. */
async function compareRecorderBound(out, repos, src, known) {
  for (const b of src.bookmarks.filter((x) => known.has(x.nvrId))) compare(out, 'bookmarks', b.id, b, await repos.bookmarks.get(b.id));
  for (const { nvrId, changes, snapshots } of src.settings.filter((s) => known.has(s.nvrId))) {
    const stored = await repos.settings.changes(nvrId);
    const byId = new Map(stored.map((c) => [c.id, c]));
    for (const change of changes) compare(out, 'settings changes', `${nvrId}/${change.id}`, change, byId.get(change.id) ?? null);
    if (canon(stored.map((c) => c.id)) !== canon(changes.map((c) => c.id))) out.push({ kind: 'settings changes', id: nvrId, field: 'order' });
    for (const snap of snapshots) compare(out, 'settings snapshots', `${nvrId}/${snap.id}`, snap, await repos.settings.snapshot(nvrId, snap.id));
  }
  for (const [nvrId, value] of Object.entries(src.liveAlerts).filter(([id]) => known.has(id))) {
    compare(out, 'live alerts', nvrId, { ...OFF, ...value }, await repos.liveAlerts.get(nvrId));
  }
}

async function compareFiles(out, db, scope, repos, src) {
  for (const clip of src.clips.filter((c) => c.note)) compare(out, 'clip notes', clip.id, clip.note, await repos.notes.read(clip.id));
  const ids = src.clips.map((c) => c.id);
  const rows = new Map((await db.tenant(scope, async (q) => (await q.query(
    'select id, bytes from app.clips where id = any ($1::text[])', [ids],
  )).rows)).map((r) => [r.id, { bytes: r.bytes === null ? null : Number(r.bytes) }]));
  for (const clip of src.clips) compare(out, 'clips', clip.id, { bytes: clip.bytes }, rows.get(clip.id) ?? null);
  const packs = new Map((await repos.evidence.loadAll()).map((p) => [p.id, p]));
  for (const pack of src.evidence) compare(out, 'evidence', pack.id, pack, packs.get(pack.id) ?? null);
}

/**
 * Compares everything; an empty list means identical.
 * @param {{ db: import('../db/tx.js').Db, orgKeys: any, orgId: string, sources: import('./sources.js').Sources }} io
 * @returns {Promise<Mismatch[]>}
 */
export async function verifyMigration({ db, orgKeys, orgId, sources }) {
  const scope = Object.freeze({ orgIds: Object.freeze([orgId]), writeOrgId: null, userId: null });
  const repos = {
    views: createViewsPg({ db }).forScope(scope),
    tours: createToursPg({ db }).forScope(scope),
    bookmarks: createBookmarksPg({ db }).forScope(scope),
    notes: createClipsPg({ db }).forScope(scope),
    evidence: createEvidencePg({ db }).forScope(scope),
    settings: createSettingsBackupsPg({ db, orgKeys }).forScope(scope),
    liveAlerts: createLiveAlertsPg({ db }).forScope(scope),
  };
  const out = [];
  compareRecorders(out, sources.recorders, await readRecorders(db, orgKeys, scope));
  await compareList(out, 'views', repos.views, sources.views);
  await compareList(out, 'tours', repos.tours, sources.tours);
  await compareRecorderBound(out, repos, sources, new Set(sources.recorders.map((r) => r.id)));
  await compareFiles(out, db, scope, repos, sources);
  return out;
}
