/**
 * Links that open one thing on Live, for "Show QR" (open it on a phone):
 *   #/live?view=<saved view id>        a saved view
 *   #/live?nvr=<recorder id>&cam=<n>   one camera, enlarged
 *   #/live?nvr=<recorder id>           a recorder: only its cameras, with its details
 * Pure: nothing here reads or changes the page. A link carries ids only: never a login, a key or
 * a token. The page it opens stays behind the app's own login (Apache's on test8).
 * @typedef {{ kind: 'view', viewId: string } | { kind: 'camera', nvrId: string, cameraNo: number }
 *   | { kind: 'recorder', nvrId: string }} DeepLink
 */

import { isLoopbackHost } from './loopback.js';

const VIEW_ID_RE = /^[a-z0-9-]{1,40}$/; // as src/views.js
const NVR_ID_RE = /^[a-f0-9]{8}$/;
const CAMERA_NO_RE = /^[1-9]\d{0,2}$/; // 1-999, as the server's camera routes

/**
 * Reads a deep link from a location hash; null when it is not one, or anything in it is malformed.
 * @param {unknown} hash e.g. "#/live?nvr=ab12cd34&cam=3" @returns {DeepLink|null}
 */
export function parseDeepLink(hash) {
  const [path, query = ''] = String(hash ?? '').replace(/^#\/?/, '').split('?');
  if (path.toLowerCase().replace(/\/$/, '') !== 'live' || !query) return null;
  const params = new URLSearchParams(query);
  const view = params.get('view');
  const nvr = params.get('nvr');
  const cam = params.get('cam');
  if (view !== null) return VIEW_ID_RE.test(view) ? { kind: 'view', viewId: view } : null;
  if (nvr === null || !NVR_ID_RE.test(nvr)) return null;
  if (cam === null) return { kind: 'recorder', nvrId: nvr };
  return CAMERA_NO_RE.test(cam) ? { kind: 'camera', nvrId: nvr, cameraNo: Number(cam) } : null;
}

/** @param {DeepLink} link @returns {string} the hash for a link, or '' when it is not a valid one */
export function deepLinkHash(link) {
  const hash = link?.kind === 'view' ? `#/live?view=${encodeURIComponent(String(link.viewId))}`
    : link?.kind === 'camera' ? `#/live?nvr=${encodeURIComponent(String(link.nvrId))}&cam=${encodeURIComponent(String(link.cameraNo))}`
      : link?.kind === 'recorder' ? `#/live?nvr=${encodeURIComponent(String(link.nvrId))}` : '';
  return hash && parseDeepLink(hash) ? hash : '';
}

/**
 * The app's address without any login, query or hash: scheme, host, port and path only.
 * @param {string} base @returns {string} '' when it is not an http(s) address
 */
export function cleanBase(base) {
  let url;
  try { url = new URL(base); } catch { return ''; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
  return `${url.origin}${url.pathname}`; // origin never holds a user name or password
}

/**
 * The full link to share: the app's address (by default the page's) plus the deep link.
 * @param {string} base  e.g. location.href or a network address from the server
 * @param {DeepLink} link @returns {string} '' when either part is not valid
 */
export function shareUrl(base, link) {
  const root = cleanBase(base);
  const hash = deepLinkHash(link);
  return root && hash ? `${root}${hash}` : '';
}

/** An address only this computer can open (one shared check, see loopback.js). */
export { isLoopbackHost };

/**
 * Which addresses a phone could open, and what to tell the person.
 * @param {string} pageHref  location.href
 * @param {string[]} lanLinks  this computer's network addresses, from /api/status (may be empty)
 * @returns {{ kind: 'ok'|'loopback', text: string, bases: string[] }}
 */
export function phoneAdvice(pageHref, lanLinks) {
  const page = cleanBase(pageHref);
  let host = '';
  try { host = new URL(pageHref).hostname; } catch { host = ''; }
  if (page && !isLoopbackHost(host)) {
    return { kind: 'ok', text: "Scan it with the phone's camera. If this app asks for a login, use the same one as here.", bases: [page] };
  }
  const online = (Array.isArray(lanLinks) ? lanLinks : []).map(cleanBase).filter((b) => b.startsWith('https://'));
  // The desktop app: the phone opens our server's own page, with the same sign-in.
  if (online.length) return { kind: 'ok', text: "Scan it with the phone's camera and sign in as you do here. Recorders kept only on this PC can't be opened on a phone.", bases: online };
  const bases = [...new Set((Array.isArray(lanLinks) ? lanLinks : []).map(cleanBase).filter(Boolean))];
  const text = bases.length
    ? `This page is open at ${host || 'this computer'}, an address only this computer knows, so a phone can't open it. Use this computer's network address instead (the phone must be on the same network):`
    : `This page is open at ${host || 'this computer'}, an address only this computer knows, so a phone can't open it. Open this app from its network or internet address (for example https://your-server/nvr/) and show the code from there.`;
  return { kind: 'loopback', text, bases };
}

/**
 * What a deep link shows, once what it needs is loaded.
 * @param {DeepLink} link
 * @param {{ nvrsLoaded: boolean, nvrs: { id: string }[], cameras: Record<string, { cameraNo: number }[]>,
 *   views: { status: string, views: { id: string }[] }, isDown: (nvrId: string) => boolean }} s
 *   isDown: the recorder will not send its camera list soon (not answering, wrong login, an error)
 * @returns {{ status: 'wait' } | { status: 'missing', message: string } | { status: 'view', viewId: string }
 *   | { status: 'camera', ref: { nvrId: string, cameraNo: number } } | { status: 'recorder', nvrId: string, refs: object[] }}
 */
export function resolveDeepLink(link, s) {
  if (link.kind === 'view') {
    if (s.views.status === 'loading') return { status: 'wait' };
    if (s.views.status === 'error') return { status: 'missing', message: 'Saved views could not be loaded, so the linked view cannot be shown.' };
    return s.views.views.some((v) => v.id === link.viewId)
      ? { status: 'view', viewId: link.viewId }
      : { status: 'missing', message: 'The linked view is not saved in this app any more.' };
  }
  if (!s.nvrsLoaded) return { status: 'wait' };
  if (!s.nvrs.some((n) => n.id === link.nvrId)) return { status: 'missing', message: 'The linked recorder is not in this app any more.' };
  const cameras = s.cameras[link.nvrId];
  if (!cameras && !s.isDown(link.nvrId)) return { status: 'wait' };
  if (link.kind === 'camera') {
    // A recorder that does not answer still gets its tile, which says so; a known list must hold the camera.
    if (cameras && !cameras.some((c) => c.cameraNo === link.cameraNo)) {
      return { status: 'missing', message: 'The linked camera is not on this recorder any more.' };
    }
    return { status: 'camera', ref: { nvrId: link.nvrId, cameraNo: link.cameraNo } };
  }
  return { status: 'recorder', nvrId: link.nvrId, refs: (cameras ?? []).map((c) => ({ nvrId: link.nvrId, cameraNo: c.cameraNo })) };
}
