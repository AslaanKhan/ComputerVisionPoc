// Turning a Hikvision recorder's Live alerts on and off. The recorder reports an event to the
// ISUP gateway only when that event's trigger notifies the "surveillance centre", so switching
// alerts on changes the recorder:
//   1. GET /ISAPI/Event/triggers, kept as a backup;
//   2. for each trigger of a chosen kind: GET its document, keep it, PUT it back with only the
//      centre notification added (the form in isup-gateway/README.md), and read it back;
//   3. switching off PUTs each changed trigger's kept document back, and reads it back.
// Triggers that already notified the centre are left alone (and are not touched when switching off).
import { IsapiError } from '../isapi/client.js';
import { putXml } from '../drivers/hikvision-cameras.js';
import { hasCenter, parseTriggerList, triggerPath, TRIGGERS_PATH, withCenter } from './triggers.js';

const bodyText = (res) => (Buffer.isBuffer(res?.body) ? res.body.toString('utf8') : String(res?.body ?? ''));
const LINK_CODES = new Set(['UNREACHABLE', 'TIMEOUT', 'CANCELLED']);

/**
 * @param {{ settings: Awaited<ReturnType<typeof import('./alert-settings.js').createAlertSettings>>, now?: () => number }} deps
 */
export function createLiveAlerts({ settings, now = Date.now }) {
  const busy = new Set();
  async function exclusive(nvrId, task) {
    if (busy.has(nvrId)) throw new IsapiError('BUSY', 'Live alerts for this recorder are being changed already.');
    busy.add(nvrId);
    try { return await task(); } finally { busy.delete(nvrId); }
  }

  const get = async (client, path) => bodyText(await client.get(path));

  /** Puts each changed trigger back; returns what is still changed. */
  async function restoreAll(nvrId, client) {
    const current = settings.get(nvrId);
    const kept = current.backup?.triggers ?? {};
    const results = [];
    const still = [];
    for (const id of current.changed) {
      const original = kept[id];
      if (!original) continue;
      try {
        await putXml(client, triggerPath(id), original);
        const back = await get(client, triggerPath(id));
        const ok = hasCenter(back) === hasCenter(original);
        results.push({ trigger: id, status: ok ? 'restored' : 'differs' });
        if (!ok) still.push(id);
      } catch (err) {
        results.push({ trigger: id, status: 'failed', message: err.message });
        still.push(id);
        if (LINK_CODES.has(err?.code)) { still.push(...current.changed.slice(current.changed.indexOf(id) + 1)); break; }
      }
    }
    await settings.set(nvrId, {
      enabled: false, types: [], changed: still, backup: still.length ? current.backup : null,
    });
    return results;
  }

  /** Adds the centre notification to one trigger and reads it back. */
  async function addCenter(nvrId, client, trigger, state) {
    const path = triggerPath(trigger.id);
    const original = await get(client, path);
    if (hasCenter(original)) return { trigger: trigger.id, status: 'already' };
    state.backup.triggers[trigger.id] = original;
    await settings.set(nvrId, state); // kept before the recorder is changed
    await putXml(client, path, withCenter(original));
    if (hasCenter(await get(client, path))) {
      state.changed.push(trigger.id);
      await settings.set(nvrId, state);
      return { trigger: trigger.id, status: 'added' };
    }
    await putXml(client, path, original).catch(() => undefined);
    return { trigger: trigger.id, status: 'not-kept' };
  }

  return Object.freeze({
    /** What the recorder's triggers report today (read only). */
    triggers: async (client) => parseTriggerList(await get(client, TRIGGERS_PATH)),

    /**
     * @param {object} nvr @param {object} client  ISAPI client (through the gateway) @param {string[]} types
     */
    enable: (nvr, client, types) => exclusive(nvr.id, async () => {
      const undone = settings.get(nvr.id).changed.length ? await restoreAll(nvr.id, client) : [];
      if (settings.get(nvr.id).changed.length) throw new IsapiError('CONFLICT', 'The earlier change could not be put back, so nothing new was changed.');
      const list = await get(client, TRIGGERS_PATH);
      const chosen = parseTriggerList(list).filter((t) => types.includes(t.kind));
      if (!chosen.length) throw new IsapiError('NOT_FOUND', 'This recorder lists no event triggers of the chosen kinds.');
      const state = { enabled: false, types, changed: [], backup: { at: now(), list, triggers: {} } };
      await settings.set(nvr.id, state);
      const results = [];
      for (const trigger of chosen) {
        try {
          results.push(await addCenter(nvr.id, client, trigger, state));
        } catch (err) {
          results.push({ trigger: trigger.id, status: 'failed', message: err.message });
          if (LINK_CODES.has(err?.code)) break;
        }
      }
      const on = results.some((r) => r.status === 'added' || r.status === 'already');
      await settings.set(nvr.id, { ...state, enabled: on });
      return Object.freeze({ enabled: on, types, results, restoredFirst: undone });
    }),

    /** Switches alerts off and puts the recorder's triggers back as they were. */
    disable: (nvr, client) => exclusive(nvr.id, async () => {
      const results = await restoreAll(nvr.id, client);
      const left = settings.get(nvr.id).changed;
      return Object.freeze({ enabled: false, results, notRestored: left });
    }),
  });
}
