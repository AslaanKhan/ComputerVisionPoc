// Settings changes with a way back, for CP Plus and Hikvision recorders:
//  1. read the setting's document and keep it (backup-store.js), with the recorder's serial
//     number, before anything is written;
//  2. change one field and write the whole document back (adapters);
//  3. read it back: if the recorder did not take the value, put the old document back. Some
//     recorders show a new value only after a few seconds (a CP Plus passes picture settings on
//     to the camera), so the read-back is repeated for a while before the value counts as not
//     kept (readUntil). When the
//     link breaks after the write was sent, the outcome is unknown: the value is read again a few
//     times and the old document put back on a mismatch; every change ends in a final status;
//  4. Undo is a change of its own (`undoOf`); the original is marked undone only once the
//     recorder read back the old value. Backups and undo are only written to the same recorder.
// Network fields need `confirm: true`. A recorder that drops off after such a write is waited
// for (it usually re-registers within a minute) and the change says "reconnecting" meanwhile,
// then whether it came back. One change per recorder at a time. Whole-settings backups and
// restore: whole-backup.js.
import { IsapiError } from '../isapi/client.js';
import { fieldOf, fieldsFor, NETWORK_WARNING, publicField, SUBNET_MASK, subnetWarning, validateValue } from './fields.js';
import { newId } from './backup-store.js';
import { checkSameDevice } from './device-identity.js';
import { createWholeBackups } from './whole-backup.js';
import { partKey } from './part-keys.js';

const RECONNECT_WAIT_MS = 120_000;
const POLL_MS = 5_000;
const READ_TRIES = 3;
const READ_RETRY_MS = 2_000;
/** Read-backs after a write before the recorder counts as not having kept it (up to ~14 s). */
const SETTLE_TRIES = 8;
const SETTLE_MS = 2_000;
/** The recorder's own refusals: anything else while writing means the link went. */
const REFUSALS = new Set(['REJECTED', 'BAD_RESPONSE', 'NOT_FOUND', 'FORBIDDEN', 'AUTH_FAILED', 'HTTP_ERROR', 'NOT_SUPPORTED', 'NOT_APPLIED']);
const RUNNING = new Set(['writing', 'reconnecting']);

export const STATUS_TEXT = Object.freeze({
  applied: 'Changed. The recorder read back the new value.',
  unchanged: 'Already set to that value; nothing was written.',
  reverted: 'The recorder did not keep the new value, so the previous settings were put back.',
  'revert-failed': 'The recorder did not keep the new value and putting the previous settings back failed. Check this setting on the recorder.',
  failed: 'The recorder refused the change; nothing was changed.',
  reconnecting: 'The recorder is reconnecting after the change…',
  'not-back': 'The recorder has not come back after the change. It may now use a new address or port; check it on site.',
  'not-applied': 'The recorder came back without the change.',
  undone: 'Undone. The recorder read back the previous value.',
  unknown: 'The link to the recorder broke after the change was sent, so it is not known whether the recorder kept it. Check this setting on the recorder.',
});
const STALE_TEXT = 'The app stopped while this change was running, so how it ended is not known. Check this setting on the recorder.';
const KEPT_LATE = 'The recorder showed the new value only after a while; it has it now.';
const SUPERSEDED_TEXT = 'A restore of all settings wrote this setting since, so this change is no longer undone on its own.';
const LINK_KEPT_OLD = 'The link broke during the change; the recorder still has the previous value.';

export const isLinkError = (err) => !REFUSALS.has(err?.code);
const summary = (r) => Object.freeze({
  id: r.id, field: r.fieldId, label: r.label, cameraNo: r.cameraNo || null, from: r.fromValue, to: r.toValue,
  network: r.network, status: r.status, message: r.supersededBy ? SUPERSEDED_TEXT : (r.message ?? STATUS_TEXT[r.status] ?? ''), at: r.at,
  undoable: r.status === 'applied' && !r.undoOf && !r.supersededBy, undoOf: r.undoOf ?? null,
  superseded: Boolean(r.supersededBy),
});
/** Parts a restore sent a write for (whether or not it read back the same). */
const WRITTEN = new Set(['restored', 'differs', 'failed', 'reconnecting']);

/**
 * @param {{ connect: (nvr: object) => Promise<{ adapter: object, backupItems: (cameraNos: number[]) => object, serial: () => Promise<string> }>,
 *   brandOf: (nvr: object) => 'cpplus'|'hikvision'|null, backups: ReturnType<typeof import('./backup-store.js').createBackupStore>,
 *   now?: () => number, sleep?: (ms: number) => Promise<void>, reconnectWaitMs?: number, pollMs?: number,
 *   readRetryMs?: number, settleTries?: number, settleMs?: number, logger?: object }} deps
 */
export function createSettingsChanges({
  connect, brandOf, backups, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  reconnectWaitMs = RECONNECT_WAIT_MS, pollMs = POLL_MS, readRetryMs = READ_RETRY_MS,
  settleTries = SETTLE_TRIES, settleMs = SETTLE_MS, logger = null,
}) {
  const busy = new Set();
  const settling = new Set();

  async function exclusive(nvr, task) {
    if (busy.has(nvr.id)) throw new IsapiError('BUSY', 'Another change to this recorder is still running. Try again when it has finished.');
    busy.add(nvr.id);
    try { return await task(); } finally { busy.delete(nvr.id); }
  }

  function fieldFor(nvr, fieldId) {
    const brand = brandOf(nvr);
    if (!brand) throw new IsapiError('NOT_SUPPORTED', "Settings of this recorder can't be changed here.");
    const field = fieldOf(brand, fieldId);
    if (!field) throw new IsapiError('NOT_FOUND', 'That setting cannot be changed on this recorder.');
    return field;
  }

  const save = async (nvr, record) => { await backups.saveChange(nvr.id, record); return record; };

  /**
   * Saves the final status. A verified undo marks the change it undid as undone.
   * @param {{ nvr: object, record: object, doneStatus: string }} job @param {{ status: string, message?: string }} outcome
   */
  async function finish(job, { status, message }) {
    const { nvr, record, doneStatus } = job;
    const final = status === 'applied' ? doneStatus : status;
    const saved = await save(nvr, { ...record, status: final, ...(message ? { message } : {}) });
    if (record.undoOf && final === 'undone') {
      const original = await backups.change(nvr.id, record.undoOf);
      if (original) await save(nvr, { ...original, status: 'undone', undoneBy: record.id });
    }
    return saved;
  }

  /**
   * Reads the document until `done(doc)` holds or the tries run out; the recorder may show a
   * written value only after a few seconds. @returns {Promise<boolean>} whether it held
   */
  async function readUntil(adapter, field, cameraNo, done) {
    for (let i = 0; i < settleTries; i += 1) {
      if (i) await sleep(settleMs);
      if (done(await adapter.read(field, cameraNo))) return true;
    }
    return false;
  }

  /**
   * Writes the document from before the change again. A recorder that shows values late may
   * still be showing the old one while the new one is on its way (and may drop this write), so
   * the last of all the read-backs decides: the old document is reverted, the new value means
   * the recorder kept the change after all (applied, undoable).
   */
  async function revert({ adapter, field, cameraNo, current, target }) {
    try {
      await adapter.write(field, cameraNo, current);
      let doc;
      for (let i = 0; i < settleTries; i += 1) {
        if (i) await sleep(settleMs);
        doc = await adapter.read(field, cameraNo);
      }
      if (adapter.same(doc, current)) return { status: 'reverted' };
      if (adapter.valueOf(field, cameraNo, doc) === target) return { status: 'applied', message: KEPT_LATE };
      return { status: 'revert-failed' };
    } catch (err) {
      return { status: 'revert-failed', message: `${STATUS_TEXT['revert-failed']} (${err.message})` };
    }
  }

  /** Reads back and compares; on a mismatch writes the old document again. */
  async function verify(job) {
    const { adapter, field, cameraNo, target } = job;
    if (await readUntil(adapter, field, cameraNo, (doc) => adapter.valueOf(field, cameraNo, doc) === target)) return { status: 'applied' };
    return revert(job);
  }

  /**
   * The link broke after the write was sent: reads the value again (a fresh connection each
   * try). The target value counts as applied (still undoable); anything else is put back.
   */
  async function checkAfterBreak(job) {
    for (let i = 0; i < READ_TRIES; i += 1) {
      if (i) await sleep(readRetryMs);
      let adapter;
      let doc;
      try {
        ({ adapter } = await connect(job.nvr));
        doc = await adapter.read(job.field, job.cameraNo);
      } catch {
        continue;
      }
      if (adapter.valueOf(job.field, job.cameraNo, doc) === job.target) return { status: 'applied' };
      if (adapter.same(doc, job.current)) return { status: 'not-applied', message: LINK_KEPT_OLD };
      return revert({ ...job, adapter });
    }
    return { status: 'unknown' };
  }

  /**
   * Waits for a recorder that dropped off after a network change, then checks the value.
   * Runs in the background; the record's status tells the page. Always ends in a final status.
   */
  async function settle(job) {
    const { nvr, record, field, target } = job;
    settling.add(record.id);
    const deadline = now() + reconnectWaitMs;
    try {
      while (now() < deadline) {
        await sleep(pollMs);
        let value;
        try {
          const { adapter } = await connect(nvr);
          value = adapter.valueOf(field, record.cameraNo, await adapter.read(field, record.cameraNo));
        } catch {
          continue; // not back yet
        }
        await finish(job, { status: value === target ? 'applied' : 'not-applied' });
        logger?.info?.(`Settings change ${record.id} on ${nvr.id}: recorder back.`);
        return;
      }
      await finish(job, { status: 'not-back', message: `${STATUS_TEXT['not-back']} (waited ${Math.round(reconnectWaitMs / 1000)} s)` });
      logger?.warn?.(`Settings change ${record.id} on ${nvr.id}: recorder not back after ${reconnectWaitMs} ms.`);
    } catch (err) {
      logger?.error?.(`Settings change ${record.id}: ${err.message}`);
      await finish(job, { status: 'unknown' }).catch(() => undefined);
    } finally {
      settling.delete(record.id);
    }
  }

  async function startSettle(job) {
    const waiting = await save(job.nvr, { ...job.record, status: 'reconnecting' });
    settle({ ...job, record: waiting });
    return waiting;
  }

  /**
   * Writes one field and checks it; every path ends in a final status (or "reconnecting",
   * handed to settle()).
   * @param {{ nvr: object, adapter: object, field: object, cameraNo: number, current: unknown,
   *   target: unknown, record: object, doneStatus: string }} job
   */
  async function writeField(job) {
    const { adapter, field, cameraNo, current, target } = job;
    let next;
    try {
      next = adapter.withValue(field, cameraNo, current, target);
    } catch (err) {
      return finish(job, { status: 'failed', message: err.message });
    }
    try {
      await adapter.write(field, cameraNo, next);
    } catch (err) {
      if (!isLinkError(err)) return finish(job, { status: 'failed' });
      return field.network ? startSettle(job) : finish(job, await checkAfterBreak(job));
    }
    try {
      return await finish(job, await verify(job));
    } catch (err) {
      if (field.network && isLinkError(err)) return startSettle(job);
      return finish(job, await checkAfterBreak(job));
    }
  }

  const isStale = (nvr, r) => RUNNING.has(r.status) && !busy.has(nvr.id) && !settling.has(r.id);

  /**
   * A record left running by an app that stopped is closed as unknown. Decided again on the
   * record as it is in the store's write queue: a change that ended while this read was on its
   * way (a reconnect wait finishing) keeps its final status.
   */
  async function resolveStale(nvr, record) {
    if (!isStale(nvr, record)) return record;
    const now = await backups.updateChange(nvr.id, record.id, (current) => (isStale(nvr, current) ? { ...current, status: 'unknown', message: STALE_TEXT } : null));
    return now ?? record;
  }

  /** The confirmation for a network field, with a subnet warning when the gateway would sit outside it. */
  function needConfirm(nvr, field, confirm, { adapter, doc, value } = {}) {
    if (!field.network || confirm === true) return;
    const note = doc === undefined ? '' : subnetNote(brandOf(nvr), adapter, field, doc, value);
    const warning = note ? `${NETWORK_WARNING} ${note}` : NETWORK_WARNING;
    throw Object.assign(new IsapiError('CONFIRM_REQUIRED', warning), { warning });
  }

  function subnetNote(brand, adapter, field, doc, value) {
    if (!['ipAddress', 'gateway'].includes(field.id) || !brand) return '';
    const read = (f) => (f ? adapter.valueOf(f, 0, doc) : undefined);
    return subnetWarning({
      ip: field.id === 'ipAddress' ? value : read(fieldOf(brand, 'ipAddress')),
      gateway: field.id === 'gateway' ? value : read(fieldOf(brand, 'gateway')),
      mask: read(SUBNET_MASK[brand]),
    });
  }

  /**
   * After a restore: applied changes whose part it wrote are marked superseded, so the page no
   * longer offers an Undo that would put back a value from before the restore.
   */
  async function supersede(nvr, restoreId, results) {
    const brand = brandOf(nvr);
    const written = new Set(results.filter((r) => WRITTEN.has(r.status)).map((r) => r.part));
    if (!brand || !written.size) return;
    for (const r of await backups.changes(nvr.id)) {
      if (r.status !== 'applied' || r.undoOf || r.supersededBy) continue;
      const field = fieldOf(brand, r.fieldId);
      if (field && written.has(partKey(brand, field, r.cameraNo || 0))) await save(nvr, { ...r, supersededBy: restoreId });
    }
  }

  const whole = createWholeBackups({
    connect, brandOf, backups, now, isLinkError, sleep, settleTries, settleMs,
  });

  return Object.freeze({
    /** The settings this recorder may change (none for brands without an adapter). */
    fields: (nvr) => {
      const brand = brandOf(nvr);
      return brand ? fieldsFor(brand).map(publicField) : [];
    },

    /** Current values of the recorder's (or one camera's) fields, one document read at a time. */
    async values(nvr, { cameraNo = 0 } = {}) {
      const brand = brandOf(nvr);
      if (!brand) return {};
      const scope = cameraNo ? 'camera' : 'recorder';
      const { adapter } = await connect(nvr);
      const docs = new Map();
      const out = {};
      for (const field of fieldsFor(brand).filter((f) => f.scope === scope)) {
        const key = JSON.stringify(field[brand].table ?? field[brand].path(cameraNo)) + (field[brand].channel ?? '');
        if (!docs.has(key)) docs.set(key, await adapter.read(field, cameraNo).catch(() => null));
        const doc = docs.get(key);
        const value = doc === null ? undefined : adapter.valueOf(field, cameraNo, doc);
        if (value !== undefined) out[field.id] = value;
      }
      return out;
    },

    /** @param {object} nvr @param {{ field: string, cameraNo?: number, value: unknown, confirm?: boolean }} request */
    change: (nvr, { field: fieldId, cameraNo = 0, value, confirm }) => exclusive(nvr, async () => {
      const field = fieldFor(nvr, fieldId);
      if ((field.scope === 'camera') !== (cameraNo > 0)) throw new IsapiError('VALIDATION', field.scope === 'camera' ? 'Choose a camera.' : 'This is a recorder setting.');
      const checked = validateValue(field, value);
      if (checked.error) throw new IsapiError('VALIDATION', checked.error);
      const { adapter, serial } = await connect(nvr);
      const before = await adapter.read(field, cameraNo);
      needConfirm(nvr, field, confirm, { adapter, doc: before, value: checked.value });
      const fromValue = adapter.valueOf(field, cameraNo, before);
      const record = {
        id: newId(now()), nvrId: nvr.id, fieldId, label: field.label, cameraNo, network: Boolean(field.network),
        fromValue, toValue: checked.value, at: now(), before, status: 'writing',
      };
      if (fromValue === checked.value) return summary(await save(nvr, { ...record, status: 'unchanged' }));
      const withSerial = await save(nvr, { ...record, serial: await serial() }); // kept before anything is written
      return summary(await writeField({
        nvr, adapter, field, cameraNo, current: before, target: checked.value, record: withSerial, doneStatus: 'applied',
      }));
    }),

    /** Puts a field back to the value it had before the change (only if nobody changed it since). */
    undo: (nvr, id, { confirm } = {}) => exclusive(nvr, async () => {
      const record = await backups.change(nvr.id, id);
      if (!record) throw new IsapiError('NOT_FOUND', 'That change is not known.');
      if (record.undoOf) throw new IsapiError('CONFLICT', 'An undo is not undone again; change the setting instead.');
      if (record.status !== 'applied') throw new IsapiError('CONFLICT', 'Only a change that was applied can be undone.');
      if (record.supersededBy) throw new IsapiError('CONFLICT', SUPERSEDED_TEXT);
      const field = fieldFor(nvr, record.fieldId);
      needConfirm(nvr, field, confirm);
      const { adapter, serial } = await connect(nvr);
      const current = await adapter.read(field, record.cameraNo);
      if (adapter.valueOf(field, record.cameraNo, current) !== record.toValue) {
        throw new IsapiError('CONFLICT', 'This setting was changed again since; it is not undone.');
      }
      const deviceSerial = await serial();
      checkSameDevice(record.serial, deviceSerial);
      const undo = await save(nvr, {
        id: newId(now()), nvrId: nvr.id, fieldId: record.fieldId, label: record.label, cameraNo: record.cameraNo,
        network: record.network, fromValue: record.toValue, toValue: record.fromValue, at: now(), before: current,
        status: 'writing', serial: deviceSerial, undoOf: record.id,
      });
      return summary(await writeField({
        nvr, adapter, field, cameraNo: record.cameraNo, current, target: record.fromValue, record: undo, doneStatus: 'undone',
      }));
    }),

    get: async (nvr, id) => {
      const r = await backups.change(nvr.id, id);
      return r ? summary(await resolveStale(nvr, r)) : null;
    },
    list: async (nvr) => {
      const out = [];
      for (const r of await backups.changes(nvr.id)) out.push(summary(await resolveStale(nvr, r)));
      return out;
    },
    isSettling: (id) => settling.has(id),

    /** A whole-settings backup: every document the change pages use, read one at a time. */
    backup: (nvr, { cameraNos = [] } = {}) => exclusive(nvr, () => whole.take(nvr, cameraNos)),
    backupsOf: (nvr) => backups.snapshots(nvr.id),
    /** Writes back a whole-settings backup (whole-backup.js). */
    restore: (nvr, id, { confirm } = {}) => exclusive(nvr, async () => {
      const done = await whole.restore(nvr, id, { confirm });
      await supersede(nvr, id, done.results);
      return done;
    }),
  });
}
