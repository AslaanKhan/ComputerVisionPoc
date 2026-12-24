// Plays a recording in go2rtc's player (the same one live video uses). Every start and seek is
// a new play session on the server; the previous one is closed straight away.
// go2rtc's player is built for live video: it speeds up to catch up with what it has buffered
// and reconnects (restarting the recording) when the stream ends. So, where the recorder cannot
// be steered, pausing ends the session and resuming starts a new one at the same moment, and a
// stream that stops moving is closed. Where it can (a play session answered with `controls`,
// CP Plus), pause and speed are sent to the recorder and the session carries on.
import { el } from '../dom.js';
import { watchLivePlayer } from '../live-player.js';

const TICK_MS = 500;
const SLOW_START_MS = 20_000;
const GIVE_UP_START_MS = 45_000;
/** No progress for this long after playing: the recording ended (or the link broke). */
const STALL_MS = 12_000;

/** Rapid jump clicks are gathered into one seek, so the recorder gets one request, not five. */
const JUMP_GATHER_MS = 400;
/** How often a fast playback the recorder steers is asked whether the recorder stopped it early. */
const STATUS_EVERY_MS = 2_000;

/**
 * The speed to play on at when the recorder stopped a playback early at `rate`: 2x from faster
 * (the real recorder plays at 2x where it stops at 8x), then 1x; null at 1x and slower.
 * @param {number} rate @returns {number|null}
 */
export function slowerRate(rate) {
  if (rate > 2) return 2;
  if (rate > 1) return 1;
  return null;
}

/**
 * An error from the player may quote ffmpeg's input URL; the gateway token in it is hidden.
 * @param {string} message @returns {string}
 */
export const redactToken = (message) => String(message ?? '').replace(/([?&]token=)[\w.~%+-]+/gi, '$1***');

/** Where playback is: the session's start plus how far the video has played since its first frame. */
export function positionOf(sessionStart, firstTime, currentTime) {
  if (firstTime === null || !Number.isFinite(currentTime)) return sessionStart;
  return sessionStart + Math.max(0, Math.floor(currentTime - firstTime));
}

/**
 * Where playback is when the speed may have changed: from an anchor (the position then, the
 * video's time then, and the speed since), the video's time moves at the speed the recorder sends.
 * @param {{ pos: number, time: number|null, rate: number }} anchor @param {number} currentTime
 * @returns {number}
 */
export function positionAt(anchor, currentTime) {
  if (anchor.time === null || !Number.isFinite(currentTime)) return anchor.pos;
  return anchor.pos + Math.max(0, Math.floor((currentTime - anchor.time) * anchor.rate));
}

/**
 * Where playback is, from the speed changes of a session. Each change is placed where the video
 * itself changes speed (`at`: seconds of video from its first frame), not where the button was
 * pressed: the video already buffered then still plays at the old speed.
 * @param {{ at: number, pos: number, rate: number }[]} spans  sorted by `at`; the first at 0
 * @param {number} played  seconds of video played since its first frame
 * @returns {number}
 */
export function positionIn(spans, played) {
  const span = spans.findLast((x) => x.at <= played) ?? spans[0];
  return positionAt({ pos: span.pos, time: span.at, rate: span.rate }, Math.max(span.at, played));
}

/**
 * The spans after a speed change that starts `at` seconds into the video (unsorted input is fine).
 * @param {{ at: number, pos: number, rate: number }[]} spans @param {number} at @param {number} rate
 */
export function withSpeedAt(spans, at, rate) {
  const keep = spans.filter((x) => x.at < at);
  const pos = positionIn(keep.length ? keep : spans.slice(0, 1), at);
  return keep.length ? [...keep, { at, pos, rate }] : [{ ...spans[0], rate }];
}

/** The video's time at its first frame (what is buffered starts there). */
function firstFrameTime(video) {
  try { if (video.buffered?.length) return Math.min(video.buffered.start(0), video.currentTime); } catch { /* not readable */ }
  return video.currentTime;
}

/** The video's time at the end of what is buffered (its current time when unknown). */
function bufferedEnd(video) {
  try { if (video.buffered?.length) return video.buffered.end(video.buffered.length - 1); } catch { /* not readable */ }
  return video.currentTime;
}

/** The player page for a stream; relative so it resolves under the page's <base href>. */
export const playerUrl = (mediaUrl, stream) =>
  `${String(mediaUrl || '/media').replace(/^\//, '')}/stream.html?src=${encodeURIComponent(stream)}&mode=mse`;

/**
 * @param {HTMLElement} stage  where the video goes
 * @param {{ open: (start: number) => Promise<{ stream: string, controls?: boolean, media?: { url: string } }>,
 *   close: (stream: string) => Promise<unknown>,
 *   control?: (stream: string, change: { speed?: number, paused?: boolean }) => Promise<unknown>,
 *   status?: ((stream: string) => Promise<{ stoppedEarly?: boolean, stoppedRate?: number|null }>)|null,
 *   onSlower?: (from: number, to: number) => void, onLeave?: (video: HTMLVideoElement|null) => void,
 *   landing?: (target: number, delta: number) => number,
 *   onState: (state: 'idle'|'starting'|'slow'|'playing'|'paused'|'ended'|'error', message?: string) => void,
 *   onPosition: (secs: number) => void, now?: () => number }} deps
 *   status: where the recorder stopped a session it steers; a fast one it stopped early plays on
 *   from the same moment at a slower speed (slowerRate), and onSlower says so;
 *   onLeave: the session's video, just before it goes; landing: where a jump may land (recorded, not in the future)
 */
export function createPlayer(stage, {
  open, close, control = async () => undefined, status = null, onSlower = () => undefined, onLeave = () => undefined,
  landing = (target) => target, onState, onPosition, now = Date.now,
}) {
  // { stream, start, frame, startedAt, firstTime, spans, lastTime, lastMoveAt, playing, paused, controls }
  let session = null;
  let seq = 0;
  let position = null;
  let rate = 1;
  let timer = null;
  let jumpTimer = null;
  let pendingJump = 0;

  const end = (state, message) => {
    const s = session;
    session = null;
    clearInterval(timer);
    timer = null;
    if (s?.frame) onLeave(videoOf(s));
    s?.frame?.remove();
    if (s?.stream) close(s.stream).catch(() => undefined);
    onState(state, message);
  };

  const videoOf = (s) => {
    try { return s.frame.contentDocument?.querySelector('video') ?? null; } catch { return null; }
  };

  /** The speed the session runs at now (its latest speed change). */
  const rateOf = (s) => s.spans[s.spans.length - 1].rate;

  /**
   * Asks the server, now and then, whether the recorder stopped a fast session early; if so the
   * recording plays on from where the page is, more slowly.
   */
  function checkStop(s) {
    if (!status || !s.controls || s.paused || s.asking || rateOf(s) <= 1 || now() - s.askedAt < STATUS_EVERY_MS) return;
    s.asking = true;
    s.askedAt = now();
    status(s.stream).then((reply) => {
      s.asking = false;
      if (session !== s || !reply?.stoppedEarly) return;
      const from = reply.stoppedRate ?? rateOf(s);
      const next = slowerRate(from);
      if (next === null) return;
      rate = next;
      onSlower(from, next);
      play(position ?? s.start);
    }, () => { s.asking = false; });
  }

  function tick() {
    const s = session;
    if (!s) return;
    checkStop(s);
    const video = videoOf(s);
    if (!s.playing) {
      const waited = now() - s.startedAt;
      if (waited > GIVE_UP_START_MS) end('error', "The recorder didn't send this recording. Try another moment, or try again in a minute.");
      else if (waited > SLOW_START_MS && !s.slow) { s.slow = true; onState('slow'); }
      return;
    }
    if (!video) return;
    if (s.firstTime === null && Number.isFinite(video.currentTime)) s.firstTime = firstFrameTime(video);
    // The player reconnects when a stream ends, which would replay the recording from the start.
    if (s.lastTime !== null && video.currentTime < s.lastTime - 1) { end('ended'); return; }
    if (video.currentTime !== s.lastTime || s.paused) { s.lastTime = video.currentTime; s.lastMoveAt = now(); }
    if (s.firstTime !== null) position = positionIn(s.spans, video.currentTime - s.firstTime);
    onPosition(position);
    if (now() - s.lastMoveAt > STALL_MS) end('ended');
  }

  /**
   * A new speed, from where the video itself changes speed: the server says how far into the
   * video that is (`mediaSecs`). Without it, the end of what the browser has buffered is the best
   * guess (everything up to there was sent at the old speed).
   */
  function speedFrom(s, next, mediaSecs) {
    const video = videoOf(s);
    let at = Number.isFinite(mediaSecs) ? mediaSecs : null;
    if (at === null && video && s.firstTime !== null) at = bufferedEnd(video) - s.firstTime;
    s.spans = withSpeedAt(s.spans, Math.max(0, at ?? 0), next);
  }

  function attach(s, mediaUrl) {
    s.frame = el('iframe', {
      className: 'rec-frame',
      attrs: { src: playerUrl(mediaUrl, s.stream), title: 'Recording', allow: 'autoplay', referrerpolicy: 'same-origin' },
      on: {
        load: (e) => {
          const readable = watchLivePlayer(e.target, {
            onError: (message) => { if (session === s) end('error', redactToken(message)); },
            onPlaying: () => undefined,
            onFirstFrame: () => {
              if (session !== s) return;
              s.playing = true;
              s.lastMoveAt = now();
              onState(s.paused ? 'paused' : 'playing');
            },
          });
          if (!readable && session === s) { s.playing = true; s.lastMoveAt = now(); onState('playing'); }
        },
      },
    });
    stage.append(s.frame);
  }

  /** Starts playing from `start` (clock seconds), ending whatever played before. */
  async function play(start) {
    clearTimeout(jumpTimer);
    pendingJump = 0;
    if (session) end('idle');
    const mine = ++seq;
    position = start;
    onPosition(start);
    onState('starting');
    let opened;
    try {
      opened = await open(start);
    } catch (err) {
      if (mine === seq) onState('error', err.message);
      return;
    }
    if (mine !== seq) { close(opened.stream).catch(() => undefined); return; }
    const controls = opened.controls === true;
    const sessionRate = controls ? rate : 1;
    session = {
      stream: opened.stream, start, frame: null, startedAt: now(), firstTime: null, spans: [{ at: 0, pos: start, rate: sessionRate }],
      lastTime: null, lastMoveAt: now(), playing: false, slow: false, paused: false, controls, askedAt: now(), asking: false,
    };
    if (controls && rate !== 1) {
      // Normally no video has gone out yet (mediaSecs 0); if some has, it went at 1x.
      const s = session;
      control(opened.stream, { speed: rate }).then((reply) => {
        if (session === s && reply?.mediaSecs > 0) s.spans = withSpeedAt([{ at: 0, pos: start, rate: 1 }], reply.mediaSecs, rate);
      }, () => undefined);
    }
    attach(session, opened.media?.url);
    timer = setInterval(tick, TICK_MS);
  }

  return Object.freeze({
    play,
    /**
     * Pauses. A session the recorder steers is paused there and carries on from the same
     * place; otherwise the session ends but the position is kept, so resume() carries on.
     */
    pause() {
      const s = session;
      if (s?.controls && !s.paused) {
        s.paused = true;
        control(s.stream, { paused: true }).catch(() => undefined);
        onState('paused');
        return;
      }
      seq += 1;
      if (session) end('paused');
      else onState('paused');
    },
    resume() {
      const s = session;
      if (s?.controls && s.paused) {
        s.paused = false;
        s.lastMoveAt = now();
        control(s.stream, { paused: false }).catch(() => undefined);
        onState(s.playing ? 'playing' : 'starting');
        return undefined;
      }
      return position === null ? undefined : play(position);
    },
    /** Seeks by `deltaSecs` from where playback is; quick clicks add up into one seek. */
    jump(deltaSecs) {
      if (position === null) return;
      pendingJump += deltaSecs;
      const target = landing(position + pendingJump, pendingJump);
      onPosition(target);
      clearTimeout(jumpTimer);
      jumpTimer = setTimeout(() => play(target), JUMP_GATHER_MS);
    },
    /**
     * The speed (1/8 to 8) of sessions the recorder steers; kept for the next ones (a seek).
     * @param {number} next @returns {boolean} whether the running session took it
     */
    setSpeed(next) {
      rate = next;
      const s = session;
      if (!s?.controls) return false;
      control(s.stream, { speed: next }).then(
        (reply) => { if (session === s) speedFrom(s, next, reply?.mediaSecs); },
        () => { if (session === s) speedFrom(s, next, null); },
      );
      return true;
    },
    speed: () => rate,
    position: () => position,
    isActive: () => session !== null,
    isPaused: () => Boolean(session?.paused),
    /** The video on screen now, or null. @returns {HTMLVideoElement|null} */
    video: () => (session?.frame ? videoOf(session) : null),
    /** Ends playback and forgets the position (a new camera or day starts afresh). */
    stop() {
      seq += 1;
      clearTimeout(jumpTimer);
      pendingJump = 0;
      position = null;
      if (session) end('idle');
    },
  });
}
