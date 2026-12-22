// Whole-settings backups and restore: every document the change pages use, read one at a time
// and kept with the recorder's serial number. Restore only writes to that same recorder, only
// the parts that differ now and could be read now (the rest are reported "not read"), network
// parts last and only with `confirm`; a safety backup of the settings before the restore is
// taken first, and nothing is written unless it holds every part to be written. Each part is
// read back until it matches (a recorder may show it only after a few seconds). A broken link
// stops the restore and the parts not reached are listed.
import { IsapiError } from '../isapi/client.js';
import { NETWORK_WARNING } from './fields.js';
import { newId } from './backup-store.js';
import { checkSameDevice } from './device-identity.js';

export const PART_TEXT = Object.freeze({
  'not-read': 'Could not be read now, so it was not written.',
  'not-written': 'Not written: the link to the recorder broke before this part.',
});
const NO_SAFETY = 'The current settings could not all be backed up first, so nothing was restored. Try again in a moment.';

/**
 * @param {{ connect: Function, brandOf: Function, backups: object, now: () => number, isLinkError: (err: unknown) => boolean,
 *   sleep?: (ms: number) => Promise<void>, settleTries?: number, settleMs?: number }} deps
 */
export function createWholeBackups({
  connect, brandOf, backups, now, isLinkError, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), settleTries = 1, settleMs = 0,
}) {
  /** Reads every part and saves the snapshot. @returns {Promise<object>} the snapshot */
  async function snapshotOf(nvr, cameraNos, note) {
    const { backupItems, serial } = await connect(nvr);
    const { items } = backupItems(cameraNos);
    const saved = [];
    for (const item of items) {
      const doc = await item.read().catch((err) => {
        if (isLinkError(err)) throw err;
        return null; // a page this recorder does not have
      });
      if (doc !== null) saved.push({ key: item.key, network: item.network, doc });
    }
    const snapshot = { id: newId(now()), at: now(), brand: brandOf(nvr), serial: await serial(), note, cameraNos, items: saved };
    await backups.saveSnapshot(nvr.id, snapshot);
    return snapshot;
  }

  async function take(nvr, cameraNos, note = '') {
    const snapshot = await snapshotOf(nvr, cameraNos, note);
    return Object.freeze({ id: snapshot.id, at: snapshot.at, note, parts: snapshot.items.length });
  }

  /** Reads a part until it matches the saved document or the tries run out. */
  async function readBackSame(item, doc, same) {
    for (let i = 0; i < settleTries; i += 1) {
      if (i) await sleep(settleMs);
      if (same(await item.read(), doc)) return true;
    }
    return false;
  }

  /** The parts that differ now, and those that could not be read (a broken link stops it all). */
  async function compare(snapshot, items, same) {
    const byKey = new Map(items.map((i) => [i.key, i]));
    const todo = [];
    const notRead = [];
    for (const saved of snapshot.items) {
      const item = byKey.get(saved.key);
      if (!item) continue;
      let current;
      try {
        current = await item.read();
      } catch (err) {
        if (isLinkError(err)) throw err; // nothing written yet
        notRead.push(saved.key);
        continue;
      }
      if (!same(current, saved.doc)) todo.push({ item, saved });
    }
    return { todo, notRead };
  }

  async function writeParts(parts, same) {
    const results = [];
    for (const [i, { item, saved }] of parts.entries()) {
      try {
        await item.write(saved.doc);
        results.push({ part: item.key, status: (await readBackSame(item, saved.doc, same)) ? 'restored' : 'differs' });
      } catch (err) {
        const link = isLinkError(err);
        results.push({ part: item.key, status: item.network && link ? 'reconnecting' : 'failed', message: err.message });
        if (link) {
          results.push(...parts.slice(i + 1).map((p) => ({ part: p.item.key, status: 'not-written', message: PART_TEXT['not-written'] })));
          break;
        }
      }
    }
    return results;
  }

  async function restore(nvr, id, { confirm } = {}) {
    const snapshot = await backups.snapshot(nvr.id, id);
    if (!snapshot) throw new IsapiError('NOT_FOUND', 'That backup is not known.');
    const { backupItems, serial } = await connect(nvr);
    checkSameDevice(snapshot.serial, await serial());
    const { items, same } = backupItems(snapshot.cameraNos ?? []);
    const { todo, notRead } = await compare(snapshot, items, same);
    const network = todo.filter((t) => t.item.network);
    if (network.length && confirm !== true) {
      throw Object.assign(new IsapiError('CONFIRM_REQUIRED', NETWORK_WARNING), { warning: NETWORK_WARNING, parts: network.map((t) => t.item.key) });
    }
    const safety = todo.length ? await snapshotOf(nvr, snapshot.cameraNos ?? [], `Before restoring ${id}`) : null;
    const unsaved = todo.filter((t) => !safety.items.some((i) => i.key === t.item.key)).map((t) => t.item.key);
    if (unsaved.length) throw Object.assign(new IsapiError('CONFLICT', `${NO_SAFETY} (${unsaved.join(', ')})`), { parts: unsaved });
    const results = [
      ...(await writeParts([...todo.filter((t) => !t.item.network), ...network], same)),
      ...notRead.map((key) => ({ part: key, status: 'not-read', message: PART_TEXT['not-read'] })),
    ];
    return Object.freeze({
      id, unchanged: snapshot.items.length - todo.length - notRead.length, results, safetyBackup: safety?.id ?? null,
    });
  }

  return Object.freeze({ take, restore });
}
