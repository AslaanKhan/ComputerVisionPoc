// CP Plus recordings played back (or downloaded for saving) through go2rtc, like live video:
// each play session of the page gets a name (its go2rtc stream), and go2rtc reads the
// recording as DHAV from this app's loopback server. The recording is only asked of the
// recorder when go2rtc reads it: the file is looked up (mediaFileFind, as KVMS does before
// each playback), then played from the asked moment to the end of that file (KVMS does the
// same), or downloaded over the asked range. Speed and pause act on the running stream.
// Behind NVR_APP_CPPLUS_PLAYBACK=1: PlayBack.General goes without the captured cipher/salt.
import { IsapiError } from '../isapi/client.js';
import { fileAt, findFiles } from './media-find.js';
import { openRecorded, playbackControls } from './playback.js';
import { PLAYBACK_RATES } from './playback-f4.js';
import { createRetimer } from './retime.js';
import { SAVE_LEAD_SECS, createStartTrim, packetTime } from './start-trim.js';
import { PLAYBACK_NAME_RE } from '../recordings/playback-streams.js';
import { formatClock } from '../recordings/clock.js';
import { logger as defaultLogger } from '../logger.js';

/** A play session's recording runs on this long after go2rtc stopped reading it. */
export const RECORDED_LINGER_MS = 3_000;
/** Sessions the page never closed are forgotten after this long. */
export const SESSION_MAX_AGE_MS = 8 * 3600_000;
/** How far ahead of the asked moment the file is looked for (the page's play window). */
const SEARCH_AHEAD_SECS = 3 * 3600;
/**
 * A reader this far behind is dropped rather than buffered without end. Fast playback sends that
 * many times the data in the same time, so the allowance grows with the speed (up to the cap):
 * at 8x a fixed 8 MB was about two seconds of a busy camera, and go2rtc then opened the
 * recording again by itself.
 */
export const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const MAX_BUFFERED_CAP = 32 * 1024 * 1024;
/** How far behind a reader of `entry` may fall, in bytes. */
export const bufferAllowance = (entry) => Math.min(MAX_BUFFERED_CAP, MAX_BUFFERED_BYTES * Math.max(1, entry.kind === 'play' ? entry.rate : 1));
const MAX_SESSIONS = 64;

const NOTHING_RECORDED = 'Nothing was recorded on this camera from that moment.';

/**
 * @param {{ cpplus: { acquire: (nvr: object) => Promise<object> },
 *   video: { recordedLink: Function, joinRecorded: Function, recordedSource: Function, attachRecorded: Function },
 *   logger?: typeof defaultLogger, now?: () => number, find?: typeof findFiles, open?: typeof openRecorded,
 *   lingerMs?: number }} deps  find/open: for tests
 */
export function createPlaybackSessions({
  cpplus, video, logger = defaultLogger, now = Date.now, find = findFiles, open = openRecorded, lingerMs = RECORDED_LINGER_MS,
}) {
  /** name -> session entry */
  const sessions = new Map();

  const prune = () => {
    for (const [name, entry] of sessions) if (now() - entry.createdAt > SESSION_MAX_AGE_MS) forget(name);
    const extra = [...sessions.keys()].slice(0, Math.max(0, sessions.size - MAX_SESSIONS + 1));
    extra.forEach(forget);
  };

  function forget(name) {
    const entry = sessions.get(name);
    if (!entry) return false;
    sessions.delete(name);
    entry.live?.stop();
    return true;
  }

  /** Looks the file up and starts the recording on the recorder (when go2rtc first reads). */
  async function startOnRecorder(nvr, entry, name) {
    const session = await cpplus.acquire(nvr);
    const channel = entry.cameraNo - 1;
    const to = entry.kind === 'download' ? entry.end : entry.start + SEARCH_AHEAD_SECS;
    const { files } = await find(session, { channel, from: entry.start, to });
    const file = fileAt(files, entry.start);
    if (!file || (entry.kind === 'download' && file.start >= entry.end)) throw new IsapiError('NOT_FOUND', NOTHING_RECORDED);
    // A save asks a little earlier, so it can start on the keyframe before the moment (start-trim.js).
    const start = Math.max(entry.kind === 'download' ? entry.start - SAVE_LEAD_SECS : entry.start, file.start);
    const end = entry.kind === 'download' ? entry.end : file.end;
    const live = await open({
      session, link: video.recordedLink(nvr), channel, file, start, end, kind: entry.kind, logger,
    });
    entry.live = live;
    entry.playing = { start, end };
    entry.controls = playbackControls(live); // speed and pause go out once video arrives
    if (entry.kind === 'play' && entry.rate !== 1) entry.controls.setRate(entry.rate);
    if (entry.paused) entry.controls.setPaused(true);
    live.once('endOfData', () => { entry.ended = true; });
    if (entry.kind === 'download') measurePace(live, entry, nvr);
    live.once('close', () => { if (entry.live === live) { entry.live = null; entry.controls = null; } });
    // Each start is logged with its session: the same name twice means go2rtc opened it again.
    entry.starts += 1;
    const again = entry.starts > 1 ? `, again (start ${entry.starts})` : '';
    logger.info(`CP Plus recordings: ${entry.kind === 'download' ? 'saving' : 'playing'} camera ${entry.cameraNo} on ${nvr.name ?? nvr.id} from ${formatClock(start)} (${name}${again}).`);
    return live;
  }

  /**
   * How fast the recorder sends a save, in the log: recording seconds per second on the clock.
   * A recorder that sends a download no faster than real time shows about 1x here.
   */
  function measurePace(live, entry, nvr) {
    let first = null;
    let last = null;
    live.on('packet', (packet) => {
      const time = packetTime(packet.dhav);
      if (time === null) return;
      const at = now();
      if (!first) first = { time, at };
      last = { time, at };
    });
    live.once('close', () => {
      if (!first || last.at <= first.at) return;
      const recorded = last.time - first.time;
      const secs = (last.at - first.at) / 1000;
      logger.info(`CP Plus recordings: camera ${entry.cameraNo} on ${nvr.name ?? nvr.id} sent ${recorded} s of recording in ${secs.toFixed(1)} s (${(recorded / secs).toFixed(1)}x).`);
    });
  }

  /** One go2rtc reader of a session: DHAV packets, retimed at another speed. */
  function serve(req, res, nvr, name) {
    const entry = sessions.get(name);
    if (!entry || entry.nvrId !== nvr.id) { res.writeHead(404).end(); return; }
    // A recording that reached its end is not played again when go2rtc reconnects.
    if (entry.ended) { res.writeHead(410).end(); return; }
    const retimer = createRetimer();
    if (entry.kind === 'play') retimer.setRate(entry.rate);
    entry.retimers.add(retimer);
    // A save starts on the keyframe at or before the moment asked (the recorder was asked earlier).
    const trim = entry.kind === 'download' ? createStartTrim(entry.start) : (p) => [p];
    let leave = () => {};
    const send = (packet) => {
      const allowance = bufferAllowance(entry);
      if (res.writableLength > allowance) {
        logger.warn(`CP Plus recordings: camera ${entry.cameraNo} on ${nvr.name ?? nvr.id} (${name}): the reader fell ${Math.round(allowance / 1048576)} MB behind at ${entry.rate}x and was dropped.`);
        res.destroy();
        leave();
        return false;
      }
      res.write(entry.kind === 'play' ? retimer.apply(packet.dhav) : packet.dhav);
      return true;
    };
    const reader = {
      onPacket(packet) {
        if (packet.audio && !entry.audio) return;
        if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'video/x-dhav', 'Cache-Control': 'no-store' });
        for (const p of trim(packet)) if (!send(p)) return;
      },
      onEnd(err) {
        entry.retimers.delete(retimer);
        if (res.headersSent) { res.end(); return; }
        logger.warn(`CP Plus recordings: camera ${entry.cameraNo} on ${nvr.name ?? nvr.id} did not play: ${err?.message ?? 'ended'}`);
        entry.problem = err?.message ?? '';
        res.writeHead(err?.code === 'NOT_FOUND' ? 404 : err?.code === 'BUSY' ? 503 : 502).end();
      },
    };
    res.on('close', () => { entry.retimers.delete(retimer); leave(); });
    leave = video.joinRecorded(nvr, name, () => startOnRecorder(nvr, entry, name), reader, { lingerMs });
  }

  video.attachRecorded(serve);

  return Object.freeze({
    /**
     * A new play (or download) session; nothing is asked of the recorder yet.
     * @param {{ nvr: object, name: string, cameraNo: number, start: number, end: number,
     *   kind?: 'play'|'download', audio?: boolean }} opts  start/end clock seconds
     * @returns {string} the go2rtc source that reads it
     */
    create({ nvr, name, cameraNo, start, end, kind = 'play', audio = false }) {
      if (!PLAYBACK_NAME_RE.test(String(name))) throw new TypeError('Not a play stream name.');
      if (!Number.isInteger(cameraNo) || cameraNo < 1 || !(end > start)) throw new TypeError('Invalid recording request.');
      prune();
      sessions.set(name, {
        nvrId: nvr.id, cameraNo, start, end, kind: kind === 'download' ? 'download' : 'play', audio: Boolean(audio),
        rate: 1, paused: false, live: null, controls: null, playing: null, ended: false, problem: '',
        retimers: new Set(), createdAt: now(), starts: 0,
      });
      return video.recordedSource(nvr.id, name, { download: kind === 'download', audio });
    },

    /**
     * Speed and pause of a play session. The speed applies to the recorder at once (when it is
     * playing) and to the packet times from then on.
     * The answer's `mediaSecs` says from where in the video (seconds from its first frame, in the
     * video's own time) the new speed applies: the video already sent, and still buffered on the
     * way to the page, plays at the old one.
     * @param {string} name @param {string} nvrId @param {{ rate?: number, paused?: boolean }} change
     * @returns {{ rate: number, paused: boolean, running: boolean, mediaSecs?: number }|null} null: no such session
     */
    control(name, nvrId, { rate, paused } = {}) {
      const entry = sessions.get(name);
      if (!entry || entry.nvrId !== nvrId || entry.kind !== 'play') return null;
      let mediaSecs;
      if (rate !== undefined) {
        if (!PLAYBACK_RATES.includes(rate)) throw new TypeError('Unsupported playback speed.');
        entry.rate = rate;
        // go2rtc reads with one reader; with none yet, the next one starts at this speed.
        mediaSecs = Math.max(0, ...[...entry.retimers].map((r) => r.mediaSecs));
        entry.retimers.forEach((r) => r.setRate(rate));
        entry.controls?.setRate(rate);
      }
      if (paused !== undefined) {
        entry.paused = Boolean(paused);
        entry.controls?.setPaused(entry.paused);
      }
      return Object.freeze({
        rate: entry.rate, paused: entry.paused, running: Boolean(entry.live), ...(mediaSecs === undefined ? {} : { mediaSecs }),
      });
    },

    /** What a session is doing (for the page). @param {string} name */
    info(name) {
      const entry = sessions.get(name);
      if (!entry) return null;
      return Object.freeze({
        kind: entry.kind, cameraNo: entry.cameraNo, rate: entry.rate, paused: entry.paused, running: Boolean(entry.live),
        ended: entry.ended, playing: entry.playing, problem: entry.problem,
      });
    },

    has: (name) => sessions.has(name),

    /** Ends a session (the page closed it); a running recording is stopped on the recorder. */
    close: forget,

    /** Forgets every session of a recorder (removed or changed). @param {string} nvrId */
    closeRecorder(nvrId) {
      for (const [name, entry] of [...sessions]) if (entry.nvrId === nvrId) forget(name);
    },

    size: () => sessions.size,
  });
}
