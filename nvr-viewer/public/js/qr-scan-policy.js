/**
 * Limits for the QR scanner (qr-scan.js). Pure, so tested on its own.
 */

/** Waits after the 1st, 2nd and 3rd reader error before trying the camera picture again. */
const RETRY_DELAYS_MS = Object.freeze([500, 1000, 2000]);
/** Photos are decoded no bigger than this on their longer side (plenty for a QR code). */
export const PHOTO_SIDE = 1600;
/** Bigger photos are refused before decoding: 64 MP covers today's phone cameras. */
export const MAX_PHOTO_PIXELS = 64e6;
const MAX_PHOTO_SIDE = 20000;

/**
 * How long to wait before reading again after `failures` reader errors in a row.
 * @param {number} failures @returns {number|null} null: give up
 */
export function retryDelay(failures) {
  return Number.isInteger(failures) && failures >= 1 ? RETRY_DELAYS_MS[failures - 1] ?? null : null;
}

/**
 * Whether a photo of this size is read, and the width to decode it at (keeps its proportions).
 * @param {{ width: number, height: number }} size
 * @returns {{ ok: true, resizeWidth: number|undefined } | { ok: false, message: string }}
 */
export function photoPlan({ width, height }) {
  const ok = [width, height].every((n) => Number.isFinite(n) && n >= 1 && n <= MAX_PHOTO_SIDE);
  if (!ok || width * height > MAX_PHOTO_PIXELS) {
    return { ok: false, message: 'That photo is too large or could not be read. Use a smaller photo of just the code.' };
  }
  const longer = Math.max(width, height);
  if (longer <= PHOTO_SIDE) return { ok: true, resizeWidth: undefined };
  return { ok: true, resizeWidth: Math.max(1, Math.floor(width * (PHOTO_SIDE / longer))) };
}
