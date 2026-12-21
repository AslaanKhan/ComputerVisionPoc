// CP Plus recorded-video control: the f4 requests KVMS sends for playback and download, byte for
// byte as captured against the real recorder on 21 Dec 2026
// (investigation/mitm/captures/2026-12-21T15-48-46-736Z) and as Dahua's NetSDK sends them
// (investigation/ev7-playback/README.md §3-4). Pure builders, no I/O.
//
// Differences from the capture, on purpose:
//  - no `cipher:RPAC-128` + `salt:<hex>` on PlayBack.General: we cannot make a real salt, and
//    our live Monitor.General already runs without them. This variant is untested on a real
//    recorder (behind NVR_APP_CPPLUS_PLAYBACK=1; its first real test needs the user's approval).
//  - Type:0 as KVMS sends it (the SDK derives a record type; KVMS always sent 0).
// Channel numbers: PlayBack.* is 1-based (`channel:1` = the first camera).

const NS = 'Dahua.Device.Network.';
export const PLAYBACK_STOP = `${NS}PlayBack.Stop`;
export const PLAYBACK_GENERAL = `${NS}PlayBack.General`;
export const PLAYBACK_DOWNLOAD = `${NS}PlayBack.download`;
export const PLAYBACK_PAUSE = `${NS}PlayBack.Pause`;
export const PLAYBACK_SPEED = `${NS}PlayBack.CtlSpeed`;

/** Speeds the app offers, as rates: KVMS sent 1/2/4/8 (faster) and 2/4/8 with speedMode 1 (slower). */
export const PLAYBACK_RATES = Object.freeze([0.125, 0.25, 0.5, 1, 2, 4, 8]);
const MAX_CHANNEL = 256;

/** @param {number} channel0  0-based camera index @returns {number} the 1-based PlayBack channel */
function playChannel(channel0) {
  if (!Number.isInteger(channel0) || channel0 < 0 || channel0 >= MAX_CHANNEL) throw new TypeError('Invalid playback channel.');
  return channel0 + 1;
}

/**
 * Clock seconds (recordings/clock.js) in the PlayBack form "2026&12&21&11&35&1": fields joined
 * by "&", no zero padding.
 * @param {number} secs @returns {string}
 */
export function playbackTime(secs) {
  const d = new Date(secs * 1000);
  return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()].join('&');
}

/**
 * PlayBack.Stop. Sent before every start (sharing the start's TransactionID; the recorder
 * answers FaultCode:Error when nothing plays, which is normal) and, with TransactionID 0, to stop.
 * @param {{ channel: number, connectionId: string|number }} opts  channel 0-based
 */
export const playbackStop = ({ channel, connectionId }) => ({
  Method: 'GetParameterNames', ParameterName: PLAYBACK_STOP, channel: playChannel(channel), ConnectionID: connectionId,
});

/** The fields a start takes from the file the search found (mediaFileFind infos). */
const fileFields = (file) => ({ DriveNo: file.disk ?? 0, ClusterNo: file.cluster ?? 0, Hint: file.partition ?? 0, Type: 0 });

/**
 * PlayBack.General: play from `start` to `end` (clock seconds) by time.
 * @param {{ channel: number, connectionId: string|number, start: number, end: number,
 *   file: { disk?: number, cluster?: number, partition?: number } }} opts  channel 0-based
 */
export const playbackGeneral = ({ channel, connectionId, start, end, file }) => ({
  Method: 'GetParameterNames',
  ParameterName: PLAYBACK_GENERAL,
  channel: playChannel(channel),
  ConnectionID: connectionId,
  StartTime: playbackTime(start),
  EndTime: playbackTime(end),
  ...fileFields(file),
  IFrames: 0,
  IsTime: 1,
  OffLength: 0,
  Direction: 0,
  RecordStream: 0,
});

/**
 * PlayBack.download (lower-case d): the same range sent as fast as the recorder can.
 * @param {{ channel: number, connectionId: string|number, start: number, end: number,
 *   file: { disk?: number, cluster?: number, partition?: number } }} opts  channel 0-based
 */
export const playbackDownload = ({ channel, connectionId, start, end, file }) => ({
  Method: 'GetParameterNames',
  ParameterName: PLAYBACK_DOWNLOAD,
  channel: playChannel(channel),
  ConnectionID: connectionId,
  StartTime: playbackTime(start),
  EndTime: playbackTime(end),
  ...fileFields(file),
  IsTime: 1,
  OffLength: 0,
  RecordStream: 0,
  Ukey: '',
});

/**
 * PlayBack.CtlSpeed for a rate from PLAYBACK_RATES: faster as speed:N speedMode:0, slower as
 * speed:N speedMode:1 (1/N). Always TransactionID 0, as KVMS sends it.
 * @param {{ channel: number, connectionId: string|number, rate: number }} opts
 */
export function playbackSpeed({ channel, connectionId, rate }) {
  if (!PLAYBACK_RATES.includes(rate)) throw new TypeError('Unsupported playback speed.');
  const slow = rate < 1;
  return {
    TransactionID: 0,
    Method: 'GetParameterNames',
    ParameterName: PLAYBACK_SPEED,
    channel: playChannel(channel),
    ConnectionID: connectionId,
    speed: slow ? Math.round(1 / rate) : rate,
    speedMode: slow ? 1 : 0,
    position: 0,
  };
}

/**
 * PlayBack.Pause, TransactionID 0. Careful: Pause:0 PAUSES and Pause:1 RESUMES (seen in every
 * KVMS and SDK run).
 * @param {{ channel: number, connectionId: string|number, paused: boolean }} opts
 */
export const playbackPause = ({ channel, connectionId, paused }) => ({
  TransactionID: 0,
  Method: 'GetParameterNames',
  ParameterName: PLAYBACK_PAUSE,
  channel: playChannel(channel),
  ConnectionID: connectionId,
  Pause: paused ? 0 : 1,
});

/** The stop KVMS sends at the end, TransactionID 0 (then DeleteObject on the connection). */
export const playbackStopNow = (opts) => ({ TransactionID: 0, ...playbackStop(opts) });
