// Auto Connect live video (phase P2): the recorder sits behind someone else's network, so the
// video connection cannot be dialled. Instead, on the registered session we ask for a sub-link
// (RegSubLink); the recorder answers with a ConnectID it chose and, about 0.1 s later, dials
// our Auto Connect listener again, announcing that ConnectID in its first frame. The listener
// hands that socket here, to the stream waiting for it. See investigation/video-options.md §9.
//
// The sub-link is encrypted when the link is given `encryption` (the app's default,
// NVR_APP_CPPLUS_SUBLINK_TLS): plaintext AckSubChannel Encrypt:1, one plaintext OK, then TLS
// with us as the client and the certificate checked against the main session and the pin, as
// proven on the real recorder in E-V6 (§10.4; sub-link-tls.js). Without it the sub-link is
// PLAINTEXT (Encrypt:0, no preamble, no TLS), as in E-V5. Never a preamble on a sub-link.
import { IsapiError } from '../isapi/client.js';
import { deleteConnection, regSubLink, subLinkConnectId } from './f4.js';
import { encryptedBind } from './sub-link-tls.js';

/** How long a stream waits for the recorder to dial its sub-link (it took 0.12 s in E-V5). */
export const SUB_LINK_WAIT_MS = 5_000;
/** How long the DeleteObject of a sub-link that never came may take before it is given up. */
const RELEASE_WAIT_MS = 3_000;

/** "::ffff:1.2.3.4" -> "1.2.3.4"; '' when unknown. */
const addressOf = (address) => (typeof address === 'string' ? address.replace(/^::ffff:/i, '') : '');
const keyOf = (registrationId, connectId) => `${registrationId}\u0000${connectId}`;

/** A wait that a newer wait for the same ConnectID took over: that id now belongs to the newer stream. */
const replacedError = () => Object.assign(
  new IsapiError('UNREACHABLE', 'Replaced by a newer video connection request.'), { replaced: true },
);

/**
 * The sub-links streams are waiting for, by recorder and ConnectID. A connection that nobody
 * waits for (unknown, wrong recorder, wrong address, or too late) is refused by the caller.
 * @param {{ waitMs?: number }} [opts]
 */
export function createSubLinkRegistry({ waitMs = SUB_LINK_WAIT_MS } = {}) {
  /** key -> { resolve, reject, timer, remoteAddress } */
  const waiting = new Map();

  return Object.freeze({
    /**
     * Waits for the recorder's sub-link with this ConnectID.
     * @param {{ registrationId: string, connectId: string, remoteAddress?: string }} expected
     *   remoteAddress: where the main session comes from; the sub-link must come from there too.
     *   Required: without it any dialler could claim the sub-link, so the wait is refused.
     * @returns {Promise<import('node:net').Socket>}
     */
    expect({ registrationId, connectId, remoteAddress = '' }) {
      if (!addressOf(remoteAddress)) {
        return Promise.reject(new IsapiError('UNREACHABLE', "The recorder's address is not known; its video connection can't be matched. Try again in a moment."));
      }
      const key = keyOf(registrationId, connectId);
      waiting.get(key)?.reject(replacedError());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(key);
          reject(new IsapiError('TIMEOUT', "The recorder didn't open the video connection. Try again in a moment."));
        }, waitMs);
        timer.unref?.();
        const settle = (fn) => (value) => { clearTimeout(timer); waiting.delete(key); fn(value); };
        waiting.set(key, { resolve: settle(resolve), reject: settle(reject), remoteAddress: addressOf(remoteAddress) });
      });
    },

    /**
     * Offers an incoming sub-link to the stream waiting for it.
     * @param {{ registrationId: string, connectId: string, socket: import('node:net').Socket }} link
     * @returns {'taken'|'unexpected'|'wrong-address'} only 'taken' hands the socket over
     */
    offer({ registrationId, connectId, socket }) {
      const entry = waiting.get(keyOf(registrationId, connectId));
      if (!entry) return 'unexpected';
      const from = addressOf(socket.remoteAddress);
      if (!from || from !== entry.remoteAddress) return 'wrong-address';
      entry.resolve(socket);
      return 'taken';
    },

    /** How many sub-links are awaited now (diagnostics and tests). */
    get pending() { return waiting.size; },
  });
}

const withTimeout = (promise, ms) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('No answer from the recorder.')), ms);
  promise.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
});

/**
 * The media link of an Auto Connect recorder for media.js: RegSubLink, then the recorder's
 * dial-back; released with DeleteObject after the video is stopped.
 * @param {{ registry: ReturnType<typeof createSubLinkRegistry>, registrationId: string,
 *   logger: { warn: (m: string) => void },
 *   encryption?: { pinned: () => string|Promise<string>, ackWaitMs?: number, tlsWaitMs?: number,
 *     limiter?: ReturnType<typeof import('./log-limit.js').createLogLimiter> } | null }} opts
 *   encryption: encrypt the sub-link (TLS); pinned gives the recorder's stored tlsPin. null = plaintext
 * @returns {import('./media.js').MediaLink}
 */
export function autoConnectLink({ registry, registrationId, logger, encryption = null }) {
  const release = (session, connectionId) => session.f4(deleteConnection(connectionId));
  const bind = encryption ? { bind: encryptedBind({ ...encryption, registrationId, logger }) } : {};
  return Object.freeze({
    ...bind,
    async open(session) {
      const reply = await session.f4(regSubLink());
      const connectId = subLinkConnectId(reply);
      if (!connectId) throw new Error(`The recorder refused a video connection (${reply.FaultCode ?? 'no code'}).`);
      // Registered at once (same tick as the reply), before the recorder's dial-back is read.
      const arrival = registry.expect({ registrationId, connectId, remoteAddress: session.remoteAddress });
      try {
        return Object.freeze({ connectionId: connectId, socket: await arrival });
      } catch (err) {
        // Replaced: a newer stream got the same ConnectID and owns it now; releasing it would end that one.
        if (err.replaced) throw err;
        // As the platform does when the sub-link never comes: give the id back to the recorder.
        await withTimeout(release(session, connectId), RELEASE_WAIT_MS)
          .catch((e) => logger.warn(`CP Plus video: releasing video connection ${connectId} failed: ${e.message}`));
        throw err;
      }
    },
    release,
  });
}
