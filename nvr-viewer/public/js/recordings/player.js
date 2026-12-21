// Plays a recording in go2rtc's player (the same one live video uses). Every start, seek and
// resume is a new play session on the server; the previous one is closed straight away.
// go2rtc's player is built for live video: it speeds up to catch up with what it has buffered
// and reconnects (restarting the recording) when the stream ends. So pausing ends the session
// and resuming starts a new one at the same moment, and a stream that stops moving is closed.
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

/** The player page for a stream; relative so it resolves under the page's <base href>. */
export const playerUrl = (mediaUrl, stream) =>
  `${String(mediaUrl || '/media').replace(/^\//, '')}/stream.html?src=${encodeURIComponent(stream)}&mode=mse`;

/**
 * @param {HTMLElement} stage  where the video goes
 * @param {{ open: (start: number) => Promise<{ stream: string, media?: { url: string } }>,
 *   close: (stream: string) => Promise<unknown>,
 *   onState: (state: 'idle'|'starting'|'slow'|'playing'|'paused'|'ended'|'error', message?: string) => void,
 *   onPosition: (secs: number) => void, now?: () => number }} deps
 */
export function createPlayer(stage, { open, close, onState, onPosition, now = Date.now }) {
  let session = null; // { stream, start, frame, startedAt, firstTime, lastTime, lastMoveAt, playing }
  let seq = 0;
  let position = null;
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
    if (s.firstTime === null) s.firstTime = video.currentTime;
    // The player reconnects when a stream ends, which would replay the recording from the start.
    if (s.lastTime !== null && video.currentTime < s.lastTime - 1) { end('ended'); return; }
    if (video.currentTime !== s.lastTime) { s.lastTime = video.currentTime; s.lastMoveAt = now(); }
    position = positionOf(s.start, s.firstTime, video.currentTime);
    onPosition(position);
    if (now() - s.lastMoveAt > STALL_MS) end('ended');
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
              onState('playing');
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
    session = { stream: opened.stream, start, frame: null, startedAt: now(), firstTime: null, lastTime: null, lastMoveAt: now(), playing: false, slow: false };
    attach(session, opened.media?.url);
    timer = setInterval(tick, TICK_MS);
  }

  return Object.freeze({
    play,
    /** Ends the session but remembers where it was, so resume() carries on from there. */
    pause() {
      seq += 1;
      if (session) end('paused');
      else onState('paused');
    },
    resume: () => (position === null ? undefined : play(position)),
    /** Seeks by `deltaSecs` from where playback is; quick clicks add up into one seek. */
    jump(deltaSecs) {
      if (position === null) return;
      pendingJump += deltaSecs;
      const target = position + pendingJump;
      onPosition(target);
      clearTimeout(jumpTimer);
      jumpTimer = setTimeout(() => play(target), JUMP_GATHER_MS);
    },
    position: () => position,
    isActive: () => session !== null,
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
