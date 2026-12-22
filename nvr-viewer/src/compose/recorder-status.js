// Whether each recorder is online now, for the integrator fleet view (src/platform/fleet.js, spec §6
// health.fleet). Live state, never stored: a recorder at another site is online while its Auto Connect
// session (CP Plus) or its ISUP link (the gateway's device list) is up; one the server dials is what its
// last health check found (src/reachability.js). A recorder with no answer yet is left out (unknown).
import { connectionOf } from '../repos/recorder-rules.js';

/**
 * @typedef {{ online: boolean }} RecorderStatus
 * @param {{ recorders: () => Promise<readonly { id: string, registrationId?: string }[]>,
 *   reachability: { state: (id: string) => ({ up: boolean }|null) },
 *   cpplus: { registeredSession: (registrationId: string) => object|null },
 *   isup: { enabled: boolean, isConnected: (deviceId: string) => Promise<boolean> } }} deps
 *   recorders: every org's recorders (no request: the recorders root's allForScheduler)
 * @returns {(publicIds: readonly string[]) => Promise<Map<string, RecorderStatus>>}
 */
export function createRecorderStatus({ recorders, reachability, cpplus, isup }) {
  /** @returns {Promise<boolean|null>} null: not known */
  const onlineOf = async (nvr) => {
    const kind = connectionOf(nvr);
    if (kind === 'autoconnect') return cpplus.registeredSession(nvr.registrationId) !== null;
    if (kind === 'isup') {
      if (!isup.enabled) return null;
      // A gateway that does not answer says nothing about the recorder: unknown, not offline.
      return isup.isConnected(nvr.registrationId).catch(() => null);
    }
    return reachability.state(nvr.id)?.up ?? null;
  };
  return async (publicIds) => {
    const wanted = new Set(publicIds);
    const asked = (await recorders()).filter((r) => wanted.has(r.id));
    const found = await Promise.all(asked.map(async (r) => [r.id, await onlineOf(r)]));
    return new Map(found.filter(([, online]) => online !== null).map(([id, online]) => [id, Object.freeze({ online })]));
  };
}
