/**
 * "Guest link…" on a saved video or an evidence pack (spec §9.8, §12.3, T6.7): a link that downloads
 * that one file without an account. It shows only for a signed-in person who may manage guest links
 * (shareLinks.manage, the plan's sharing.guestLinks) and may download the file themselves; with
 * sign-in off there is no capability document, so it never shows and the page is as before.
 */
import { caps as appCaps } from '../caps.js';
import { request as appRequest } from '../api.js';

/** What each kind of item's link carries (src/tenancy/share-link-rows.js KIND_PERMS), in words too. */
export const ITEM_KINDS = Object.freeze({
  clip: Object.freeze({ perm: 'exports.download', words: 'the saved video' }),
  evidence: Object.freeze({ perm: 'evidence.download', words: 'the evidence pack' }),
});

/**
 * Whether "Guest link…" shows for an item.
 * @param {'clip'|'evidence'} kind @param {{ nvrId?: string, cameraNo?: number }} [ref] where it was recorded
 * @param {{ current: () => object|null, can: Function, feature: Function }} [caps]
 */
export function canLinkItem(kind, ref = {}, caps = appCaps) {
  const k = ITEM_KINDS[kind];
  if (!k || !caps.current()?.org?.id) return false;
  return caps.feature('sharing.guestLinks') && caps.can('shareLinks.manage') && caps.can(k.perm, ref);
}

/**
 * Opens "New guest link" for the item; true when a link was made (its address shown once to copy).
 * @param {{ kind: 'clip'|'evidence', id: string, label: string }} item
 * @param {{ caps?: object, request?: Function, now?: () => number }} [deps]
 * @returns {Promise<boolean>}
 */
export async function openItemLink({ kind, id, label }, { caps = appCaps, request = appRequest, now } = {}) {
  const k = ITEM_KINDS[kind];
  if (!k) throw new Error('This cannot be shared with a guest link.');
  const [{ newLinkDialog }, { createOrgApi }] = await Promise.all([import('./link-dialog.js'), import('../org/org-api.js')]);
  return newLinkDialog({
    api: createOrgApi(request), caps, orgId: caps.current().org.id, ...(now ? { now } : {}),
    fixed: { resource: { type: kind, id: String(id) }, permissions: [k.perm], what: `${k.words} "${label}"` },
  });
}

/** The pair the saved-video and evidence lists take (tests give their own). */
export const guestLinks = Object.freeze({ can: canLinkItem, open: openItemLink });

/** The note after a link was made. */
export const LINK_MADE = 'Guest link made. It is listed under Settings, Guest links, where you can withdraw it.';
