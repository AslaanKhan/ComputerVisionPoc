// Live alerts for browsers: events from the ISUP gateway (event-feed.js), kept only for
// recorders whose Live alerts are on and only of the chosen kinds, matched to the recorder by
// its Recorder ID. The last MAX_RECENT stay in memory; open pages get each new one. The recorders and
// the switched-on alerts are read per event (a repository may answer with a promise), one event at a
// time, so alerts keep the order the gateway sent them in.
import { alertKeyOfEvent, alertLabel } from './alert-types.js';

const MAX_RECENT = 200;
const MAX_LISTENERS = 32;

/**
 * @param {{ recorders: () => readonly object[]|Promise<readonly object[]>,
 *   enabled: () => Map<string, Set<string>>|Promise<Map<string, Set<string>>>,
 *   isIsup: (nvr: object) => boolean, logger?: { warn: Function }|null }} deps
 */
export function createAlertHub({ recorders, enabled, isIsup, logger = null }) {
  let recent = [];
  const listeners = new Set();
  /** The event being judged: the next waits for it. */
  let queue = Promise.resolve(null);

  /** The recorder whose Recorder ID sent the event. */
  const recorderOf = async (deviceId) => (await recorders()).find((n) => n.registrationId === deviceId && isIsup(n)) ?? null;

  /** One event judged: the alert it became, or null. */
  async function judge(event) {
    const kind = alertKeyOfEvent(String(event?.type ?? ''));
    if (!kind || !event.deviceId) return null;
    const nvr = await recorderOf(String(event.deviceId));
    if (!nvr || !(await enabled()).get(nvr.id)?.has(kind)) return null;
    const alert = Object.freeze({
      id: `${Number(event.seq) || 0}-${nvr.id}`,
      nvrId: nvr.id,
      recorder: nvr.name,
      cameraNo: Number.isInteger(event.channel) && event.channel > 0 ? event.channel : null,
      kind,
      label: alertLabel(kind),
      state: ['start', 'stop', 'pulse'].includes(event.state) ? event.state : 'pulse',
      time: typeof event.deviceTime === 'string' ? event.deviceTime.slice(0, 40) : '',
      receivedAt: Number.isFinite(event.receivedAt) ? event.receivedAt : Date.now(),
    });
    recent = [alert, ...recent].slice(0, MAX_RECENT);
    for (const listener of listeners) {
      try { listener(alert); } catch { listeners.delete(listener); }
    }
    return alert;
  }

  /**
   * One gateway event; resolves to the alert it became, or null when it is not wanted (or the saved
   * recorders could not be read: logged, and the event is dropped).
   * @param {{ seq?: number, deviceId?: string, type?: string, state?: string, channel?: number,
   *   deviceTime?: string, receivedAt?: number, description?: string }} event
   * @returns {Promise<object|null>}
   */
  function push(event) {
    const next = queue.then(() => judge(event)).catch((err) => {
      logger?.warn?.(`A live alert was dropped: the saved recorders could not be read (${err.message}).`);
      return null;
    });
    queue = next;
    return next;
  }

  return Object.freeze({
    push,
    /** Newest first. @param {number} [limit] */
    recent: (limit = 50) => recent.slice(0, limit),
    /** @param {(alert: object) => void} listener @returns {(() => void)|null} null when too many pages listen */
    subscribe(listener) {
      if (listeners.size >= MAX_LISTENERS) return null;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Drops a removed recorder's alerts. */
    forget: (nvrId) => { recent = recent.filter((a) => a.nvrId !== nvrId); },
  });
}
