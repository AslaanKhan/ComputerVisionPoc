/**
 * Pure helpers of the guest view (#/guest, spec §9.8, §13, T6.7): which cameras a guest link reaches
 * (from the capability document), when it ends, and the words for it.
 */

/** Is this address the guest view? */
export const isGuestHash = (hash) => /^#\/guest(?:[/?]|$)/i.test(String(hash ?? ''));

/**
 * The cameras the link gives live video of, from the capability document's camera rights (keys
 * "nvrId:cameraNo"), in recorder then camera order.
 * @param {{ cameraPerms?: Record<string, string[]>, recorderPerms?: Record<string, string[]>, orgPerms?: string[] }} doc
 * @param {string} perm
 * @returns {{ nvrId: string, cameraNo: number }[]}
 */
export function guestCameras(doc, perm = 'live.view') {
  return Object.entries(doc?.cameraPerms ?? {})
    .filter(([, perms]) => perms.includes(perm) || doc?.orgPerms?.includes(perm))
    .map(([key]) => {
      const at = key.lastIndexOf(':');
      return { nvrId: key.slice(0, at), cameraNo: Number(key.slice(at + 1)) };
    })
    .filter((c) => c.nvrId && Number.isInteger(c.cameraNo))
    .sort((a, b) => a.nvrId.localeCompare(b.nvrId) || a.cameraNo - b.cameraNo);
}

/**
 * When the guest view must stop: the earliest of the link's end (when the server says it) and the
 * document's next change (constraints.until). Null: no end known.
 * @param {{ constraints?: { until?: number|null } }} doc @param {{ expiresAt?: string|null }|null} link
 */
export function guestEnd(doc, link) {
  const ends = [doc?.constraints?.until, link?.expiresAt ? Date.parse(link.expiresAt) : null]
    .filter((t) => Number.isFinite(t));
  return ends.length ? Math.min(...ends) : null;
}

/** "Open until 18:30" today, "Open until 24 Dec, 18:30" on another day. */
export function untilText(end, now = Date.now()) {
  if (!end) return '';
  const at = new Date(end);
  const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const sameDay = new Date(now).toDateString() === at.toDateString();
  return `Open until ${sameDay ? time : `${at.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`}`;
}

export const ENDED_TEXT = 'This link has ended. Ask the person who sent it for a new one.';
export const SIGNED_IN_TEXT = 'You are signed in, so this link opens as you. Your own access is in the app.';
