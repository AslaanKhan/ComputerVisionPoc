// Keeps the last picture of a recording on screen while the recorder is asked for the next moment,
// instead of a black box; and saves the picture on screen as a file.
import { el } from '../dom.js';
import { formatClock } from './clock.js';

const JPEG_QUALITY = 0.92;

/** Draws a video's current picture on a canvas; false when there is none yet. */
function drawPicture(canvas, video) {
  if (!video?.videoWidth || video.readyState < 2) return false;
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const ctx = canvas.getContext?.('2d');
  if (!ctx) return false;
  ctx.drawImage(video, 0, 0);
  return true;
}

/** "Gate-2026-12-21-10-15-32.jpg" @param {string} camera @param {number} secs */
export function pictureName(camera, secs) {
  const safe = String(camera ?? '').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') || 'camera';
  return `${safe}-${formatClock(secs).replace(/[T:]/g, '-')}.jpg`;
}

export function createHeldPicture() {
  const canvas = el('canvas', { className: 'rec-held', attrs: { 'aria-hidden': 'true' } });
  canvas.hidden = true;
  let has = false;
  return Object.freeze({
    element: canvas,
    /** Takes the picture a player is showing, before it goes. @param {HTMLVideoElement|null} video */
    take(video) { if (drawPicture(canvas, video)) has = true; },
    /** @param {boolean} on */
    show(on) { canvas.hidden = !(on && has); },
    /** Another camera or day: the old picture is not its picture. */
    clear() { has = false; canvas.hidden = true; },
    /** The picture kept, when it is what is on screen. @returns {HTMLCanvasElement|null} */
    current: () => (has && !canvas.hidden ? canvas : null),
  });
}

/**
 * The picture on screen as a JPEG, or null when there is none.
 * @param {HTMLVideoElement|null} video @param {HTMLCanvasElement|null} held
 * @returns {Promise<Blob|null>}
 */
export function pictureBlob(video, held) {
  const canvas = document.createElement('canvas');
  const source = drawPicture(canvas, video) ? canvas : held;
  return source ? new Promise((done) => { source.toBlob(done, 'image/jpeg', JPEG_QUALITY); }) : Promise.resolve(null);
}

/** Hands a file made in the page to the browser's downloads. @param {Blob} blob @param {string} name */
export function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = el('a', { attrs: { href: url, download: name } });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
