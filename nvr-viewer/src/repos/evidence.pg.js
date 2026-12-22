// Evidence pack records in app.evidence_packs: the Postgres evidence repository (spec §3.11, §5.2).
// forScope(scope) gives the JSON repository's methods (loadAll, save, remove). The zips stay files in
// <data>/evidence. A record is the object src/evidence/packs.js saves; the fields with a column go
// there, the rest (stamp, finishedAt, files, error, anything new) into `detail`, so it reads back the
// same. A field the record does not have is listed in detail.__absent, so it stays absent.
import { PACK_ID_RE } from '../evidence/pack-id.js';
import { fromJson, writeOrgOf } from './pg-common.js';

const ABSENT = '__absent';
const NVR_ID_RE = /^[a-f0-9]{8}$/;
const ROW = 'id, clip_id, recorder_public_id, camera_no, state, step, watermark, exported_by_name, created_at, bytes, detail';

/** @param {unknown} v */
const isText = (v) => typeof v === 'string';
/** @param {unknown} v */
const isWhole = (v) => Number.isSafeInteger(v) && v >= 0;

/**
 * Record field -> [column, check, to column, from column]. A field that is missing or fails its check
 * goes to detail instead (absent fields are noted as such), and its column gets a stand-in.
 */
const FIELDS = Object.freeze({
  clipId: ['clip_id', isText],
  nvrId: ['recorder_public_id', (v) => isText(v) && NVR_ID_RE.test(v)],
  cameraNo: ['camera_no', Number.isInteger],
  state: ['state', isText],
  step: ['step', isText],
  watermark: ['watermark', (v) => typeof v === 'boolean'],
  exportedBy: ['exported_by_name', isText],
  createdAt: ['created_at', isWhole, (ms) => new Date(ms).toISOString(), (d) => new Date(d).getTime()],
  size: ['bytes', isWhole, (n) => n, (n) => Number(n)],
});
/** What a column holds when its field went to detail (the not-null ones need one). */
const STAND_IN = Object.freeze({
  clip_id: null, recorder_public_id: '00000000', camera_no: 0, state: '', step: '', watermark: false,
  exported_by_name: '', created_at: null, bytes: null,
});

/** @param {{ id: string }} record @returns {Record<string, unknown>} column -> value */
function columnsOf(record) {
  const columns = { ...STAND_IN };
  const detail = {};
  const absent = [];
  for (const [field, value] of Object.entries(record)) {
    if (field === 'id') continue;
    const spec = FIELDS[field];
    if (spec && spec[1](value)) columns[spec[0]] = spec[2] ? spec[2](value) : value;
    else detail[field] = value;
  }
  for (const field of Object.keys(FIELDS)) if (!(field in record)) absent.push(field);
  if (absent.length) detail[ABSENT] = absent;
  return { ...columns, detail: JSON.stringify(detail) };
}

/** @returns {Record<string, unknown>} the record */
function recordOf(row) {
  const { [ABSENT]: absent = [], ...detail } = fromJson(row.detail) ?? {};
  const record = { id: row.id };
  for (const [field, [column, , , fromColumn]] of Object.entries(FIELDS)) {
    if (absent.includes(field) || field in detail) continue;
    record[field] = fromColumn ? fromColumn(row[column]) : row[column];
  }
  return { ...record, ...detail };
}

const checkId = (id) => {
  if (!PACK_ID_RE.test(String(id))) throw new Error('Bad evidence pack id');
};

const UPSERT = `insert into app.evidence_packs (id, org_id, exported_by_user_id, clip_id, recorder_public_id, camera_no, state, step,
    watermark, exported_by_name, created_at, bytes, detail)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, coalesce($11::timestamptz, now()), $12, $13)
  on conflict (id) do update set clip_id = excluded.clip_id, recorder_public_id = excluded.recorder_public_id,
    camera_no = excluded.camera_no, state = excluded.state, step = excluded.step, watermark = excluded.watermark,
    exported_by_name = excluded.exported_by_name, created_at = excluded.created_at, bytes = excluded.bytes, detail = excluded.detail`;

/**
 * @param {{ db: import('../db/tx.js').Db }} deps
 */
export function createEvidencePg({ db }) {
  if (!db?.tenant) throw new TypeError('the evidence repository needs db');

  /** @param {import('./pg-common.js').Scope} scope */
  const forScope = (scope) => {
    const tx = (fn) => db.tenant(scope, fn);
    return Object.freeze({
      /** Every record the scope can see (deleted packs left out). */
      loadAll: async () => (await tx(async (q) => (await q.query(
        `select ${ROW} from app.evidence_packs where deleted_at is null order by id`,
      )).rows)).map(recordOf),
      /** Writes one record whole. @param {{ id: string }} record */
      async save(record) {
        checkId(record?.id);
        const org = writeOrgOf(scope);
        const c = columnsOf(record);
        await tx((q) => q.query(UPSERT, [record.id, org, scope.userId || null, c.clip_id, c.recorder_public_id, c.camera_no,
          c.state, c.step, c.watermark, c.exported_by_name, c.created_at, c.bytes, c.detail]));
      },
      /** @param {string} id */
      async remove(id) {
        checkId(id);
        const org = writeOrgOf(scope);
        await tx((q) => q.query('delete from app.evidence_packs where id = $1 and org_id = $2', [id, org]));
      },
    });
  };

  return Object.freeze({ forScope });
}
