/**
 * The approval requests this browser has sent (spec §11.4): when an organisation requires approval, the
 * first Enter or View as only asks its owners (202 {approvalRequestId}). Once one of them approves, the
 * same request is spent by sending its id with the next start. The server keeps one approval per
 * request and checks it covers the start (same mode and person, no more minutes, no write), so the UI
 * keeps the id with what it asked for, and forgets it once it is spent, refused or past its time.
 */
const KEY = 'nvr-support-approvals';
/** The server keeps a request open for a day (approvals.js PENDING_MS); used when the answer has no end. */
const PENDING_MS = 24 * 3600e3;
const MAX_KEPT = 50;

const storageOf = () => (typeof localStorage === 'undefined' ? null : localStorage);

/** @typedef {{ id: string, orgId: string, mode: string, targetUserId: string|null, minutes: number, expiresAt: number }} Remembered */

/** @returns {Remembered[]} the live ones */
function readAll(storage, now) {
  try {
    const list = JSON.parse(storage?.getItem(KEY) ?? '[]');
    return Array.isArray(list) ? list.filter((r) => r && typeof r.id === 'string' && r.expiresAt > now) : [];
  } catch {
    return [];
  }
}

function writeAll(storage, list) {
  try { storage?.setItem(KEY, JSON.stringify(list.slice(-MAX_KEPT))); } catch { /* private mode: not remembered */ }
}

/**
 * Keeps a request the server answered 202 to.
 * @param {{ orgId: string, mode: string, targetUserId?: string|null, minutes: number }} wanted
 * @param {{ approvalRequestId: string, expiresAt?: string }} answer
 */
export function rememberApproval(wanted, answer, { storage = storageOf(), now = Date.now() } = {}) {
  const end = Date.parse(answer.expiresAt ?? '');
  const entry = { id: answer.approvalRequestId, orgId: wanted.orgId, mode: wanted.mode, targetUserId: wanted.targetUserId ?? null,
    minutes: wanted.minutes, expiresAt: Number.isFinite(end) ? end : now + PENDING_MS };
  writeAll(storage, [...readAll(storage, now).filter((r) => r.id !== entry.id), entry]);
}

/**
 * The remembered request that covers this start, or null.
 * @param {{ orgId: string, mode: string, targetUserId?: string|null, minutes: number }} wanted
 */
export function approvalFor(wanted, { storage = storageOf(), now = Date.now() } = {}) {
  return readAll(storage, now).find((r) => r.orgId === wanted.orgId && r.mode === wanted.mode
    && r.targetUserId === (wanted.targetUserId ?? null) && wanted.minutes <= r.minutes) ?? null;
}

/** Whether a request to this organisation is waiting (for the dialog's words). */
export const waitingFor = (orgId, mode, { storage = storageOf(), now = Date.now() } = {}) => readAll(storage, now)
  .some((r) => r.orgId === orgId && r.mode === mode);

/** Forgets a request (spent, or refused as no longer valid). */
export function forgetApproval(id, { storage = storageOf(), now = Date.now() } = {}) {
  writeAll(storage, readAll(storage, now).filter((r) => r.id !== id));
}
