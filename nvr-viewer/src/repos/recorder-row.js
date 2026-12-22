// How a saved recorder record (the JSON shape every caller sees) maps onto an app.recorders row and
// back (spec §3.5, §5.1). Shared by the Postgres recorder repository and the JSON → Postgres
// migration, so both store a record the same way.
//
// The mapping is lossless:
//   - a nullable column holds null when the record has no such field, and the field stays absent on
//     the way back ('' stays '');
//   - deviceKind and useHttps have not-null columns, so a record without them lists them in
//     extra.__absent, and they are left out again on the way back;
//   - the login password and the ISUP key go together, as one JSON object, into secret_ciphertext,
//     encrypted with the org's key (only the fields the record has);
//   - tlsWaiting [] and "no tlsWaiting" are the same thing (the rules never keep an empty list);
//   - every other field goes to extra, verbatim.
import { connectionOf } from './recorder-rules.js';

/** Record fields with a column of their own (or handled here); everything else goes to `extra`. */
const MAPPED = Object.freeze(new Set([
  'id', 'name', 'vendor', 'deviceKind', 'host', 'httpPort', 'rtspPort', 'sdkPort', 'useHttps', 'registrationId',
  'username', 'password', 'isupKey', 'tlsPin', 'tlsWaiting', 'createdAt', 'updatedAt',
]));
/** Nullable columns: record field -> column. */
const NULLABLE = Object.freeze([
  ['host', 'host'], ['httpPort', 'http_port'], ['rtspPort', 'rtsp_port'], ['sdkPort', 'sdk_port'],
  ['registrationId', 'device_id'], ['username', 'username'], ['tlsPin', 'tls_pin'],
]);
/** Not-null columns whose record field may be missing: field -> [column, value stored when missing]. */
const DEFAULTED = Object.freeze([['deviceKind', 'device_kind', 'recorder'], ['useHttps', 'use_https', false]]);
const ABSENT = '__absent';
const SECRET_FIELDS = Object.freeze(['password', 'isupKey']);

/** Where a recorder's secret lives, for the AAD of its encryption (spec §3.10). */
export const secretPlace = (rowId) => Object.freeze({ table: 'recorders', rowId, column: 'secret_ciphertext' });

/**
 * The secret of a record as the text to encrypt, or null when it has neither field.
 * @param {Record<string, unknown>} record @returns {string|null}
 */
export function secretOf(record) {
  const present = SECRET_FIELDS.filter((f) => record[f] !== undefined);
  return present.length ? JSON.stringify(Object.fromEntries(present.map((f) => [f, record[f]]))) : null;
}

/**
 * The columns of a record, apart from the secret, the ids, the org, the site and the timestamps.
 * @param {Record<string, any>} record
 * @returns {Record<string, unknown>} column -> value
 */
export function columnsOf(record) {
  const extra = Object.fromEntries(Object.entries(record).filter(([k]) => !MAPPED.has(k)));
  const absent = DEFAULTED.filter(([field]) => record[field] === undefined).map(([field]) => field);
  if (absent.length) extra[ABSENT] = absent;
  const columns = {
    name: record.name,
    vendor: record.vendor,
    connection: connectionOf(record),
    tls_waiting: JSON.stringify(record.tlsWaiting ?? []),
    extra: JSON.stringify(extra),
  };
  for (const [field, column] of NULLABLE) columns[column] = record[field] ?? null;
  for (const [field, column, fallback] of DEFAULTED) columns[column] = record[field] ?? fallback;
  return columns;
}

/** @param {unknown} v @returns {any} */
const parsedJson = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
/** @param {Date|string} v */
const iso = (v) => new Date(v).toISOString();

/**
 * The record of a row. `secret` is the decrypted secret text (null when the row has none).
 * @param {Record<string, any>} row @param {string|null} secret
 * @returns {Readonly<Record<string, any>>}
 */
export function recordOf(row, secret) {
  const { [ABSENT]: absent = [], ...extra } = parsedJson(row.extra) ?? {};
  const record = { ...extra, id: row.public_id, name: row.name, vendor: row.vendor };
  for (const [field, column] of DEFAULTED) if (!absent.includes(field)) record[field] = row[column];
  for (const [field, column] of NULLABLE) if (row[column] !== null && row[column] !== undefined) record[field] = row[column];
  if (secret !== null) Object.assign(record, JSON.parse(secret));
  const waiting = parsedJson(row.tls_waiting) ?? [];
  if (waiting.length) record.tlsWaiting = Object.freeze(waiting.map((w) => Object.freeze({ ...w })));
  record.createdAt = iso(row.created_at);
  record.updatedAt = iso(row.updated_at);
  return Object.freeze(record);
}
