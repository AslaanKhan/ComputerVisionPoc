// Whole-settings backups and restore: every document the change pages use, read one at a time
// and kept with the recorder's serial number. Restore only writes to that same recorder, only
// the parts that differ now and could be read now (the rest are reported "not read"), network
// parts last and only with `confirm`; a safety backup of the settings before the restore is
// taken first. A broken link stops the restore and the parts not reached are listed.
import { IsapiError } from '../isapi/client.js';
import { NETWORK_WARNING } from './fields.js';
import { newId } from './backup-store.js';
import { checkSameDevice } from './device-identity.js';

export const PART_TEXT = Object.freeze({
  'not-read': 'Could not be read now, so it was not written.',
  'not-written': 'Not written: the link to the recorder broke before this part.',
});

/**
 * @param {{ connect: Function, brandOf: Function, backups: object, now: () => number, isLinkError: (err: unknown) => boolean }} deps
 */
export function createWholeBackups({ connect, brandOf, backups, now, isLinkError }) {
  async function take(nvr, cameraNos, note = '') {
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
    return Object.freeze({ id: snapshot.id, at: snapshot.at, note, parts: saved.length });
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
        const back = await item.read();
        results.push({ part: item.key, status: same(back, saved.doc) ? 'restored' : 'differs' });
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
    const safety = todo.length ? await take(nvr, snapshot.cameraNos ?? [], `Before restoring ${id}`) : null;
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
