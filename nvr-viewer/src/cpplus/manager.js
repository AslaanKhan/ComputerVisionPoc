// Keeps CpplusSessions for saved recorders alive (with keepAlive) and reuses them across
// requests, mirroring how the ISAPI client is cached per recorder in nvr-service. Also
// accepts sessions opened by the Auto Connect listener, keyed by the device registration id.
import { connectDirect } from './session.js';
import { IsapiError } from '../isapi/client.js';
import { authPauseMs } from '../auth-pause.js';
import { logger as defaultLogger } from '../logger.js';
import { shortId } from './log-limit.js';

const DEFAULT_SDK_PORT = 25_001;

/** @param {object} nvr @returns {number} */
const sdkPortOf = (nvr) => Number(nvr.sdkPort) || DEFAULT_SDK_PORT;

/**
 * @param {{ timeoutMs?: number, logger?: typeof defaultLogger, now?: () => number }} [opts]
 */
export function createCpplusManager({ timeoutMs, logger = defaultLogger, now = Date.now } = {}) {
  /** @type {Map<string, { version: string, session: import('./session.js').CpplusSession }>} */
  const live = new Map();
  /** @type {Map<string, import('./session.js').CpplusSession>} registrationId -> Auto Connect session */
  const registered = new Map();
  /** @type {Map<string, Promise<import('./session.js').CpplusSession>>} "id:version" -> login in progress */
  const connecting = new Map();
  /** @type {Map<string, { version: string, refusals: number, until: number, error: Error }>} recorder id -> its refused login */
  const refused = new Map();

  /** Opens a fresh session and logs in; the caller owns its lifetime. */
  async function openOnce(nvr) {
    const session = await connectDirect({ host: nvr.host, port: sdkPortOf(nvr), timeoutMs, logger });
    try {
      await session.login(nvr.username, nvr.password);
      return session;
    } catch (err) {
      session.close();
      throw err;
    }
  }

  /** Signs in, unless the recorder refused this same login a short while ago: asking again would lock its user. */
  async function signIn(nvr) {
    const before = refused.get(nvr.id)?.version === nvr.updatedAt ? refused.get(nvr.id) : null;
    if (before && now() < before.until) throw before.error;
    try {
      const session = await openOnce(nvr);
      refused.delete(nvr.id);
      return session;
    } catch (err) {
      if (err?.code === 'AUTH_FAILED') {
        const refusals = (before?.refusals ?? 0) + 1;
        refused.set(nvr.id, { version: nvr.updatedAt, refusals, until: now() + authPauseMs(refusals), error: err });
      }
      throw err;
    }
  }

  /** Builds a kept-alive session for a saved recorder, evicting it on close. */
  async function connectKept(nvr) {
    const session = await signIn(nvr);
    session.startKeepAlive();
    session.on('close', () => {
      if (live.get(nvr.id)?.session === session) live.delete(nvr.id);
    });
    return session;
  }

  return Object.freeze({
    /** For "Test connection": open, login, return; caller must close(). */
    openOnce,

    /** A registered Auto Connect session for a device id, if one is connected. */
    registeredSession: (registrationId) => registered.get(registrationId) ?? null,

    /**
     * Before a new registration signs in: whether there is room for it. A session that still
     * answers a keepAlive within `probeMs` keeps its place (a new dial never evicts a healthy
     * session); one that does not is closed, so the recorder's redial takes over.
     * @param {string} registrationId @param {{ probeMs: number }} opts @returns {Promise<boolean>}
     */
    async makeRoom(registrationId, { probeMs }) {
      const current = registered.get(registrationId);
      if (!current || current.closed) return true;
      if (await current.probe(probeMs)) return false;
      if (registered.get(registrationId) === current) {
        logger.info(`Auto Connect session for "${shortId(registrationId)}" stopped answering; the new registration replaces it.`);
        current.close();
      }
      return true;
    },

    /**
     * Called by the Auto Connect listener when a device registers and logs in. Refused (false)
     * while another live session holds the id; see makeRoom.
     * @returns {boolean}
     */
    provide(registrationId, session) {
      const current = registered.get(registrationId);
      if (current && current !== session && !current.closed) return false;
      registered.set(registrationId, session);
      session.on('close', () => {
        if (registered.get(registrationId) === session) {
          registered.delete(registrationId);
          logger.info(`Auto Connect session for "${shortId(registrationId)}" closed; awaiting re-registration.`);
        }
      });
      return true;
    },

    /**
     * Returns a live session for a saved recorder: a registered Auto Connect session if the
     * recorder has a matching registration id, otherwise a cached direct connection.
     * @param {object} nvr
     * @returns {Promise<import('./session.js').CpplusSession>}
     */
    async acquire(nvr) {
      // A recorder with a Registration ID is reached ONLY over its Auto Connect session —
      // never by dialing its (unreachable, remote) host. Fail fast if it has not dialed in.
      if (nvr.registrationId) {
        const session = registered.get(nvr.registrationId);
        if (session) return session;
        throw new IsapiError('UNREACHABLE', "This recorder hasn't connected to this app yet. It connects on its own once it is set up to reach this app — try again in a minute.");
      }
      const cached = live.get(nvr.id);
      if (cached && cached.version === nvr.updatedAt) return cached.session;
      // Callers asking at the same moment (a wall of tiles) share one login, not one each.
      const key = `${nvr.id}:${nvr.updatedAt}`;
      if (connecting.has(key)) return connecting.get(key);
      const pending = (async () => {
        cached?.session.close();
        const session = await connectKept(nvr);
        live.set(nvr.id, { version: nvr.updatedAt, session });
        return session;
      })().finally(() => connecting.delete(key));
      connecting.set(key, pending);
      return pending;
    },

    /** Closes and forgets a recorder's direct session (Auto Connect sessions persist). */
    release(id) {
      live.get(id)?.session.close();
      live.delete(id);
      refused.delete(id);
    },

    /** Snapshot of live sessions, for diagnostics. */
    status: () => Object.freeze({ directSessions: live.size, registeredIds: [...registered.keys()] }),

    /**
     * Closes a recorder's session so it reconnects (direct) or re-registers (Auto Connect).
     * @param {object} nvr @returns {'auto-connect'|'direct'|'idle'}
     */
    dropSession(nvr) {
      if (nvr.registrationId && registered.has(nvr.registrationId)) {
        registered.get(nvr.registrationId).close();
        return 'auto-connect';
      }
      const cached = live.get(nvr.id);
      if (cached) { cached.session.close(); live.delete(nvr.id); return 'direct'; }
      return 'idle';
    },

    /** Shuts every session down. */
    stop() {
      for (const { session } of live.values()) session.close();
      for (const session of registered.values()) session.close();
      live.clear();
      registered.clear();
    },
  });
}

export { DEFAULT_SDK_PORT };
