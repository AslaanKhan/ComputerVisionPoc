// Both kinds of recorder as the page sees them: our server's, and the ones kept on this PC.

/** Where a request about one recorder goes, by what it asks. The rest always goes to the server. */
const DIRECT_LIVE = /^\/(?:snapshot\/\d{3,5}|live-problem\/\d{3,5})$/;
const DIRECT_PLAYBACK = /^\/(?:recordings(?:\/support|\/calendar)?|playback(?:\/.*)?)$/;
const RECORDER_PATH = /^\/api\/nvrs\/([a-f0-9]{8})(\/.*)?$/;
const STREAM = /^nvr_([a-f0-9]{8})_(\d{3,5}|pb_.+)$/;
const MAIN_STREAM = /^\d{1,3}01$/;

/** @param {string} pathname @returns {{ id: string, rest: string }|null} */
export function recorderPath(pathname) {
  const m = RECORDER_PATH.exec(pathname);
  return m ? { id: m[1], rest: m[2] ?? '' } : null;
}

/** @param {string} name @returns {{ name: string, id: string, part: string, isPlayback: boolean }|null} */
export function streamParts(name) {
  const m = STREAM.exec(String(name ?? ''));
  return m ? { name: m[0], id: m[1], part: m[2], isPlayback: m[2].startsWith('pb_') } : null;
}

/** The permissions a stream or still picture needs. @param {string} streamId */
export const livePerms = (streamId) => (MAIN_STREAM.test(streamId) ? ['live.view', 'live.hd'] : ['live.view']);

/** The permissions a request may be answered directly with, or null when it is the server's. @param {string} rest */
export function directPerms(rest) {
  if (DIRECT_LIVE.test(rest)) return livePerms(rest.split('/').at(-1));
  return DIRECT_PLAYBACK.test(rest) ? ['playback.view'] : null;
}

/** Everything inside `value` that names the local recorder, naming the server's instead. */
export const renameIn = (value, from, to) => JSON.parse(JSON.stringify(value).replaceAll(from, to));

/**
 * The one list the page shows: the server's recorders (with whether this PC reaches them directly), then
 * the ones only this PC has.
 * @param {{ serverNvrs: object[], localNvrs: object[], pairing: { localOf: Function, serverOf: Function, isDirect: Function } }} input
 */
export function mergedRecorders({ serverNvrs, localNvrs, pairing }) {
  const there = serverNvrs.map((n) => {
    const localId = pairing.localOf(n.id);
    return localId ? { ...n, desktop: { place: 'both', localId, direct: pairing.isDirect(n.id) } } : n;
  });
  const here = localNvrs.filter((n) => !pairing.serverOf(n.id)).map((n) => ({ ...n, desktop: { place: 'pc', localId: n.id, direct: true } }));
  return [...there, ...here];
}
