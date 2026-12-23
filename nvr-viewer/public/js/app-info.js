/**
 * Where this page runs, as the server says (/api/status): in a browser on our server, or in the desktop
 * app (then `desktop` says which version, and which server it belongs to), and whether recorders can be
 * added by their address here. Asked once and shared.
 * @typedef {{ version: string, serverUrl: string, serverName: string, serverReached: boolean|null, canAddToServer: boolean }} DesktopInfo
 * @typedef {{ desktop: Readonly<DesktopInfo>|null, localRecorders: boolean }} AppInfo
 */

/** The parts of a /api/status answer this module is about. Pure, for tests. @param {any} status @returns {Readonly<AppInfo>} */
export function appInfoFrom(status) {
  const d = status?.desktop;
  return Object.freeze({
    desktop: d && typeof d.serverUrl === 'string' ? Object.freeze({
      version: String(d.version ?? ''), serverUrl: d.serverUrl, serverName: String(d.serverName ?? 'the server'),
      serverReached: typeof d.serverReached === 'boolean' ? d.serverReached : null, canAddToServer: d.canAddToServer !== false,
    }) : null,
    // Only an explicit "no" hides it: an older server says nothing and always offered it.
    localRecorders: status?.localRecorders?.enabled !== false,
  });
}

let loaded = null;

/** @param {() => Promise<any>} [readStatus] @returns {Promise<Readonly<AppInfo>>} */
export function loadAppInfo(readStatus = async () => (await import('./api.js')).api.status()) {
  loaded ??= Promise.resolve().then(readStatus).then(appInfoFrom).catch(() => { loaded = null; return appInfoFrom(null); });
  return loaded;
}

/** The address recorders dial in to: our server's, also in the desktop app, whose own pages are at 127.0.0.1. */
export async function serverHost(pageHost = globalThis.location?.hostname ?? '') {
  const { desktop } = await loadAppInfo();
  try { return desktop ? new URL(desktop.serverUrl).hostname : pageHost; } catch { return pageHost; }
}

/** Where a recorder in the list is reached from, in the desktop app; '' in a browser or for the server's own. */
export function placeText(nvr) {
  const d = nvr?.desktop;
  if (d?.place === 'pc') return 'straight to this PC, and only here';
  if (d?.place === 'both') return d.direct ? 'straight from this network' : 'through the server';
  return '';
}

/** The same in a word or two, for the recorder list. */
export function placeShort(nvr) {
  const d = nvr?.desktop;
  if (d?.place === 'pc') return 'This PC';
  if (d?.place === 'both') return d.direct ? 'Direct' : 'Server';
  return '';
}

/** Forgets the answer (tests; and after signing in as someone else). */
export function resetAppInfo() { loaded = null; }
