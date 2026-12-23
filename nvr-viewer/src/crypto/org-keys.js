// The org keys service (spec §3.10). Each org has its own data key (DEK), made in the same transaction
// that creates the org, wrapped by the master key and stored in app.org_keys. Only nvr_system can read
// that table, so every read goes through db.system('crypto', …). Unwrapped keys live in the 10-minute
// DEK cache, and the org's current key version is remembered for the same time. So a rotation made by
// another process is picked up within 10 minutes, and a deleted org's key (crypto-shredding) stops
// working within 10 minutes.
//
// encryptField and decryptField bind a value to its place with the envelope's field AAD,
//   "nvr:field:<org id>:<table>:<row id>:<column>",
// and the envelope header carries the key version (authenticated). So a value copied to another row,
// column, table or org does not decrypt, and old values still decrypt after a rotation. The org id is
// in the AAD as well as in the choice of key, so a value never decrypts in another org even if two
// orgs somehow held the same key. Errors are CryptoErrors with fixed messages: they never carry key
// material, plaintext, ciphertext or an inner error.
//
// PGlite note: PGlite is one connection, so in the tests a call that has to load a key must not be
// made from inside another open transaction (it would wait for it forever). Encrypt before the
// transaction, or decrypt after it. A real pool has no such limit.
import { KeyObject } from 'node:crypto';
import {
  CryptoError, encrypt, decrypt, fieldAad, generateDek, wrapDek, unwrapDek, readKeyVersion,
} from './envelope.js';
import { createDekCache, DEK_CACHE_TTL_MS } from './dek-cache.js';

const FIRST_VERSION = 1;
const MAX_REMEMBERED_ORGS = 10_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_KEY = 'no data key for this org';
const UNKNOWN_KEK = 'data key wrapped by an unknown master key';

/**
 * @typedef {{ table: string, rowId: string, column: string }} FieldPlace where a value lives
 * @typedef {import('../db/tx.js').Queryable} Queryable
 * @typedef {{ orgId: string, version: number, wrappedDek: Uint8Array, kekId: string }} OrgKeyRow
 * @typedef {{
 *   insert: (q: Queryable, row: OrgKeyRow) => Promise<unknown>,
 *   find: (q: Queryable, orgId: string, version: number) => Promise<OrgKeyRow|null>,
 *   current: (q: Queryable, orgId: string) => Promise<OrgKeyRow|null>,
 *   latestVersion: (q: Queryable, orgId: string) => Promise<number|null>,
 * }} OrgKeyStore
 * @typedef {{ kekId: string, version: number, key: KeyObject }} MasterKey as loadMasterKey returns it
 * @typedef {{
 *   createForOrg: (q: Queryable, orgId: string) => Promise<{ version: number }>,
 *   ensureForOrg: (orgId: string) => Promise<boolean>,
 *   rotate: (orgId: string) => Promise<{ version: number }>,
 *   encryptField: (orgId: string, place: FieldPlace, value: string|Uint8Array) => Promise<Buffer>,
 *   decryptField: (orgId: string, place: FieldPlace, blob: Uint8Array) => Promise<Buffer>,
 *   forgetKeys: (orgId: string) => void,
 * }} OrgKeys
 */

/** @param {unknown} orgId */
function checkOrgId(orgId) {
  if (typeof orgId !== 'string' || !UUID.test(orgId)) throw new TypeError('org id must be a uuid');
}

/**
 * The AAD of an org's encrypted column value.
 * @param {string} orgId @param {FieldPlace} place
 * @returns {string}
 */
export function orgFieldAad(orgId, place) {
  checkOrgId(orgId);
  if (!place || typeof place !== 'object') throw new TypeError('a field place needs table, rowId and column');
  return fieldAad(orgId, place.table, place.rowId, place.column);
}

/** @param {unknown} value @returns {Buffer} */
function toPlainBuffer(value) {
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError('a field value must be a string or bytes');
}

/** @param {Record<string, any>|undefined} r @returns {OrgKeyRow|null} */
const toRow = (r) => (r ? { orgId: r.org_id, version: r.version, wrappedDek: r.wrapped_dek, kekId: r.kek_id } : null);

const COLUMNS = 'org_id, version, wrapped_dek, kek_id';

/** The app.org_keys table (spec §3.10). Every call runs in the caller's nvr_system transaction. */
export const pgOrgKeyStore = /** @type {OrgKeyStore} */ (Object.freeze({
  insert: (q, row) => q.query(
    'insert into app.org_keys (org_id, version, wrapped_dek, kek_id) values ($1, $2, $3, $4)',
    [row.orgId, row.version, row.wrappedDek, row.kekId],
  ),
  find: async (q, orgId, version) => toRow((await q.query(
    `select ${COLUMNS} from app.org_keys where org_id = $1 and version = $2`, [orgId, version],
  )).rows[0]),
  current: async (q, orgId) => toRow((await q.query(
    `select ${COLUMNS} from app.org_keys where org_id = $1 and retired_at is null order by version desc limit 1`, [orgId],
  )).rows[0]),
  latestVersion: async (q, orgId) => (await q.query(
    'select max(version) as v from app.org_keys where org_id = $1', [orgId],
  )).rows[0]?.v ?? null,
}));

/** @param {any} masterKey */
function checkMasterKey(masterKey) {
  const ok = masterKey && typeof masterKey.kekId === 'string' && Number.isInteger(masterKey.version)
    && masterKey.key instanceof KeyObject && masterKey.key.type === 'secret' && masterKey.key.symmetricKeySize === 32;
  if (!ok) throw new TypeError('org keys need the master key as loadMasterKey returns it');
}

/** Remembers each org's current key version for ttlMs; bounded, oldest out first. */
function createCurrentVersions(ttlMs, now) {
  /** @type {Map<string, { version: number, expires: number }>} */
  const entries = new Map();
  return Object.freeze({
    /** @param {string} orgId @returns {number|null} */
    get: (orgId) => {
      const hit = entries.get(orgId);
      if (hit && hit.expires > now()) return hit.version;
      entries.delete(orgId);
      return null;
    },
    /** @param {string} orgId @param {number} version */
    set: (orgId, version) => {
      entries.delete(orgId);
      entries.set(orgId, { version, expires: now() + ttlMs });
      while (entries.size > MAX_REMEMBERED_ORGS) entries.delete(entries.keys().next().value);
    },
    /** @param {string} orgId */
    delete: (orgId) => { entries.delete(orgId); },
  });
}

/**
 * @param {{
 *   db: import('../db/tx.js').SystemDb, // systemFor('src/crypto/org-keys.js'), from the composition root
 *   masterKey: MasterKey,
 *   store?: OrgKeyStore,
 *   cache?: import('./dek-cache.js').DekCache,
 *   ttlMs?: number,
 *   now?: () => number,
 * }} options store, cache, ttlMs and now can be injected for tests
 * @returns {OrgKeys}
 */
export function createOrgKeys({ db, masterKey, store = pgOrgKeyStore, cache, ttlMs = DEK_CACHE_TTL_MS, now = Date.now }) {
  if (!db || typeof db.system !== 'function') throw new TypeError('org keys need a db with system()');
  checkMasterKey(masterKey);
  const deks = cache ?? createDekCache({ ttlMs, now });
  const currentVersions = createCurrentVersions(ttlMs, now);
  const masterFor = (v) => (v === masterKey.version ? masterKey.key : null);

  /** @param {OrgKeyRow|null} row @param {string} orgId @param {number} version */
  const unwrap = (row, orgId, version) => {
    if (!row) throw new CryptoError(NO_KEY);
    if (row.kekId !== masterKey.kekId) throw new CryptoError(UNKNOWN_KEK);
    return unwrapDek(masterFor, row.wrappedDek, orgId, version);
  };

  /** The org's key of one version, to decrypt. */
  const keyOf = (orgId, version) => deks.getOrLoad(orgId, version, async () => {
    const row = await db.system('crypto', (q) => store.find(q, orgId, version));
    return unwrap(row, orgId, version);
  });

  /** The org's newest live key, to encrypt. @returns {Promise<{ version: number, key: KeyObject }>} */
  const currentKey = async (orgId) => {
    const known = currentVersions.get(orgId);
    if (known !== null) return { version: known, key: await keyOf(orgId, known) };
    const row = await db.system('crypto', (q) => store.current(q, orgId));
    if (!row) throw new CryptoError(NO_KEY);
    const key = await deks.getOrLoad(orgId, row.version, async () => unwrap(row, orgId, row.version));
    currentVersions.set(orgId, row.version);
    return { version: row.version, key };
  };

  /** Wraps a new data key of the given version and stores it, in the caller's transaction. */
  const addKey = async (q, orgId, version) => {
    const wrappedDek = wrapDek(masterKey.key, masterKey.version, generateDek(), orgId, version);
    await store.insert(q, { orgId, version, wrappedDek, kekId: masterKey.kekId });
    return { version };
  };

  /**
   * Makes the org's first data key. Call it inside the (nvr_system) transaction that inserts the org,
   * so an org never exists without its key. Nothing is cached until first use, in case of a rollback.
   */
  const createForOrg = async (q, orgId) => {
    checkOrgId(orgId);
    return addKey(q, orgId, FIRST_VERSION);
  };

  /** Gives an org made without a data key its first one. @returns {Promise<boolean>} whether it was missing */
  const ensureForOrg = async (orgId) => {
    checkOrgId(orgId);
    return db.system('crypto', async (q) => {
      if (await store.latestVersion(q, orgId) !== null) return false;
      await addKey(q, orgId, FIRST_VERSION);
      return true;
    });
  };

  /**
   * Adds key version n+1. New values use it; old values keep decrypting with theirs. Re-encrypting
   * old values and retiring the old version is the background job's work (spec §3.10).
   */
  const rotate = async (orgId) => {
    checkOrgId(orgId);
    const added = await db.system('crypto', async (q) => {
      const latest = await store.latestVersion(q, orgId);
      if (latest === null) throw new CryptoError(NO_KEY);
      return addKey(q, orgId, latest + 1);
    });
    currentVersions.delete(orgId);
    return added;
  };

  /** @returns {Promise<Buffer>} the bytes to store in the column */
  const encryptField = async (orgId, place, value) => {
    const aad = orgFieldAad(orgId, place);
    const plaintext = toPlainBuffer(value);
    const { version, key } = await currentKey(orgId);
    return encrypt(key, version, plaintext, aad);
  };

  /** @returns {Promise<Buffer>} the plaintext. @throws {CryptoError} when it isn't this place's value or the key is gone */
  const decryptField = async (orgId, place, blob) => {
    const aad = orgFieldAad(orgId, place);
    const key = await keyOf(orgId, readKeyVersion(blob));
    return decrypt(key, blob, aad);
  };

  /**
   * Forgets everything this process holds of the org's keys: the unwrapped keys of every version and
   * the current version. For the org purge (crypto-shredding), so a shredded key does not live on for
   * the cache's 10 minutes.
   */
  const forgetKeys = (orgId) => {
    checkOrgId(orgId);
    deks.deleteOrg(orgId);
    currentVersions.delete(orgId);
  };

  return Object.freeze({ createForOrg, ensureForOrg, rotate, encryptField, decryptField, forgetKeys });
}
