// Settings changes with a way back, for CP Plus and Hikvision recorders:
//  1. read the setting's document and keep it (backup-store.js) before anything is written;
//  2. change one field and write the whole document back (adapters);
//  3. read it back: if the recorder did not take the value, put the old document back;
//  4. Undo changes the field back the same way.
// Network fields need `confirm: true`. A recorder that drops off after such a write is waited
// for (it usually re-registers within a minute) and the change says "reconnecting" meanwhile,
// then whether it came back. One change per recorder at a time.
import { IsapiError } from '../isapi/client.js';
import { fieldOf, fieldsFor, NETWORK_WARNING, publicField, validateValue } from './fields.js';
import { newId } from './backup-store.js';

const RECONNECT_WAIT_MS = 120_000;
const POLL_MS = 5_000;
/** The recorder's own refusals: anything else while writing means the link went. */
const REFUSALS = new Set(['REJECTED', 'BAD_RESPONSE', 'NOT_FOUND', 'FORBIDDEN', 'AUTH_FAILED', 'HTTP_ERROR', 'NOT_SUPPORTED', 'NOT_APPLIED']);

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
});

const isLinkError = (err) => !REFUSALS.has(err?.code);
const summary = (r) => Object.freeze({
  id: r.id, field: r.fieldId, label: r.label, cameraNo: r.cameraNo || null, from: r.fromValue, to: r.toValue,
  network: r.network, status: r.status, message: r.message ?? STATUS_TEXT[r.status] ?? '', at: r.at, undoable: r.status === 'applied',
});

/**
 * @param {{ connect: (nvr: object) => Promise<{ adapter: object, backupItems: (cameraNos: number[]) => object }>,
 *   brandOf: (nvr: object) => 'cpplus'|'hikvision'|null, backups: ReturnType<typeof import('./backup-store.js').createBackupStore>,
 *   now?: () => number, sleep?: (ms: number) => Promise<void>, reconnectWaitMs?: number, pollMs?: number, logger?: object }} deps
 */
export function createSettingsChanges({
  connect, brandOf, backups, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  reconnectWaitMs = RECONNECT_WAIT_MS, pollMs = POLL_MS, logger = null,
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

  /** Reads back and compares; on a mismatch writes `before` again. @returns {Promise<string>} status */
  async function verify(adapter, field, cameraNo, target, before) {
    const after = await adapter.read(field, cameraNo);
    if (adapter.valueOf(field, cameraNo, after) === target) return 'applied';
    try {
      await adapter.write(field, cameraNo, before);
      const again = await adapter.read(field, cameraNo);
      return adapter.same(again, before) ? 'reverted' : 'revert-failed';
    } catch {
      return 'revert-failed';
    }
  }

  /**
   * Waits for a recorder that dropped off after a network change, then checks the value.
   * Runs in the background; the record's status tells the page.
   */
  async function settle(nvr, record, field, target, doneStatus) {
    settling.add(record.id);
    const deadline = now() + reconnectWaitMs;
    try {
      while (now() < deadline) {
        await sleep(pollMs);
        let doc;
        try {
          const { adapter } = await connect(nvr);
          doc = await adapter.read(field, record.cameraNo);
          const value = adapter.valueOf(field, record.cameraNo, doc);
          const status = value === target ? doneStatus : 'not-applied';
          await save(nvr, { ...record, status });
          logger?.info?.(`Settings change ${record.id} on ${nvr.id}: recorder back, ${status}.`);
          return;
        } catch {
          // not back yet
        }
      }
      await save(nvr, { ...record, status: 'not-back', message: `${STATUS_TEXT['not-back']} (waited ${Math.round(reconnectWaitMs / 1000)} s)` });
      logger?.warn?.(`Settings change ${record.id} on ${nvr.id}: recorder not back after ${reconnectWaitMs} ms.`);
    } finally {
      settling.delete(record.id);
    }
  }

  /**
   * Writes one field and checks it, or hands over to settle() when the link drops.
   * @returns {Promise<object>} the saved record
   */
  async function writeField(nvr, adapter, field, cameraNo, current, target, record, doneStatus) {
    const next = adapter.withValue(field, cameraNo, current, target);
    try {
      await adapter.write(field, cameraNo, next);
    } catch (err) {
      if (field.network && isLinkError(err)) return startSettle(nvr, record, field, target, doneStatus);
      return save(nvr, { ...record, status: isLinkError(err) ? 'revert-failed' : 'failed', message: isLinkError(err) ? `The link to the recorder broke during the change (${err.message}). Check this setting.` : undefined });
    }
    try {
      const status = await verify(adapter, field, cameraNo, target, current);
      return save(nvr, { ...record, status: status === 'applied' ? doneStatus : status });
    } catch (err) {
      if (field.network && isLinkError(err)) return startSettle(nvr, record, field, target, doneStatus);
      throw err;
    }
  }

  async function startSettle(nvr, record, field, target, doneStatus) {
    const waiting = await save(nvr, { ...record, status: 'reconnecting' });
    settle(nvr, waiting, field, target, doneStatus).catch((err) => logger?.error?.(`Settings change ${record.id}: ${err.message}`));
    return waiting;
  }

  async function takeBackup(nvr, cameraNos, note = '') {
    const { backupItems } = await connect(nvr);
    const { items } = backupItems(cameraNos);
    const saved = [];
    for (const item of items) {
      const doc = await item.read().catch((err) => {
        if (isLinkError(err)) throw err;
        return null; // a page this recorder does not have
      });
      if (doc !== null) saved.push({ key: item.key, network: item.network, doc });
    }
    const snapshot = { id: newId(now()), at: now(), brand: brandOf(nvr), note, cameraNos, items: saved };
    await backups.saveSnapshot(nvr.id, snapshot);
    return Object.freeze({ id: snapshot.id, at: snapshot.at, note, parts: saved.length });
  }

  const needConfirm = (field, confirm) => {
    if (field.network && confirm !== true) throw Object.assign(new IsapiError('CONFIRM_REQUIRED', NETWORK_WARNING), { warning: NETWORK_WARNING });
  };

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
      needConfirm(field, confirm);
      const { adapter } = await connect(nvr);
      const before = await adapter.read(field, cameraNo);
      const fromValue = adapter.valueOf(field, cameraNo, before);
      const record = {
        id: newId(now()), nvrId: nvr.id, fieldId, label: field.label, cameraNo, network: Boolean(field.network),
        fromValue, toValue: checked.value, at: now(), before, status: 'writing',
      };
      if (fromValue === checked.value) return summary(await save(nvr, { ...record, status: 'unchanged' }));
      await save(nvr, record); // the backup is on disk before anything is written
      return summary(await writeField(nvr, adapter, field, cameraNo, before, checked.value, record, 'applied'));
    }),

    /** Puts a field back to the value it had before the change (only if nobody changed it since). */
    undo: (nvr, id, { confirm } = {}) => exclusive(nvr, async () => {
      const record = await backups.change(nvr.id, id);
      if (!record) throw new IsapiError('NOT_FOUND', 'That change is not known.');
      if (record.status !== 'applied') throw new IsapiError('CONFLICT', 'Only a change that was applied can be undone.');
      const field = fieldFor(nvr, record.fieldId);
      needConfirm(field, confirm);
      const { adapter } = await connect(nvr);
      const current = await adapter.read(field, record.cameraNo);
      if (adapter.valueOf(field, record.cameraNo, current) !== record.toValue) {
        throw new IsapiError('CONFLICT', 'This setting was changed again since; it is not undone.');
      }
      const undo = { ...record, status: 'writing' };
      return summary(await writeField(nvr, adapter, field, record.cameraNo, current, record.fromValue, undo, 'undone'));
    }),

    get: async (nvr, id) => {
      const r = await backups.change(nvr.id, id);
      return r ? summary(r) : null;
    },
    list: async (nvr) => (await backups.changes(nvr.id)).map(summary),
    isSettling: (id) => settling.has(id),

    /** A whole-settings backup: every document the change pages use, read one at a time. */
    backup: (nvr, { cameraNos = [] } = {}) => exclusive(nvr, () => takeBackup(nvr, cameraNos)),
    backupsOf: (nvr) => backups.snapshots(nvr.id),

    /**
     * Writes back every document of a backup that differs now (network ones last, and only
     * with `confirm`). Each is read back; what still differs is listed.
     */
    restore: (nvr, id, { confirm } = {}) => exclusive(nvr, async () => {
      const snapshot = await backups.snapshot(nvr.id, id);
      if (!snapshot) throw new IsapiError('NOT_FOUND', 'That backup is not known.');
      const { backupItems } = await connect(nvr);
      const { items, same } = backupItems(snapshot.cameraNos ?? []);
      const byKey = new Map(items.map((i) => [i.key, i]));
      const todo = [];
      for (const saved of snapshot.items) {
        const item = byKey.get(saved.key);
        if (!item) continue;
        const current = await item.read().catch(() => null);
        if (current === null || !same(current, saved.doc)) todo.push({ item, saved });
      }
      const network = todo.filter((t) => t.item.network);
      if (network.length && confirm !== true) {
        throw Object.assign(new IsapiError('CONFIRM_REQUIRED', NETWORK_WARNING), { warning: NETWORK_WARNING, parts: network.map((t) => t.item.key) });
      }
      const safety = todo.length ? await takeBackup(nvr, snapshot.cameraNos ?? [], `Before restoring ${id}`) : null;
      const results = [];
      for (const { item, saved } of [...todo.filter((t) => !t.item.network), ...network]) {
        try {
          await item.write(saved.doc);
          const back = await item.read();
          results.push({ part: item.key, status: same(back, saved.doc) ? 'restored' : 'differs' });
        } catch (err) {
          results.push({ part: item.key, status: item.network && isLinkError(err) ? 'reconnecting' : 'failed', message: err.message });
          if (isLinkError(err)) break;
        }
      }
      return Object.freeze({ id, unchanged: snapshot.items.length - todo.length, results, safetyBackup: safety?.id ?? null });
    }),
  });
}
