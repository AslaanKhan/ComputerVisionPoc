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
 * Where playback is when the speed may have changed: from the last change (`anchor`: the
 * position then, the video's time then, and the speed since), the video's time moves at the
 * speed the recorder sends.
 * @param {{ pos: number, time: number|null, rate: number }} anchor @param {number} currentTime
 * @returns {number}
 */
export function positionAt(anchor, currentTime) {
  if (anchor.time === null || !Number.isFinite(currentTime)) return anchor.pos;
  return anchor.pos + Math.max(0, Math.floor((currentTime - anchor.time) * anchor.rate));
}

/** The player page for a stream; relative so it resolves under the page's <base href>. */
export const playerUrl = (mediaUrl, stream) =>
  `${String(mediaUrl || '/media').replace(/^\//, '')}/stream.html?src=${encodeURIComponent(stream)}&mode=mse`;

/**
 * @param {HTMLElement} stage  where the video goes
 * @param {{ open: (start: number) => Promise<{ stream: string, controls?: boolean, media?: { url: string } }>,
 *   close: (stream: string) => Promise<unknown>,
 *   control?: (stream: string, change: { speed?: number, paused?: boolean }) => Promise<unknown>,
 *   onState: (state: 'idle'|'starting'|'slow'|'playing'|'paused'|'ended'|'error', message?: string) => void,
 *   onPosition: (secs: number) => void, now?: () => number }} deps
 */
export function createPlayer(stage, { open, close, control = async () => undefined, onState, onPosition, now = Date.now }) {
  // { stream, start, frame, startedAt, anchor, lastTime, lastMoveAt, playing, paused, controls }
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
    s?.frame?.remove();
    if (s?.stream) close(s.stream).catch(() => undefined);
    onState(state, message);
  };

  const videoOf = (s) => {
    try { return s.frame.contentDocument?.querySelector('video') ?? null; } catch { return null; }
  };

  function tick() {
    const s = session;
    if (!s) return;
    const video = videoOf(s);
    if (!s.playing) {
      const waited = now() - s.startedAt;
      if (waited > GIVE_UP_START_MS) end('error', "The recorder didn't send this recording. Try another moment, or try again in a minute.");
      else if (waited > SLOW_START_MS && !s.slow) { s.slow = true; onState('slow'); }
      return;
    }
    if (!video) return;
    if (s.anchor.time === null) s.anchor = { ...s.anchor, time: video.currentTime };
    // The player reconnects when a stream ends, which would replay the recording from the start.
    if (s.lastTime !== null && video.currentTime < s.lastTime - 1) { end('ended'); return; }
    if (video.currentTime !== s.lastTime || s.paused) { s.lastTime = video.currentTime; s.lastMoveAt = now(); }
    position = positionAt(s.anchor, video.currentTime);
    onPosition(position);
    if (now() - s.lastMoveAt > STALL_MS) end('ended');
  }

  /** The speed from here on: a new anchor, so the position keeps counting at the new speed. */
  function reanchor(s, next) {
    const video = videoOf(s);
    s.anchor = { pos: position ?? s.start, time: video && s.anchor.time !== null ? video.currentTime : null, rate: next };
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
      stream: opened.stream, start, frame: null, startedAt: now(), anchor: { pos: start, time: null, rate: sessionRate },
      lastTime: null, lastMoveAt: now(), playing: false, slow: false, paused: false, controls,
    };
    if (controls && rate !== 1) control(opened.stream, { speed: rate }).catch(() => undefined);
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
      const target = position + pendingJump;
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
      reanchor(s, next);
      control(s.stream, { speed: next }).catch(() => undefined);
      return true;
    },
    speed: () => rate,
    position: () => position,
    isActive: () => session !== null,
    isPaused: () => Boolean(session?.paused),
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
