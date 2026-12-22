// Saved recorders in app.recorders: the Postgres recorder repository (spec §3.5, §5.2, §5.4).
//
// createRecordersPg() gives:
//   - forScope(scope): the repository a request uses, with the JSON repository's method names and
//     answers (async here). Reads see the scope's orgs; writes go to its write org. Row-level security
//     backs both up.
//   - byDevice, getByPublicId, allForKeySync, allForScheduler: for callers with no request (Auto Connect,
//     the ISUP key sync and alert hub, CP Plus video, the previews scheduler and warm keeper). They read
//     every org, through db.system() with the reasons SYSTEM_CALLERS gives this file.
//   - noteWaitingForDevice: the one write with no request, Auto Connect noting a certificate that waits for
//     approval on the recorder's row, in whichever org owns it (device-lookup).
//   - onWrite(listener): told after every add, edit and removal through any request-bound copy.
//
// Secrets (the login password and the ISUP key) are encrypted with the org's key, bound to the row
// (recorder-row.js). PGlite has one connection, so encryption happens before the transaction and
// decryption after it (src/crypto/org-keys.js). get() is served from a 5-second cache (recorder-cache.js).
import { randomBytes, randomUUID } from 'node:crypto';
import { readKeyVersion } from '../crypto/envelope.js';
import { columnsOf, recordOf, secretOf, secretPlace } from './recorder-row.js';
import { keptPin, keptWaiting, withAttempt } from './recorder-rules.js';
import { createRecorderCache, RECORDER_CACHE_TTL_MS } from './recorder-cache.js';
import { isUniqueViolation, writeOrgOf } from './pg-common.js';
import { createWriteListeners } from './write-listeners.js';
import { checkLimit } from '../tenancy/limits.js';

/** Attempts at a free public id (8 hex digits: a clash is rare but possible, spec §5.4). */
export const MAX_PUBLIC_ID_TRIES = 5;
const ROW = `id, public_id, org_id, name, vendor, device_kind, connection, host, http_port, rtsp_port, sdk_port,
  use_https, device_id, username, secret_ciphertext, tls_pin, tls_waiting, extra, created_at, updated_at`;

/** A refused recorder change, with a code the routes map to an answer. */
export class RecorderError extends Error {
  /** @param {'DEVICE_TAKEN'|'NO_SITE'} code @param {string} message */
  constructor(code, message) { super(message); this.name = 'RecorderError'; this.code = code; }
}

const deviceTaken = () => new RecorderError('DEVICE_TAKEN', 'Another recorder already uses this Recorder ID.');

/** `insert into app.recorders (…) values ($1, …) returning …` for the given column -> value map. */
function insertSql(columns) {
  const names = Object.keys(columns);
  return {
    sql: `insert into app.recorders (${names.join(', ')}) values (${names.map((_, i) => `$${i + 1}`).join(', ')}) returning ${ROW}`,
    params: Object.values(columns),
  };
}

/** `update app.recorders set … where id = $1 returning …` for the given column -> value map. */
function updateSql(rowId, columns) {
  const names = Object.keys(columns);
  return {
    sql: `update app.recorders set ${names.map((n, i) => `${n} = $${i + 2}`).join(', ')} where id = $1 returning ${ROW}`,
    params: [rowId, ...Object.values(columns)],
  };
}

/** The row of a public id in one org, locked for the rest of the transaction. */
const lockRow = async (q, publicId, orgId) => (await q.query(
  `select ${ROW} from app.recorders where public_id = $1 and org_id = $2 for update`, [publicId, orgId],
)).rows[0] ?? null;

/** The org's first site, where a recorder goes when the caller names none. */
async function defaultSite(q, orgId) {
  const row = (await q.query('select id from app.sites where org_id = $1 order by created_at, id limit 1', [orgId])).rows[0];
  if (!row) throw new RecorderError('NO_SITE', 'This organisation has no site to put the recorder in.');
  return row.id;
}

/**
 * The secret columns of a record, encrypted for its row; `plain` is the text, to build the answer
 * without decrypting again.
 */
async function sealSecret(orgKeys, orgId, rowId, record) {
  const plain = secretOf(record);
  if (plain === null) return { plain, columns: { secret_ciphertext: null, secret_key_version: null } };
  const blob = await orgKeys.encryptField(orgId, secretPlace(rowId), plain);
  return { plain, columns: { secret_ciphertext: blob, secret_key_version: readKeyVersion(blob) } };
}

/** The certificate columns after a certificate change, or null to leave the row. */
const TLS_CHANGES = Object.freeze({
  pinned: (fingerprint) => () => ({ pin: fingerprint, waiting: [] }),
  waiting: (seen) => (old) => {
    if (old.tlsPin) return null;
    const waiting = withAttempt(old.tlsWaiting ?? [], seen);
    return waiting ? { pin: old.tlsPin ?? null, waiting } : null;
  },
  forgotten: () => ({ pin: '', waiting: [] }),
});

/**
 * @param {{
 *   db: import('../db/tx.js').Db,
 *   system: import('../db/tx.js').SystemDb, // systemFor('src/repos/recorders.pg.js')
 *   orgKeys: import('../crypto/org-keys.js').OrgKeys,
 *   now?: () => number, newPublicId?: () => string, cacheTtlMs?: number,
 * }} deps now, newPublicId and cacheTtlMs are for tests
 */
export function createRecordersPg({
  db, system, orgKeys, now = Date.now, newPublicId = () => randomBytes(4).toString('hex'), cacheTtlMs = RECORDER_CACHE_TTL_MS,
}) {
  if (!db?.tenant || typeof system?.system !== 'function' || !orgKeys?.decryptField) throw new TypeError('the recorder repository needs db, system and orgKeys');
  const cache = createRecorderCache({ ttlMs: cacheTtlMs, now });
  const listeners = createWriteListeners();

  /** A row as the record callers see, its secret decrypted. */
  const toRecord = async (row) => {
    const blob = row.secret_ciphertext;
    const secret = blob ? (await orgKeys.decryptField(row.org_id, secretPlace(row.id), blob)).toString('utf8') : null;
    return recordOf(row, secret);
  };
  const toRecords = async (rows) => Object.freeze(await Promise.all(rows.map(toRecord)));
  /** Runs a write and drops the cache afterwards, whatever happened; `tell`: then tells the listeners. */
  const writing = async (fn, tell = false) => {
    let result;
    try { result = await fn(); } finally { cache.clear(); }
    if (tell) listeners.tell();
    return result;
  };

  const systemMethods = {
    /** The recorder that claimed a device ID (Auto Connect or ISUP), in any org, or null. */
    async byDevice(connection, deviceId) {
      const rows = await system.system('device-lookup', async (q) => (await q.query(
        `select ${ROW} from app.recorders where connection = $1 and device_id = $2`, [connection, deviceId],
      )).rows);
      return rows[0] ? toRecord(rows[0]) : null;
    },
    /** The recorder with this public id, in any org, or null (a media or alert link names only the id). */
    async getByPublicId(publicId) {
      const rows = await system.system('device-lookup', async (q) => (await q.query(
        `select ${ROW} from app.recorders where public_id = $1`, [publicId],
      )).rows);
      return rows[0] ? toRecord(rows[0]) : null;
    },
    /** Every ISUP recorder of every org, with its key: the gateway's key list. */
    allForKeySync: async () => toRecords(await system.system('device-lookup', async (q) => (await q.query(
      `select ${ROW} from app.recorders where connection = 'isup' order by created_at, public_id`,
    )).rows)),
    /** Every recorder of every org: the previews scheduler and the warm keeper. */
    allForScheduler: async () => toRecords(await system.system('scheduler', async (q) => (await q.query(
      `select ${ROW} from app.recorders order by created_at, public_id`,
    )).rows)),
    /**
     * Auto Connect, with no request: notes a certificate waiting for approval on the recorder of this public
     * id, in its own org. Nothing else on the row changes, and a pinned recorder is left alone.
     * @returns {Promise<object|null>} the record as it is now, or null for an unknown id
     */
    noteWaitingForDevice: (publicId, seen) => writing(async () => {
      const row = await system.system('device-lookup', async (q) => {
        const old = (await q.query(`select ${ROW} from app.recorders where public_id = $1 for update`, [publicId])).rows[0];
        if (!old) return null;
        const next = TLS_CHANGES.waiting(seen)(recordOf(old, null));
        if (!next) return old;
        const { sql, params } = updateSql(old.id, { tls_pin: next.pin, tls_waiting: JSON.stringify(next.waiting) });
        return (await q.query(sql, params)).rows[0];
      });
      return row ? toRecord(row) : null;
    }),
  };

  /**
   * @param {import('./pg-common.js').Scope} scope
   * @param {{ entitlements?: import('../features/entitlements.js').Entitlements }} [opts]
   *   entitlements: the write org's, from the request snapshot; adding a recorder checks limit.recorders with them
   */
  const forScope = (scope, { entitlements } = {}) => scopedRecorders({
    db, orgKeys, scope, entitlements, cache, now, newPublicId, toRecord, toRecords, writing, onWrite: listeners.onWrite,
  });

  /** Drops this process's read cache (a recorder was changed outside this repository, e.g. moved org). */
  const dropCache = () => cache.clear();

  return Object.freeze({ forScope, onWrite: listeners.onWrite, dropCache, ...systemMethods });
}

/** The request-bound methods: the JSON repository's, async. */
function scopedRecorders(ctx) {
  const { db, scope, cache, toRecord, toRecords, writing, onWrite } = ctx;
  const read = (fn) => db.tenant(scope, fn);

  return Object.freeze({
    list: async () => toRecords(await read(async (q) => (await q.query(
      `select ${ROW} from app.recorders order by created_at, public_id`,
    )).rows)),
    async get(id) {
      const hit = cache.get(id, scope.orgIds);
      if (hit) return hit;
      const readIn = cache.generation();
      const row = await read(async (q) => (await q.query(`select ${ROW} from app.recorders where public_id = $1`, [id])).rows[0]);
      if (!row) return null;
      const record = await toRecord(row);
      cache.set(row.org_id, record, readIn);
      return record;
    },
    /** The root's listeners (shared by every copy): told after adds, edits and removals. */
    onWrite,
    add: (value, opts) => writing(() => addRecorder(ctx, value, opts), true),
    update: (id, value) => writing(() => editRecorder(ctx, id, value), true),
    pinTls: (id, fingerprint) => writing(() => changeTls(ctx, id, TLS_CHANGES.pinned(fingerprint))),
    noteWaitingCertificate: (id, seen) => writing(() => changeTls(ctx, id, TLS_CHANGES.waiting(seen))),
    forgetCertificate: (id) => writing(() => changeTls(ctx, id, TLS_CHANGES.forgotten)),
    remove: (id) => writing(async () => {
      const org = writeOrgOf(scope);
      const out = await db.tenant(scope, (q) => q.query('delete from app.recorders where public_id = $1 and org_id = $2', [id, org]));
      return out.rowCount > 0;
    }, true),
  });
}

/**
 * Adds a recorder to the scope's write org (in `siteId`, or the org's first site), with a new public id;
 * a clash with another recorder's id is tried again with a new one. The org's limit.recorders is checked
 * in the same transaction, before the insert (TenancyError LIMIT_REACHED, 409).
 */
async function addRecorder(ctx, value, { siteId = null, entitlements = ctx.entitlements } = {}) {
  const { db, scope, orgKeys, now, newPublicId } = ctx;
  const org = writeOrgOf(scope);
  if (!entitlements?.get) throw new TypeError('adding a recorder needs the org\'s entitlements (limit.recorders)');
  const rowId = randomUUID();
  const stamp = new Date(now()).toISOString();
  const secret = await sealSecret(orgKeys, org, rowId, value);
  for (let attempt = 1; ; attempt += 1) {
    const record = { ...value, id: newPublicId(), createdAt: stamp, updatedAt: stamp };
    try {
      const row = await db.tenant(scope, async (q) => {
        await checkLimit(q, { orgId: org, key: 'limit.recorders', entitlements });
        const site = siteId ?? await defaultSite(q, org);
        const { sql, params } = insertSql({
          id: rowId, public_id: record.id, org_id: org, site_id: site, ...columnsOf(record), ...secret.columns,
          created_by: scope.userId || null, created_at: stamp, updated_at: stamp,
        });
        return (await q.query(sql, params)).rows[0];
      });
      return recordOf(row, secret.plain);
    } catch (err) {
      if (isUniqueViolation(err, 'recorders_public_id_key') && attempt < MAX_PUBLIC_ID_TRIES) continue;
      if (isUniqueViolation(err, 'recorders_device')) throw deviceTaken();
      throw err;
    }
  }
}

/**
 * Replaces a recorder's settings, keeping its id, createdAt and (per the rules) its certificate state.
 * updated_at moves forward (spec §3.5: it versions cached sessions). Two transactions: the row id is
 * read first, so the new secret can be encrypted for that row before the write.
 */
async function editRecorder({ db, scope, orgKeys, now }, id, value) {
  const org = writeOrgOf(scope);
  const found = await db.tenant(scope, async (q) => (await q.query(
    'select id from app.recorders where public_id = $1 and org_id = $2', [id, org],
  )).rows[0]);
  if (!found) return null;
  const secret = await sealSecret(orgKeys, org, found.id, value);
  try {
    const row = await db.tenant(scope, async (q) => {
      const oldRow = await lockRow(q, id, org);
      if (!oldRow || oldRow.id !== found.id) return null;
      const old = recordOf(oldRow, null);
      const stamp = new Date(Math.max(now(), Date.parse(old.updatedAt) + 1)).toISOString();
      const next = { ...value, ...keptPin(old, value), ...keptWaiting(old, value), id: old.id, createdAt: old.createdAt };
      const { sql, params } = updateSql(oldRow.id, { ...columnsOf(next), ...secret.columns, updated_at: stamp });
      return (await q.query(sql, params)).rows[0];
    });
    return row ? recordOf(row, secret.plain) : null;
  } catch (err) {
    if (isUniqueViolation(err, 'recorders_device')) throw deviceTaken();
    throw err;
  }
}

/**
 * Applies a certificate change to one recorder. Not an edit: updated_at stays.
 * @returns the record as it is now, or null for an unknown id
 */
async function changeTls({ db, scope, toRecord }, id, change) {
  const org = writeOrgOf(scope);
  const row = await db.tenant(scope, async (q) => {
    const old = await lockRow(q, id, org);
    if (!old) return null;
    const next = change(recordOf(old, null));
    if (!next) return old;
    const { sql, params } = updateSql(old.id, { tls_pin: next.pin, tls_waiting: JSON.stringify(next.waiting) });
    return (await q.query(sql, params)).rows[0];
  });
  return row ? toRecord(row) : null;
}
