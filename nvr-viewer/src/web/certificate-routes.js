// CP Plus Auto Connect certificate approval (security review 2026-12-22 HIGH-1). A recorder that
// dials in is only sent the login once the admin approved its TLS certificate here; until then
// src/cpplus/autoconnect.js notes each certificate it saw (and the address it came from) on the
// record. The admin compares the fingerprint and approves one of those, or forgets the approved
// one when a recorder was replaced or reset.
import { fail, ok, readJson } from './http-utils.js';
import { recorderParam } from './resolvers.js';

const FINGERPRINT_RE = /^[a-f0-9]{64}$/;

/** A recorder that reaches us over Auto Connect: CP Plus (or not yet known) with a Recorder ID only. */
export const isAutoConnectRecorder = (nvr) => Boolean(nvr && !nvr.host && nvr.registrationId
  && (nvr.vendor === 'cpplus' || nvr.vendor === 'auto'));

/** "AB:cd:…" or "abcd…" -> 64 lowercase hex digits, or '' when it is not a SHA-256 fingerprint. */
export function normaliseFingerprint(value) {
  const hex = String(value ?? '').trim().replace(/:/g, '').toLowerCase();
  return FINGERPRINT_RE.test(hex) ? hex : '';
}

/** What the recorder page shows: the approved certificate and the ones waiting. */
const certificateView = (nvr) => ({
  autoConnect: isAutoConnectRecorder(nvr),
  approved: nvr.tlsPin || '',
  waiting: (nvr.tlsWaiting ?? []).map(({ fingerprint, ip, firstSeenAt, lastSeenAt, attempts }) => ({
    fingerprint, ip, firstSeenAt, lastSeenAt, attempts,
  })),
});

/**
 * @param {{ store: { get: (id: string) => object|null, pinTls: Function, forgetCertificate: Function },
 *   service?: { forget?: (id: string) => void, sessions?: { dropSession?: (nvr: object) => string } } }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function certificateRoutes({ store, service = null }) {
  const find = async (res, id) => {
    const nvr = await store.get(id);
    if (!nvr) fail(res, 404, 'Recorder not found.', { code: 'NOT_FOUND' });
    return nvr;
  };
  return [
    {
      method: 'GET', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/certificate$/,
      access: { perm: 'recorders.manage', resource: recorderParam('id') },
      handler: async ({ res, params }) => {
        const nvr = await find(res, params.id);
        if (nvr) ok(res, certificateView(nvr));
      },
    },
    {
      // Approve one of the certificates that waited: only those can be approved here.
      method: 'POST', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/certificate$/,
      access: { perm: 'recorders.approveCertificate', resource: recorderParam('id') },
      handler: async ({ req, res, params }) => {
        const nvr = await find(res, params.id);
        if (!nvr) return;
        const fingerprint = normaliseFingerprint((await readJson(req))?.fingerprint);
        if (!isAutoConnectRecorder(nvr)) {
          return fail(res, 409, 'Only a CP Plus recorder at another site has a certificate to approve.', { code: 'NOT_SUPPORTED' });
        }
        if (nvr.tlsPin) {
          return fail(res, 409, 'This recorder already has an approved certificate. Forget it first to approve another.', { code: 'ALREADY_APPROVED' });
        }
        if (!fingerprint || !(nvr.tlsWaiting ?? []).some((w) => w.fingerprint === fingerprint)) {
          return fail(res, 400, 'That certificate is not one this recorder signed in with. Refresh and try again.', { code: 'VALIDATION' });
        }
        const updated = await store.pinTls(params.id, fingerprint);
        if (!updated) return fail(res, 404, 'Recorder not found.', { code: 'NOT_FOUND' });
        return ok(res, certificateView(updated));
      },
    },
    {
      // Forget the approved certificate (replaced or reset recorder): its next dial waits again.
      method: 'DELETE', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/certificate$/,
      access: { perm: 'recorders.approveCertificate', resource: recorderParam('id') },
      handler: async ({ res, params }) => {
        const nvr = await find(res, params.id);
        if (!nvr) return;
        if (!isAutoConnectRecorder(nvr)) {
          return fail(res, 409, 'Only a CP Plus recorder at another site has a certificate to forget.', { code: 'NOT_SUPPORTED' });
        }
        const updated = await store.forgetCertificate(params.id);
        if (!updated) return fail(res, 404, 'Recorder not found.', { code: 'NOT_FOUND' });
        // The session signed in with the forgotten certificate ends; the next dial waits for approval.
        service?.sessions?.dropSession?.(nvr);
        service?.forget?.(params.id);
        return ok(res, certificateView(updated));
      },
    },
  ];
}
