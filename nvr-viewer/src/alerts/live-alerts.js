// Turning a Hikvision recorder's Live alerts on and off. The recorder reports an event to the
// ISUP gateway only when that event's trigger notifies the "surveillance centre", so switching
// alerts on changes the recorder:
//   1. GET /ISAPI/Event/triggers and the recorder's serial number, kept as a backup;
//   2. for each trigger of a chosen kind: GET its document and keep it, mark it as changed on
//      disk BEFORE the PUT (so a PUT whose answer is lost is still put back later), PUT it back
//      with only the centre notification added (the form in isup-gateway/README.md), read it back;
//   3. switching off goes through every kept trigger: GET it now; if it is exactly what alerts
//      wrote, PUT the kept document back; if it was changed on the recorder since, take out only
//      the centre notification (or leave it when that is gone already); read back and compare
//      the whole document.
// Triggers that already notified the centre are left alone (and are not touched when switching
// off). A backup is only written to the recorder whose serial number it was taken from.
import { IsapiError } from '../isapi/client.js';
import { putXml } from '../drivers/hikvision-cameras.js';
import { checkSameDevice, hikvisionSerial } from '../settings-change/device-identity.js';
import { hasCenter, parseTriggerList, sameDoc, triggerPath, TRIGGERS_PATH, withCenter, withoutCenter } from './triggers.js';

const bodyText = (res) => (Buffer.isBuffer(res?.body) ? res.body.toString('utf8') : String(res?.body ?? ''));
const LINK_CODES = new Set(['UNREACHABLE', 'TIMEOUT', 'CANCELLED']);
const isLinkError = (err) => LINK_CODES.has(err?.code);

/** What switching off did to one trigger. */
export const RESTORE_TEXT = Object.freeze({
  restored: 'Put back as it was.',
  unchanged: 'Already as it was; nothing was written.',
  'center-removed': 'Changed on the recorder since; only the centre notification was taken out.',
  'changed-since': 'Changed on the recorder since and no longer notifies the centre; left as it is.',
  differs: 'Written back, but the recorder read back something else. Check this trigger.',
});

/** The state without one trigger (nothing of Live alerts is left on it). */
const dropTrigger = (state, id) => {
  const { [id]: _gone, ...triggers } = state.backup?.triggers ?? {};
  return { ...state, changed: state.changed.filter((x) => x !== id), backup: state.backup ? { ...state.backup, triggers } : null };
};

/**
 * @param {{ settings: Awaited<ReturnType<typeof import('./alert-settings.js').createAlertSettings>>, now?: () => number,
 *   serialOf?: (client: object) => Promise<string> }} deps
 */
export function createLiveAlerts({ settings, now = Date.now, serialOf = hikvisionSerial }) {
  const busy = new Set();
  async function exclusive(nvrId, task) {
    if (busy.has(nvrId)) throw new IsapiError('BUSY', 'Live alerts for this recorder are being changed already.');
    busy.add(nvrId);
    try { return await task(); } finally { busy.delete(nvrId); }
  }

  const get = async (client, path) => bodyText(await client.get(path));

  /**
   * Puts one trigger back from its kept document, minding changes made on the recorder since.
   * @returns {Promise<{ status: string, done: boolean }>} done: nothing Live alerts added is left
   */
  async function restoreOne(client, id, original) {
    const path = triggerPath(id);
    const current = await get(client, path);
    if (sameDoc(current, original)) return { status: 'unchanged', done: true };
    let target;
    let status;
    if (sameDoc(current, withCenter(original))) {
      target = original;
      status = 'restored';
    } else if (hasCenter(current)) {
      target = withoutCenter(current);
      status = 'center-removed';
    } else {
      return { status: 'changed-since', done: true };
    }
    await putXml(client, path, target);
    return sameDoc(await get(client, path), target) ? { status, done: true } : { status: 'differs', done: false };
  }

  /** Puts every kept trigger back; returns one result per trigger. What is not done stays kept. */
  async function restoreAll(nvrId, client) {
    const current = await settings.get(nvrId);
    const kept = current.backup?.triggers ?? {};
    const ids = [...new Set([...current.changed, ...Object.keys(kept)])].filter((id) => kept[id]);
    if (ids.length) checkSameDevice(current.backup?.serial, await serialOf(client));
    const results = [];
    const still = [];
    for (const [i, id] of ids.entries()) {
      try {
        const back = await restoreOne(client, id, kept[id]);
        results.push({ trigger: id, status: back.status });
        if (!back.done) still.push(id);
      } catch (err) {
        results.push({ trigger: id, status: 'failed', message: err.message });
        still.push(id);
        if (isLinkError(err)) { still.push(...ids.slice(i + 1)); break; }
      }
    }
    const triggers = Object.fromEntries(still.map((id) => [id, kept[id]]));
    await settings.set(nvrId, {
      enabled: false, types: [], changed: still, backup: still.length ? { ...current.backup, triggers } : null,
    });
    return results;
  }

  /** Adds the centre notification to one trigger and reads it back. @returns {Promise<object>} result */
  async function addCenter(nvrId, client, id) {
    const path = triggerPath(id);
    const original = await get(client, path);
    if (hasCenter(original)) return { trigger: id, status: 'already' };
    const state = await settings.get(nvrId);
    const pending = {
      ...state, changed: [...state.changed, id],
      backup: { ...state.backup, triggers: { ...state.backup.triggers, [id]: original } },
    };
    await settings.set(nvrId, pending); // kept, and marked changed, before the recorder is touched
    await putXml(client, path, withCenter(original));
    if (hasCenter(await get(client, path))) return { trigger: id, status: 'added' };
    const left = await putBackOne(nvrId, client, id);
    return left ? { trigger: id, status: 'not-kept', message: left } : { trigger: id, status: 'not-kept' };
  }

  /** After a trigger did not take the change: put it back now and forget it when that worked; '' when done. */
  async function putBackOne(nvrId, client, id) {
    const state = await settings.get(nvrId);
    const original = state.backup?.triggers?.[id];
    if (!original) return '';
    const back = await restoreOne(client, id, original);
    if (back.done) {
      await settings.set(nvrId, dropTrigger(state, id));
      return '';
    }
    return `${RESTORE_TEXT[back.status]} It is put back again when alerts are turned off.`;
  }

  /** One trigger in enable(); a refusal is cleaned up at once, a broken link stops the run. */
  async function addOne(nvrId, client, trigger) {
    try {
      return { result: await addCenter(nvrId, client, trigger.id), stop: false };
    } catch (err) {
      const result = { trigger: trigger.id, status: 'failed', message: err.message };
      if (isLinkError(err)) return { result, stop: true };
      try {
        await putBackOne(nvrId, client, trigger.id);
      } catch (again) {
        return { result, stop: isLinkError(again) };
      }
      return { result, stop: false };
    }
  }

  return Object.freeze({
    /** What the recorder's triggers report today (read only). */
    triggers: async (client) => parseTriggerList(await get(client, TRIGGERS_PATH)),

    /**
     * @param {object} nvr @param {object} client  ISAPI client (through the gateway) @param {string[]} types
     */
    enable: (nvr, client, types) => exclusive(nvr.id, async () => {
      const undone = (await settings.get(nvr.id)).changed.length ? await restoreAll(nvr.id, client) : [];
      if ((await settings.get(nvr.id)).changed.length) throw new IsapiError('CONFLICT', 'The earlier change could not be put back, so nothing new was changed.');
      const list = await get(client, TRIGGERS_PATH);
      const chosen = parseTriggerList(list).filter((t) => types.includes(t.kind));
      if (!chosen.length) throw new IsapiError('NOT_FOUND', 'This recorder lists no event triggers of the chosen kinds.');
      const serial = await serialOf(client);
      await settings.set(nvr.id, { enabled: false, types, changed: [], backup: { at: now(), serial, list, triggers: {} } });
      const results = [];
      for (const trigger of chosen) {
        const { result, stop } = await addOne(nvr.id, client, trigger);
        results.push(result);
        if (stop) break;
      }
      const on = results.some((r) => r.status === 'added' || r.status === 'already');
      await settings.set(nvr.id, { ...(await settings.get(nvr.id)), enabled: on });
      return Object.freeze({ enabled: on, types, results, restoredFirst: undone });
    }),

    /** Switches alerts off and puts the recorder's triggers back as they were. */
    disable: (nvr, client) => exclusive(nvr.id, async () => {
      const results = await restoreAll(nvr.id, client);
      const left = (await settings.get(nvr.id)).changed;
      return Object.freeze({ enabled: false, results, notRestored: left });
    }),

    /** Whether triggers of this recorder are still changed (an edit of its identity must wait). */
    hasChanges: async (nvrId) => {
      const s = await settings.get(nvrId);
      return s.changed.length > 0 || Object.keys(s.backup?.triggers ?? {}).length > 0;
    },
  });
}
