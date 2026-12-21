// Plays a saved video (a live clip or an exported recording) in the page, from the file on the
// server: any speed from 1/8× to 8×, a frame at a time while paused, and zoom into the picture.
// The recorder is not involved, so this works the same for every brand.
import { el } from '../dom.js';
import { attachPictureZoom } from '../tile-tools.js';
import { clipDuration } from '../clips-api.js';

export const SPEEDS = Object.freeze([0.125, 0.25, 0.5, 1, 2, 4, 8]);
/** Cameras record about this many pictures a second; one step moves this much. */
const STEP_FPS = 25;
const TICK_MS = 250;

/** "1/8×", "1×", "8×". @param {number} rate @returns {string} */
export const speedLabel = (rate) => (rate < 1 ? `1/${Math.round(1 / rate)}×` : `${rate}×`);

/**
 * The next speed up (+1) or down (-1) from the current one; stays at the ends.
 * @param {number} current @param {1|-1} direction @returns {number}
 */
export function nextSpeed(current, direction) {
  const at = SPEEDS.findIndex((s) => s >= current);
  const index = at === -1 ? SPEEDS.length - 1 : at;
  const exact = SPEEDS[index] === current;
  const next = direction > 0 ? index + (exact ? 1 : 0) : index - 1;
  return SPEEDS[Math.min(SPEEDS.length - 1, Math.max(0, next))];
}

/**
 * Where a frame step lands, kept inside the video.
 * @param {number} current @param {number} frames  +1 / -1 @param {number} duration
 * @returns {number}
 */
export function stepTime(current, frames, duration) {
  const end = Number.isFinite(duration) && duration > 0 ? duration : Infinity;
  return Math.min(end, Math.max(0, current + frames / STEP_FPS));
}

const button = (text, title, onClick) => el('button', {
  className: 'rec-btn', text, attrs: { type: 'button', title, 'aria-label': title }, on: { click: onClick },
});

/**
 * @param {{ onClose?: () => void }} [opts]
 * @returns {{ element: HTMLElement, open: (src: string, title: string) => void, close: () => void }}
 */
export function createClipViewer({ onClose } = {}) {
  const title = el('h3', { className: 'rec-clip-title' });
  const video = el('video', { className: 'rec-video', attrs: { preload: 'metadata', playsinline: '' } });
  const stage = el('div', { className: 'rec-stage' }, [video]);
  const zoom = attachPictureZoom(stage, { media: '.rec-video' });
  const seek = el('input', { className: 'rec-seek', attrs: { type: 'range', min: '0', max: '0', step: '0.04', value: '0', 'aria-label': 'Position in the clip' } });
  const time = el('span', { className: 'rec-clock rec-clip-time', text: '0:00 / 0:00' });
  const speed = el('select', { className: 'rec-select rec-speed', attrs: { 'aria-label': 'Playback speed' } },
    SPEEDS.map((s) => el('option', { text: speedLabel(s), attrs: { value: String(s) } })));
  const toggle = el('button', { className: 'rec-btn rec-btn-main', text: 'Play', attrs: { type: 'button' }, on: { click: () => togglePlay() } });
  const controls = el('div', { className: 'rec-controls' }, [
    button('◀|', 'One picture back (while paused)', () => step(-1)),
    toggle,
    button('|▶', 'One picture forward (while paused)', () => step(1)),
    button('Slower', 'Play slower', () => setSpeed(nextSpeed(video.playbackRate, -1))),
    speed,
    button('Faster', 'Play faster', () => setSpeed(nextSpeed(video.playbackRate, 1))),
    seek,
    time,
    button('Close', 'Close this video', () => close()),
  ]);
  const element = el('section', { className: 'rec-clip', attrs: { hidden: '', 'aria-label': 'Saved video' } }, [title, stage, controls]);
  let timer = null;

  function setSpeed(rate) {
    video.playbackRate = rate;
    speed.value = String(rate);
  }

  function step(frames) {
    video.pause();
    video.currentTime = stepTime(video.currentTime, frames, video.duration);
  }

  function togglePlay() {
    if (video.paused) video.play().catch(() => undefined);
    else video.pause();
  }

  function showTime() {
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    seek.max = String(duration);
    seek.value = String(video.currentTime);
    time.textContent = `${clipDuration(video.currentTime)} / ${clipDuration(duration)}`;
    toggle.textContent = video.paused ? 'Play' : 'Pause';
  }

  seek.addEventListener('input', () => { video.currentTime = Number(seek.value); });
  speed.addEventListener('change', () => setSpeed(Number(speed.value)));
  ['play', 'pause', 'loadedmetadata', 'seeked', 'ended'].forEach((type) => video.addEventListener(type, showTime));
  // A new file starts at the speed the person chose, not the browser's default.
  video.addEventListener('loadedmetadata', () => { video.playbackRate = Number(speed.value); });

  function open(src, text) {
    title.textContent = text;
    zoom.reset();
    setSpeed(1);
    video.src = src;
    element.hidden = false;
    video.play().catch(() => undefined);
    clearInterval(timer);
    timer = setInterval(showTime, TICK_MS);
  }

  function close() {
    clearInterval(timer);
    timer = null;
    video.pause();
    video.removeAttribute('src');
    video.load();
    element.hidden = true;
    onClose?.();
  }

  return Object.freeze({ element, open, close });
}
