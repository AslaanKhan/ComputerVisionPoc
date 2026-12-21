// One CP Plus recorded-video stream (playback or download) over the private protocol, the way
// KVMS did it against the real recorder on 21 Dec 2026:
//   media connection (direct: AddObject ControlConnection.Passive + a new TCP connection;
//   Auto Connect: RegSubLink + the recorder's dial-back, plaintext or TLS, as for live video)
//   -> AckSubChannel -> PlayBack.Stop + PlayBack.General (or .download) under one TransactionID
//   -> the recorder sends `bb` frames of CPAV (the live packaging), ending with an empty `bb`
//      at the end of the range; controls (CtlSpeed, Pause) on the main session, TransactionID 0,
//      only once the stream is running (the first media packet): KVMS never sent them earlier
//   -> stop: PlayBack.Stop (TransactionID 0), then DeleteObject on the connection.
// PlayBack.General is sent WITHOUT the captured cipher/salt (see playback-f4.js).
import { isOk } from './f4.js';
import { PLAYBACK_MEDIA_CMD } from './cpav.js';
import { openLiveStream } from './media.js';
import {
  playbackDownload, playbackGeneral, playbackPause, playbackSpeed, playbackStop, playbackStopNow, PLAYBACK_RATES,
} from './playback-f4.js';
import { logger as defaultLogger } from '../logger.js';

/**
 * The start and stop of a recorded stream, for media.js.
 * @param {{ kind: 'play'|'download', file: object, start: number, end: number }} plan
 * @returns {import('./media.js').StreamControl}
 */
export function recordedControl({ kind, file, start, end }) {
  const begin = kind === 'download' ? playbackDownload : playbackGeneral;
  return Object.freeze({
    mediaCmd: PLAYBACK_MEDIA_CMD,
    async start(session, { channel, connectionId }) {
      const [, started] = await session.f4Group([
        playbackStop({ channel, connectionId }),
        begin({ channel, connectionId, start, end, file }),
      ]);
      // No answer at all: the recorder's own client does not wait either; the video tells.
      if (started && !isOk(started)) {
        throw new Error(`The recorder did not play this recording (${started.FaultCode ?? 'no code'}).`);
      }
    },
    // KVMS sends the stop and the DeleteObject back to back, without waiting for the stop's answer.
    async stop(session, { channel, connectionId }) {
      session.f4Send(playbackStopNow({ channel, connectionId }));
    },
  });
}

/**
 * Opens a recorded stream. Resolves once the recorder accepted it; the stream emits 'packet',
 * 'endOfData' (the range is over) and 'close' like a live one (media.js).
 * @param {{ session: import('./session.js').CpplusSession, link: import('./media.js').MediaLink,
 *   channel: number, file: object, start: number, end: number, kind?: 'play'|'download',
 *   logger?: typeof defaultLogger, openStream?: typeof openLiveStream }} opts
 *   channel 0-based; start/end clock seconds; file: the found file (media-find.js)
 */
export function openRecorded({
  session, link, channel, file, start, end, kind = 'play', logger = defaultLogger, openStream = openLiveStream,
}) {
  if (!(end > start)) return Promise.reject(new TypeError('The end must be after the start.'));
  const control = recordedControl({ kind, file, start, end });
  return openStream({ session, channel, stream: 0, link, control, logger });
}

/**
 * Speed and pause of a playback (main session, TransactionID 0, not waited for). Until the
 * stream is running (its first media packet) they are only noted, and the last wish is sent then:
 * KVMS only ever steered a playback that was already sending video.
 * @param {import('node:events').EventEmitter & { session: { f4Send: Function, closed?: boolean },
 *   request: { channel: number, connectionId: string }, closed?: boolean }} stream
 */
export function playbackControls(stream) {
  const { channel, connectionId } = stream.request;
  let running = false;
  let sent = { rate: 1, paused: false };
  let wanted = { ...sent };
  const send = (fields) => {
    if (stream.closed || stream.session.closed) return false;
    stream.session.f4Send(fields);
    return true;
  };
  const sendRate = (rate) => send(playbackSpeed({ channel, connectionId, rate }));
  const sendPaused = (paused) => send(playbackPause({ channel, connectionId, paused }));
  stream.once('packet', () => {
    running = true;
    if (wanted.rate !== sent.rate) sendRate(wanted.rate);
    if (wanted.paused !== sent.paused) sendPaused(wanted.paused);
    sent = { ...wanted };
  });
  return Object.freeze({
    /** @param {number} rate  one of PLAYBACK_RATES @returns {boolean} sent now (false: noted for later, or closed) */
    setRate(rate) {
      if (!PLAYBACK_RATES.includes(rate)) throw new TypeError('Unsupported playback speed.');
      wanted = { ...wanted, rate };
      if (!running) return false;
      sent = { ...sent, rate };
      return sendRate(rate);
    },
    /** @param {boolean} paused @returns {boolean} sent now */
    setPaused(paused) {
      wanted = { ...wanted, paused: Boolean(paused) };
      if (!running) return false;
      sent = { ...sent, paused: Boolean(paused) };
      return sendPaused(Boolean(paused));
    },
    isRunning: () => running,
  });
}
