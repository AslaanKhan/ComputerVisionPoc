// Keeps the ISUP gateway's list of recorder keys in step with the saved recorders.
// Each Hikvision recorder at another site has its own ISUP key, saved with the recorder here.
// The gateway holds the keys in memory only (it has no disk of its own), so the full list is
// sent at start, after every change, and again every interval in case the gateway restarted.
import { ISUP_DEVICE_ID_RE, isIsupRecorder } from '../validation.js';

const DEFAULT_INTERVAL_MS = 30_000;

/**
 * @param {{ isup: { enabled: boolean, setKeys?: (keys: { deviceId: string, key: string }[]) => Promise<void> },
 *   listRecorders: () => readonly object[]|Promise<readonly object[]>, logger?: { info: Function, warn: Function }, intervalMs?: number }} options
 */
export function createIsupKeySync({ isup, listRecorders, logger = { info() {}, warn() {} }, intervalMs = DEFAULT_INTERVAL_MS }) {
  let timer = null;
  let running = null;
  let again = false;
  let failing = false;

  const keys = async () => (await listRecorders())
    // An ID the gateway would refuse would make it reject the whole list; validation keeps them out.
    .filter((nvr) => isIsupRecorder(nvr) && nvr.isupKey && ISUP_DEVICE_ID_RE.test(nvr.registrationId))
    .map((nvr) => ({ deviceId: nvr.registrationId, key: nvr.isupKey }));

  async function send() {
    try {
      const list = await keys();
      await isup.setKeys(list);
      if (failing) logger.info(`ISUP gateway has the recorder keys again (${list.length}).`);
      failing = false;
      return true;
    } catch (err) {
      // Logged once per outage; the key values are never part of the message.
      if (!failing) logger.warn(`Could not give the ISUP gateway the recorder keys: ${err.message}. Retrying.`);
      failing = true;
      return false;
    }
  }

  /** Sends the list now; a change during a send is sent right after it. @returns {Promise<boolean>} */
  async function now() {
    if (!isup.enabled) return false;
    if (running) { again = true; return running; }
    running = (async () => {
      try {
        let ok = await send();
        while (again) { again = false; ok = await send(); }
        return ok;
      } finally {
        // Cleared in the same step as the last `again` check, so no later call can join a
        // send that has already finished.
        running = null;
      }
    })();
    return running;
  }

  return Object.freeze({
    now,
    start() {
      if (!isup.enabled || timer) return;
      now();
      timer = setInterval(now, intervalMs);
      timer.unref?.();
    },
    stop() { clearInterval(timer); timer = null; },
  });
}

/**
 * The recorder store, calling `onChange` after every add, update and remove.
 * @template {{ add: Function, update: Function, remove: Function }} S
 * @param {S} store @param {() => void} onChange @returns {S}
 */
export function notifyOnChange(store, onChange) {
  const after = (fn) => async (...args) => {
    const result = await fn(...args);
    onChange();
    return result;
  };
  return Object.freeze({ ...store, add: after(store.add), update: after(store.update), remove: after(store.remove) });
}
