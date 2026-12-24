// Plays a recording in the page's own <video>, from the server's short-lived copy (video-feed.js): any
// speed, pause and short skips are the browser's own and happen at once; the server is asked only for
// what is not here yet. Same shape as createPlayer (player.js), which stays for recorders and browsers
// this cannot serve.
import { el } from '../dom.js';
import { createFeed, UnplayableError } from './video-feed.js';

const TICK_MS = 250;
const SLOW_START_MS = 20_000;
const GIVE_UP_START_MS = 45_000;
/** Skips to a moment that is not here are gathered into one. */
const JUMP_GATHER_MS = 300;
/** Standing still this long while playing is shown as waiting. */
const WAITING_MS = 700;
/** Paused this long, nothing more is brought in until it plays on. */
const IDLE_AFTER_MS = 60_000;
/** Less than this left and nothing coming in: more is asked for. */
const LOW_SECS = 15;
const END_SECS = 0.4;
/** After a broken connection the rest is asked for again, this often in a row and this far apart. */
const MAX_RETRIES = 4;
const RETRY_MS = 1_500;
/** Codes of an answer that will be the same next time. */
const FINAL_CODES = new Set(['NOT_FOUND', 'PLAYBACK_TOO_OLD', 'PERMISSION_DENIED', 'UNAUTHENTICATED', 'NOT_SUPPORTED', 'VALIDATION']);
const NOT_SENT = "The recorder didn't send this recording. Try another moment, or try again in a minute.";

/**
 * @param {HTMLElement} stage  where the video goes
 * @param {{ open: (from: number, signal: AbortSignal) => Promise<{ start: number, body: ReadableStream<Uint8Array> }>,
 *   onward: (secs: number) => number|null, onUnplayable: (from: number) => void,
 *   onLeave?: (video: HTMLVideoElement|null) => void, landing?: (target: number, delta: number) => number,
 *   onState: (state: 'idle'|'starting'|'slow'|'playing'|'paused'|'ended'|'error', message?: string) => void,
 *   onPosition: (secs: number) => void, onSound?: (hasSound: boolean) => void, now?: () => number,
 *   feedOf?: typeof createFeed }} deps
 *   onward: the next recorded moment from there on; onUnplayable: this browser cannot play this video
 */
export function createBufferedPlayer(stage, {
  open, onward, onUnplayable, onLeave = () => undefined, landing = (target) => target, onState, onPosition,
  onSound = () => undefined, now = Date.now, feedOf = createFeed,
}) {
  let video = null;
  let feed = null;
  let timer = null;
  let jumpTimer = null;
  let rate = 1;
  let position = null;
  let target = null; // the moment to show as soon as it is here
  let wantsPlay = false;
  let shown = 'idle';
  let askedAt = 0;
  let pausedAt = 0;
  let movedAt = 0;
  let lastTime = 0;
  let isLast = false; // nothing is recorded after what is here
  let askedEdge = null; // where the last answer that went on from what is here was asked from
  let retries = 0;
  let retryAt = 0;
  let isMuted = false;

  function show(state, message) {
    if (state === shown && !message) return;
    if ((state === 'starting' || state === 'ended') && shown === 'playing') onLeave(video);
    shown = state;
    onState(state, message);
  }

  function setPosition(secs) {
    position = Math.floor(secs);
    onPosition(position);
  }

  /** Takes everything down; the position stays (resume carries on from it). */
  function leave() {
    clearInterval(timer);
    clearTimeout(jumpTimer);
    feed?.close();
    video?.remove();
    timer = null; feed = null; video = null; target = null;
    isLast = false; askedEdge = null; retries = 0; retryAt = 0;
  }

  function finish(state, message) {
    if (video && shown !== 'starting' && shown !== 'slow') onLeave(video);
    leave();
    shown = state;
    onState(state, message);
  }

  function start() {
    const mine = video;
    mine.playbackRate = rate;
    mine.play().catch((err) => {
      // Sound without a click first is refused by some browsers: then without it.
      if (err.name !== 'NotAllowedError' || mine !== video || mine.muted) return;
      mine.muted = true;
      isMuted = true;
      onSound(true);
      mine.play().catch(() => undefined);
    });
  }

  function onFeedError(err) {
    if (err instanceof UnplayableError || err.code === 'NO_CONVERT') { const from = target ?? position; leave(); shown = 'idle'; onUnplayable(from); return; }
    if (target === null && err.code === 'NOT_FOUND') { isLast = true; return; }
    if (FINAL_CODES.has(err.code) || (target !== null && err.code) || retries >= MAX_RETRIES) {
      if (target !== null || feed.ahead() < END_SECS) finish('error', err.code ? err.message : NOT_SENT);
      else isLast = true;
      return;
    }
    retries += 1;
    askedEdge = null;
    retryAt = now() + RETRY_MS;
  }

  function newFeed(from) {
    video = el('video', { className: 'rec-video', attrs: { playsinline: '', 'aria-label': 'Recording' } });
    video.muted = isMuted;
    stage.append(video);
    feed = feedOf(video, {
      open, from, rate: () => rate,
      onStart: (secs, { hasSound }) => {
        onSound(hasSound);
        retries = 0;
        if (target === null) return;
        video.currentTime = feed.toMedia(Math.max(target, secs) + 0.01);
        target = null;
        lastTime = video.currentTime;
      },
      // The server's copy ends at a file's end, or when it grew large: keepComing asks for the rest.
      onEnd: (secs) => { if (secs === null && target !== null) finish('error', NOT_SENT); },
      onError: (err) => { if (feed) onFeedError(err); },
    });
    timer = setInterval(tick, TICK_MS);
  }

  /** Something is asked of the server for the moment to show. */
  function ask(secs) {
    if (feed && !feed.reaches(secs)) leave();
    if (!feed) newFeed(secs);
    target = secs;
    isLast = false;
    askedEdge = null;
    retries = 0;
    retryAt = 0;
    askedAt = now();
    feed.start(secs);
  }

  function goTo(secs) {
    clearTimeout(jumpTimer);
    jumpTimer = null;
    setPosition(secs);
    if (feed?.has(secs)) {
      if (target !== null) feed.halt(); // it was coming for another moment
      target = null;
      isLast = false;
      askedEdge = null;
      video.currentTime = feed.toMedia(secs);
      lastTime = video.currentTime;
      movedAt = now();
      if (wantsPlay) start(); else show('paused');
      return;
    }
    if (shown === 'playing') onLeave(video);
    shown = '';
    show('starting');
    ask(secs);
    if (wantsPlay) start(); // within the click, so sound is allowed
  }

  /** More is asked for when what is here runs out and nothing is coming. */
  function keepComing() {
    if (isLast || !wantsPlay || jumpTimer !== null || (retryAt && now() < retryAt)) return;
    const edge = feed.edge();
    if (feed.isComingFrom(edge) || feed.aheadTo(edge) > LOW_SECS * Math.max(1, rate)) return;
    // Asked from here before, and nothing came: there is no more.
    let next = askedEdge !== null && Math.abs(edge - askedEdge) < 1 ? null : onward(edge + 1);
    if (next !== null && next <= edge + 1) next = edge; // it goes on right there: from the keyframe before it
    askedEdge = edge;
    if (next === null) { if (!feed.isComing()) isLast = true; } else feed.start(next, edge);
  }

  function tickWaiting() {
    const waited = now() - askedAt;
    if (waited > GIVE_UP_START_MS) { finish('error', NOT_SENT); return; }
    if (waited > SLOW_START_MS) show('slow');
    if (retryAt && now() >= retryAt && !feed.isComing()) { retryAt = 0; feed.start(target); }
  }

  function tick() {
    if (!feed) return;
    if (target !== null) { tickWaiting(); return; }
    keepComing();
    feed.trim();
    if (jumpTimer === null) setPosition(feed.toClock(video.currentTime));
    if (!wantsPlay) {
      if (video.readyState >= 2) show('paused');
      if (feed.isComing() && now() - pausedAt > IDLE_AFTER_MS) { feed.halt(); askedEdge = null; }
      return;
    }
    if (video.currentTime !== lastTime) {
      lastTime = video.currentTime;
      movedAt = now();
      if (!video.seeking && video.readyState >= 2) show('playing');
      return;
    }
    if (feed.ahead() < END_SECS) {
      const next = feed.overGap();
      if (next !== null) { video.currentTime = next + 0.01; movedAt = now(); return; }
      if (isLast) { finish('ended'); return; }
    }
    if (video.paused) start(); // the browser stopped it (another tab's sound, a phone call)
    if (now() - movedAt > WAITING_MS) { askedAt = shown === 'playing' ? now() : askedAt; show('starting'); }
  }

  return Object.freeze({
    /** Plays from a clock second; at once when it is here. */
    play(secs) { wantsPlay = true; goTo(secs); return Promise.resolve(); },
    pause() {
      wantsPlay = false;
      pausedAt = now();
      video?.pause();
      show('paused');
    },
    resume() {
      if (position === null) return;
      wantsPlay = true;
      if (!feed) { goTo(position); return; }
      movedAt = now();
      start();
      if (target !== null) show('starting');
    },
    /** Skips by `deltaSecs`; quick skips add up. */
    jump(deltaSecs) {
      if (position === null) return;
      const to = landing(position + deltaSecs, deltaSecs);
      if (feed?.has(to)) { goTo(to); return; }
      setPosition(to);
      clearTimeout(jumpTimer);
      jumpTimer = setTimeout(() => goTo(to), JUMP_GATHER_MS);
    },
    /** @param {number} next  1/8 to 8 @returns {boolean} */
    setSpeed(next) {
      rate = next;
      if (video) video.playbackRate = next;
      return true;
    },
    speed: () => rate,
    position: () => position,
    isActive: () => feed !== null,
    isPaused: () => feed !== null && !wantsPlay,
    video: () => (video && target === null ? video : null),
    /** @param {boolean} on */
    setMuted(on) { isMuted = on; if (video) video.muted = on; },
    isMuted: () => isMuted,
    /** Ends playback and forgets the position (a new camera or day starts afresh). */
    stop() {
      const was = feed !== null;
      leave();
      wantsPlay = false;
      position = null;
      if (was) { shown = 'idle'; onState('idle'); }
    },
  });
}
