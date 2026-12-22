// Settings backups in app.settings_changes and app.settings_snapshots: the Postgres settings-backup
// repository (spec §3.11, §5.2). forScope(scope) gives the JSON repository's methods. The records and
// the snapshot documents may hold the recorder's own e-mail or DDNS passwords, so both are encrypted
// with the org's key, bound to their recorder, row and column; only a snapshot's summary (no
// documents) is stored in the clear. Ids are per recorder, as in the JSON folders.
//
// PGlite has one connection, so encryption happens before a write transaction and decryption after a
// read one (src/crypto/org-keys.js). updateChange therefore reads, decides and writes in two
// transactions, and the write only lands if the record is still the one that was read (else it reads
// again): a decision made on an older record never overwrites a newer status.
import { badNvrId, MAX_CHANGES, MAX_SNAPSHOTS, ID_RE, NVR_RE } from './settings-rules.js';
import { fromJson, writeOrgOf } from './pg-common.js';

const UPDATE_TRIES = 5;

/** Where an encrypted value lives, for its AAD: the recorder row, then the record id. */
const placeOf = (table, column) => (recorderId, id) => Object.freeze({ table, rowId: `${recorderId}.${id}`, column });
/** Where each encrypted field sits (the AAD): also used to re-encrypt them when a recorder moves org. */
export const CHANGE_PLACE = placeOf('settings_changes', 'record_ciphertext');
export const SNAPSHOT_PLACE = placeOf('settings_snapshots', 'document_ciphertext');

/** A snapshot's summary: everything but the documents, and how many parts there are. */
const summaryOf = ({ items = [], ...rest }) => ({ ...rest, parts: items.length });

const PRUNE_CHANGES = `delete from app.settings_changes c where c.recorder_id = $1 and c.id not in (
  select id from app.settings_changes where recorder_id = $1 order by created_at desc, id desc limit ${MAX_CHANGES})`;
const PRUNE_SNAPSHOTS = `delete from app.settings_snapshots s where s.recorder_id = $1 and s.id not in (
  select id from app.settings_snapshots where recorder_id = $1 order by id desc limit ${MAX_SNAPSHOTS})`;
const UPSERT_CHANGE = `insert into app.settings_changes (id, org_id, recorder_id, part_key, state, record_ciphertext, created_by, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, clock_timestamp())
  on conflict (recorder_id, id) do update set part_key = excluded.part_key, state = excluded.state,
    record_ciphertext = excluded.record_ciphertext`;
const UPSERT_SNAPSHOT = `insert into app.settings_snapshots (id, org_id, recorder_id, summary, document_ciphertext, created_by, created_at)
  values ($1, $2, $3, $4, $5, $6, clock_timestamp())
  on conflict (recorder_id, id) do update set summary = excluded.summary, document_ciphertext = excluded.document_ciphertext`;

/** The columns a change record fills besides its ciphertext. */
const changeColumns = (record) => ({ partKey: String(record.fieldId ?? record.key ?? ''), state: String(record.status ?? '') });

/**
 * @param {{ db: import('../db/tx.js').Db, orgKeys: import('../crypto/org-keys.js').OrgKeys }} deps
 */
export function createSettingsBackupsPg({ db, orgKeys }) {
  if (!db?.tenant || !orgKeys?.encryptField) throw new TypeError('the settings-backup repository needs db and orgKeys');

  /** @param {import('./pg-common.js').Scope} scope */
  const forScope = (scope) => {
    const tx = (fn) => db.tenant(scope, fn);
    /** The recorder of a public id the scope sees (in its write org when `writing`), or null. */
    const recorderOf = async (nvrId, writing = false) => {
      if (!NVR_RE.test(String(nvrId))) badNvrId();
      const org = writing ? writeOrgOf(scope) : null;
      return tx(async (q) => (await q.query(
        'select id, org_id from app.recorders where public_id = $1 and ($2::uuid is null or org_id = $2)', [nvrId, org],
      )).rows[0] ?? null);
    };
    /** The recorder to write under; there is nothing to back up for one that does not exist. */
    const writableRecorder = async (nvrId) => {
      const rec = await recorderOf(nvrId, true);
      if (!rec) throw new Error('That recorder does not exist.');
      return rec;
    };
    const open = async (rec, place, blob) => JSON.parse((await orgKeys.decryptField(rec.org_id, place, blob)).toString('utf8'));
    const seal = (rec, place, value) => orgKeys.encryptField(rec.org_id, place, JSON.stringify(value));
    const ctx = { tx, scope, recorderOf, writableRecorder, open, seal };
    return Object.freeze({ ...changeMethods(ctx), ...snapshotMethods(ctx) });
  };

  return Object.freeze({ forScope });
}

/** changes, change, saveChange, updateChange. */
function changeMethods({ tx, scope, recorderOf, writableRecorder, open, seal }) {
  const rowsOf = async (rec, where = '', params = []) => tx(async (q) => (await q.query(
    `select id, record_ciphertext from app.settings_changes where recorder_id = $1 ${where} order by created_at desc, id desc`,
    [rec.id, ...params],
  )).rows);
  const write = async (rec, record, swapFrom = null) => {
    const blob = await seal(rec, CHANGE_PLACE(rec.id, record.id), record);
    const { partKey, state } = changeColumns(record);
    return tx(async (q) => {
      if (swapFrom) {
        return (await q.query(`update app.settings_changes set part_key = $3, state = $4, record_ciphertext = $5
          where recorder_id = $1 and id = $2 and record_ciphertext = $6`, [rec.id, record.id, partKey, state, blob, swapFrom])).rowCount > 0;
      }
      await q.query(UPSERT_CHANGE, [record.id, rec.org_id, rec.id, partKey, state, blob, scope.userId || null]);
      await q.query(PRUNE_CHANGES, [rec.id]);
      return true;
    });
  };
  const read = async (rec, id) => {
    const row = (await rowsOf(rec, 'and id = $2', [id]))[0];
    return row ? { row, record: await open(rec, CHANGE_PLACE(rec.id, id), row.record_ciphertext) } : null;
  };

  return {
    /** @returns {Promise<object[]>} newest first */
    async changes(nvrId) {
      const rec = await recorderOf(nvrId);
      if (!rec) return [];
      return Promise.all((await rowsOf(rec)).map((r) => open(rec, CHANGE_PLACE(rec.id, r.id), r.record_ciphertext)));
    },
    async change(nvrId, id) {
      const rec = ID_RE.test(String(id)) ? await recorderOf(nvrId) : null;
      return rec ? (await read(rec, id))?.record ?? null : null;
    },
    /** Adds a change record (newest first) or replaces one with the same id where it is. */
    async saveChange(nvrId, record) {
      if (!ID_RE.test(String(record?.id))) throw new Error('Bad change id');
      await write(await writableRecorder(nvrId), record);
    },
    /** Replaces a record with what `next(record)` returns (null: leave it). @returns the record as it is now */
    async updateChange(nvrId, id, next) {
      if (!ID_RE.test(String(id))) return null;
      const rec = await writableRecorder(nvrId);
      for (let attempt = 1; attempt <= UPDATE_TRIES; attempt += 1) {
        const found = await read(rec, id);
        if (!found) return null;
        const updated = next(found.record);
        if (!updated) return found.record;
        if (await write(rec, { ...updated, id }, found.row.record_ciphertext)) return { ...updated, id };
      }
      throw new Error('The change record kept changing; try again.');
    },
  };
}

/** saveSnapshot, snapshot, snapshots, forget. */
function snapshotMethods({ tx, scope, recorderOf, writableRecorder, open, seal }) {
  return {
    async saveSnapshot(nvrId, snapshot) {
      if (!ID_RE.test(String(snapshot?.id))) throw new Error('Bad snapshot id');
      const rec = await writableRecorder(nvrId);
      const blob = await seal(rec, SNAPSHOT_PLACE(rec.id, snapshot.id), snapshot);
      await tx(async (q) => {
        await q.query(UPSERT_SNAPSHOT, [snapshot.id, rec.org_id, rec.id, JSON.stringify(summaryOf(snapshot)), blob, scope.userId || null]);
        await q.query(PRUNE_SNAPSHOTS, [rec.id]);
      });
    },
    async snapshot(nvrId, id) {
      const rec = ID_RE.test(String(id)) ? await recorderOf(nvrId) : null;
      if (!rec) return null;
      const row = await tx(async (q) => (await q.query(
        'select document_ciphertext from app.settings_snapshots where recorder_id = $1 and id = $2', [rec.id, id],
      )).rows[0]);
      return row ? open(rec, SNAPSHOT_PLACE(rec.id, id), row.document_ciphertext) : null;
    },
    /** @returns {Promise<object[]>} newest first, without the documents */
    async snapshots(nvrId) {
      const rec = await recorderOf(nvrId);
      if (!rec) return [];
      return tx(async (q) => (await q.query(
        'select summary from app.settings_snapshots where recorder_id = $1 order by id desc', [rec.id],
      )).rows.map((r) => fromJson(r.summary)));
    },
    /** Drops every backup of a recorder. */
    async forget(nvrId) {
      const rec = await recorderOf(nvrId, true);
      if (!rec) return;
      await tx(async (q) => {
        await q.query('delete from app.settings_changes where recorder_id = $1', [rec.id]);
        await q.query('delete from app.settings_snapshots where recorder_id = $1', [rec.id]);
      });
    },
  };
}
