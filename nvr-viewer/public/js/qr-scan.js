/**
 * The "Scan QR code" window: the camera picture (phone or laptop webcam) and "Upload a photo".
 * Resolves with the code's text, or null when closed. The camera stops as soon as the window
 * closes, the tab is hidden or left, or the address changes. The camera needs a secure page:
 * https:// (as on test8) or this computer (127.0.0.1, localhost).
 */
import { el } from './dom.js';
import { icon } from './icons.js';
import { createQrReader } from './qr-reader.js';
import { cameraErrorText } from './qr-scan-copy.js';
import { photoPlan, retryDelay } from './qr-scan-policy.js';
import { focusBack, uniqueId } from './dialog-helpers.js';

/** How often the camera picture is read while scanning. */
const SCAN_EVERY_MS = 300;
/** Photo files bigger than this are refused before reading (a phone photo is a few MB). */
const MAX_PHOTO_BYTES = 25 * 1024 * 1024;
const HELP = "Hold the code inside the frame. It is on the recorder's label, or on its screen: for example Hikvision under Network › Platform Access (Hik-Connect), CP Plus under Network › P2P.";
const READ_FAILED = 'The camera picture could not be read, so the camera was turned off. Upload a photo of the code instead.';

/** Opens the camera, the back one on a phone. @returns {Promise<MediaStream>} */
async function startCamera() {
  if (!window.isSecureContext) throw Object.assign(new Error('insecure'), { name: 'insecure' });
  if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error('unsupported'), { name: 'unsupported' });
  return navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
}

/** A photo's size, read from the file without decoding it into memory yet. */
function photoSize(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ img, width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => resolve({ img: null, width: 0, height: 0 });
    img.src = url;
  });
}

/**
 * Reads a QR code from a photo: checks its size first, decodes it no bigger than needed, and
 * frees the decoded picture afterwards. @returns {Promise<string|null>} @throws {Error} with a message to show
 */
async function readPhotoFile(file, reader) {
  const url = URL.createObjectURL(file);
  let bitmap = null;
  try {
    const { img, width, height } = await photoSize(url);
    const plan = photoPlan({ width, height });
    if (!plan.ok) throw new Error(plan.message);
    if ('createImageBitmap' in window) {
      bitmap = await createImageBitmap(file, plan.resizeWidth ? { resizeWidth: plan.resizeWidth, resizeQuality: 'medium' } : {});
    }
    return await reader.read(bitmap ?? img);
  } finally {
    bitmap?.close?.();
    URL.revokeObjectURL(url);
  }
}

function buildDialog() {
  const titleId = uniqueId('qr-scan-title');
  const fileId = uniqueId('qr-photo');
  const video = el('video', { className: 'qr-video', attrs: { muted: '', playsinline: '', autoplay: '', 'aria-label': 'Camera picture' } });
  video.muted = true;
  const box = el('div', { className: 'qr-video-box' }, [video, el('span', { className: 'qr-frame', attrs: { 'aria-hidden': 'true' } })]);
  const status = el('p', { className: 'qr-status', text: 'Starting the camera…', attrs: { role: 'status', 'aria-live': 'polite' } });
  const file = el('input', { className: 'visually-hidden qr-photo', attrs: { type: 'file', accept: 'image/*', id: fileId } });
  const close = el('button', { className: 'icon-btn', attrs: { type: 'button', title: 'Close', 'aria-label': 'Close' } }, [icon('x')]);
  const cancel = el('button', { className: 'btn btn-quiet', text: 'Cancel', attrs: { type: 'button' } });
  const upload = el('label', { className: 'btn', attrs: { for: fileId } }, [icon('upload-simple'), 'Upload a photo of the code', file]);
  const dialog = el('dialog', { className: 'qr-dialog', attrs: { 'aria-labelledby': titleId } }, [
    el('div', { className: 'dialog-body' }, [
      el('div', { className: 'dialog-head' }, [el('h2', { text: "Scan the recorder's QR code", attrs: { id: titleId } }), close]),
      el('p', { className: 'qr-help', text: HELP }),
      box, status,
      el('div', { className: 'dialog-actions' }, [upload, el('span', { className: 'add-actions-gap' }), cancel]),
    ]),
  ]);
  return { dialog, video, box, status, file, close, cancel };
}

/**
 * Opens the scanner over the page.
 * @param {{ returnFocus?: HTMLElement|null }} [opts]
 * @returns {Promise<string|null>}
 */
export function openQrScanner({ returnFocus = null } = {}) {
  return new Promise((resolve) => {
    const ui = buildDialog();
    let stream = null;
    let timer = null;
    let reader = null;
    let failures = 0;
    let done = false;

    const say = (text, isError = false) => {
      ui.status.textContent = text;
      ui.status.classList.toggle('is-error', isError);
    };

    function stopCamera() {
      clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
      stream = null;
      ui.video.srcObject = null;
    }

    const onHidden = () => { if (document.visibilityState === 'hidden') finish(null); };
    const onLeave = () => finish(null);

    function finish(text) {
      if (done) return;
      done = true;
      stopCamera();
      document.removeEventListener('visibilitychange', onHidden);
      window.removeEventListener('pagehide', onLeave);
      window.removeEventListener('hashchange', onLeave);
      if (ui.dialog.open) ui.dialog.close();
      ui.dialog.remove();
      focusBack(returnFocus);
      resolve(text);
    }

    const getReader = async () => { reader ??= await createQrReader(); return reader; };

    async function scanFrame() {
      if (done || !stream) return;
      try {
        if (ui.video.readyState >= 2) {
          const text = await (await getReader()).read(ui.video);
          if (text) { finish(text); return; }
        }
        failures = 0;
        timer = setTimeout(scanFrame, SCAN_EVERY_MS);
      } catch {
        // A passing hiccup is retried a few times, more slowly; then the camera is turned off.
        failures += 1;
        const wait = retryDelay(failures);
        if (wait === null) { stopCamera(); ui.box.hidden = true; say(READ_FAILED, true); return; }
        timer = setTimeout(scanFrame, wait);
      }
    }

    async function startScanning() {
      try {
        stream = await startCamera();
        if (done) { stopCamera(); return; }
        ui.video.srcObject = stream;
        await ui.video.play().catch(() => undefined);
        say('Looking for a QR code…');
        scanFrame();
      } catch (err) {
        ui.box.hidden = true;
        say(cameraErrorText(err), true);
      }
    }

    async function readPhoto() {
      const photo = ui.file.files?.[0];
      ui.file.value = '';
      if (!photo) return;
      if (photo.size > MAX_PHOTO_BYTES) { say('That photo is too big. Use a smaller photo of just the code.', true); return; }
      say('Reading the photo…');
      try {
        const text = await readPhotoFile(photo, await getReader());
        if (text) { finish(text); return; }
        say('No QR code was found in that photo. Try a sharper photo, closer to the code and without glare.', true);
      } catch (err) {
        say(err?.message || 'That photo could not be read.', true);
      }
    }

    ui.close.addEventListener('click', () => finish(null));
    ui.cancel.addEventListener('click', () => finish(null));
    ui.dialog.addEventListener('close', () => finish(null)); // Esc
    ui.file.addEventListener('change', readPhoto);
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('pagehide', onLeave);
    window.addEventListener('hashchange', onLeave);
    document.body.append(ui.dialog);
    ui.dialog.showModal();
    ui.cancel.focus();
    startScanning();
  });
}
