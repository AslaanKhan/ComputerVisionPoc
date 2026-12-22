// "Replay the last 30 / 60 s" over a live tile. The live video keeps playing underneath, so
// "Back to live" is instant. It plays what this page kept of the live stream; when that is too
// short it asks the recorder for its own recording of those seconds instead.
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { createPlayer } from '../recordings/player.js';
import { formatClock } from '../recordings/clock.js';
import { playSnapshot } from './replay-mse.js';

const TICK_MS = 250;

/** This computer's clock time in seconds, read as the recorder's clock (both show local time). @param {number} nowMs */
export const localClockSecs = (nowMs) => Math.floor((nowMs - new Date(nowMs).getTimezoneOffset() * 60_000) / 1000);

/** "0:07 / 0:30". Pure, for tests. @param {number} done @param {number} total */
export function replayProgress(done, total) {
  const m = (s) => { const v = Math.max(0, Math.round(s)); return `${Math.floor(v / 60)}:${String(v % 60).padStart(2, '0')}`; };
  return `${m(Math.min(done, total))} / ${m(total)}`;
}

/**
 * @typedef {{ nvrId: string, cameraNo: number, name: string }} ReplayCamera
 * @typedef {{ play: (nvrId: string, cameraNo: number, start: string) => Promise<{ stream: string, media?: { url: string }, controls?: boolean }>,
 *   stop: (nvrId: string, stream: string) => Promise<unknown> }} RecorderPlayback
 */

/**
 * Opens a replay over a tile; any replay already on it is closed first.
 * @param {HTMLElement} tile
 * @param {{ secs: number, snapshot: () => import('./replay-buffer.js').ReplaySnapshot|null, camera: ReplayCamera,
 *   recorder: RecorderPlayback, now?: () => number }} opts
 * @returns {{ close: () => void }}
 */
export function openReplay(tile, { secs, snapshot, camera, recorder, now = Date.now }) {
  tile.querySelector('.tile-replay')?.dispatchEvent(new Event('replay-close'));
  let stopPlayback = () => undefined;
  let timer = null;
  const stage = el('div', { className: 'replay-stage' });
  const state = el('div', { className: 'tile-state replay-message', attrs: { 'aria-live': 'polite' } });
  const text = el('span', { className: 'replay-text' });
  const fill = el('span', { className: 'replay-fill' });
  const again = el('button', { className: 'tile-action', attrs: { type: 'button', title: 'Play this replay again' }, on: { click: (e) => { e.stopPropagation(); start(); } } }, [icon('arrow-counter-clockwise', { size: 14 }), el('span', { text: 'Again' })]);
  const live = el('button', { className: 'tile-action replay-live', attrs: { type: 'button', title: 'Back to the live picture' }, on: { click: (e) => { e.stopPropagation(); close(); } } }, [icon('broadcast', { size: 14 }), el('span', { text: 'Back to live' })]);
  const overlay = el('div', { className: 'tile-replay', attrs: { role: 'group', 'aria-label': `Replay of ${camera.name}` } }, [
    stage, state,
    el('div', { className: 'replay-bar' }, [
      el('span', { className: 'tile-badge replay-badge', text: 'Replay' }), text,
      el('span', { className: 'replay-track', attrs: { 'aria-hidden': 'true' } }, [fill]), again, live,
    ]),
  ]);
  // Clicks on the replay are not clicks on the tile (they would select, drag or enlarge it).
  ['click', 'dblclick', 'pointerdown'].forEach((type) => overlay.addEventListener(type, (e) => e.stopPropagation()));
  overlay.addEventListener('replay-close', () => close());

  const say = (message) => { state.hidden = !message; state.replaceChildren(message ? el('span', { text: message }) : ''); };

  function close() {
    clearInterval(timer);
    stopPlayback();
    overlay.remove();
    tile.classList.remove('replaying');
  }

  /** Plays what the page kept. `note` says why it is shorter than asked. */
  function fromBuffer(snap, note = '') {
    clearInterval(timer);
    const video = el('video', { className: 'replay-video', attrs: { muted: '', playsinline: '' } });
    video.muted = true;
    stage.replaceChildren(video);
    text.textContent = note || `Last ${secs} s`;
    say(note ? '' : 'Getting the replay ready…');
    again.hidden = true;
    stopPlayback = playSnapshot(video, snap, { onReady: () => say(''), onError: (m) => say(m) });
    video.addEventListener('ended', () => { again.hidden = false; fill.style.width = '100%'; });
    timer = setInterval(() => {
      if (!overlay.isConnected) { close(); return; }
      const done = video.currentTime - snap.startAt;
      fill.style.width = `${Math.min(100, Math.max(0, (done / snap.seconds) * 100))}%`;
      if (!note) text.textContent = `Last ${secs} s · ${replayProgress(done, snap.seconds)}`;
    }, TICK_MS);
  }

  /** Asks the recorder for its recording from `secs` ago; falls back to what was kept. */
  function fromRecorder(partial) {
    clearInterval(timer);
    const from = localClockSecs(now()) - secs;
    text.textContent = `From the recorder, ${formatClock(from).slice(11)}`;
    say('Asking the recorder for this replay…');
    const player = createPlayer(stage, {
      open: (startSecs) => recorder.play(camera.nvrId, camera.cameraNo, formatClock(startSecs)),
      close: (stream) => recorder.stop(camera.nvrId, stream),
      onPosition: (pos) => { text.textContent = `From the recorder · ${formatClock(pos).slice(11)}`; fill.style.width = `${Math.min(100, ((pos - from) / secs) * 100)}%`; },
      onState: (s, message) => {
        if (s === 'playing') say('');
        else if (s === 'slow') say('The recorder is slow to send this replay…');
        else if (s === 'ended') { say(''); again.hidden = false; }
        else if (s === 'error') {
          player.stop();
          if (partial) fromBuffer(partial, `Only the last ${Math.floor(partial.seconds)} s were kept here; the recorder could not send more.`);
          else say(`${message || 'The recorder could not send this replay.'} Recordings has everything the recorder kept.`);
        }
      },
    });
    stopPlayback = () => player.stop();
    again.hidden = true;
    timer = setInterval(() => { if (!overlay.isConnected) close(); }, TICK_MS * 4);
    player.play(from);
  }

  function start() {
    clearInterval(timer);
    stopPlayback();
    const snap = snapshot();
    if (snap && !snap.short) fromBuffer(snap);
    else fromRecorder(snap);
  }

  tile.classList.add('replaying');
  tile.append(overlay);
  start();
  live.focus({ preventScroll: true });
  return { close };
}
