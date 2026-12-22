// What a saved recorder record looks like, and the rules every recorder repository follows
// (JSON today, Postgres later): what leaves the server, what an edit keeps, the certificate list.
import { isIsupRecorder } from '../validation.js';

/** @typedef {import('../validation.js').NvrInput & { id: string, createdAt: string, updatedAt: string }} NvrRecord */
/** @typedef {Omit<NvrRecord, 'password'|'isupKey'> & { hasIsupKey: boolean }} PublicNvr */
/**
 * A CP Plus Auto Connect certificate seen at sign-in but not approved yet (record field
 * `tlsWaiting`): no login is sent until an admin approves it (src/cpplus/autoconnect.js).
 * @typedef {{ fingerprint: string, ip: string, firstSeenAt: number, lastSeenAt: number, attempts: number }} WaitingCertificate
 */

/**
 * Removes the password and the ISUP key before data leaves the server. The page only learns
 * whether a key is saved, so the edit form can say "leave empty to keep it".
 * @param {NvrRecord} nvr
 * @returns {PublicNvr}
 */
export function toPublic(nvr) {
  const { password: _password, isupKey, ...rest } = nvr;
  return { ...rest, hasIsupKey: Boolean(isupKey) };
}

/**
 * An edit that does not mention the pinned certificate keeps it, as long as it is still the
 * same recorder (same Registration ID); "" in the edit clears it.
 */
export const keptPin = (old, value) => (value.tlsPin === undefined && old.tlsPin && old.registrationId === value.registrationId
  ? { tlsPin: old.tlsPin } : {});

/** Certificates waiting for approval stay through an edit while the Registration ID and pin do. */
export const keptWaiting = (old, value) => (old.tlsWaiting?.length && old.registrationId === value.registrationId && !value.tlsPin
  ? { tlsWaiting: old.tlsWaiting } : {});

/** Different certificates kept per recorder while it waits for approval (the latest ones). */
export const MAX_WAITING_CERTIFICATES = 3;
/** A repeat dial with the same certificate and address is written at most this often. */
const WAITING_WRITE_MS = 60_000;

/**
 * The record's waiting list with one more sign-in attempt, or null when nothing worth writing
 * changed (the same certificate from the same address within WAITING_WRITE_MS).
 * @param {readonly WaitingCertificate[]} list
 * @param {{ fingerprint: string, ip: string, at: number }} seen
 * @returns {WaitingCertificate[]|null}
 */
export function withAttempt(list, { fingerprint, ip, at }) {
  const old = list.find((w) => w.fingerprint === fingerprint);
  if (old && old.ip === ip && at - old.lastSeenAt < WAITING_WRITE_MS) return null;
  const entry = old
    ? { ...old, ip, lastSeenAt: at, attempts: old.attempts + 1 }
    : { fingerprint, ip, firstSeenAt: at, lastSeenAt: at, attempts: 1 };
  return [...list.filter((w) => w.fingerprint !== fingerprint), entry]
    .sort((a, b) => a.lastSeenAt - b.lastSeenAt)
    .slice(-MAX_WAITING_CERTIFICATES);
}


/**
 * How a recorder is reached (spec §5.1): a Hikvision recorder at another site over ISUP; one with a
 * Registration ID and no address over Auto Connect (it dials in); any other one directly.
 * @param {{ vendor?: string, host?: string, registrationId?: string }} record
 * @returns {'isup'|'autoconnect'|'direct'}
 */
export function connectionOf(record) {
  if (isIsupRecorder(record)) return 'isup';
  return !record.host && record.registrationId ? 'autoconnect' : 'direct';
}
