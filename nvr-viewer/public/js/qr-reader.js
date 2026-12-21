/**
 * Reads QR codes from the camera picture or a photo, inside this browser. Uses the browser's own
 * BarcodeDetector where it has one, else the vendored jsQR (Apache-2.0, public/vendor/jsqr, see
 * its NOTICE.txt), loaded from this app the first time it is needed. No network call to anyone else.
 */

const JSQR_URL = new URL('../vendor/jsqr/jsQR.js', import.meta.url).href;
/** Big photos are shrunk to this many pixels on their longer side before reading (fast enough on phones). */
const MAX_SIDE = 1280;

let jsQrLoad = null;

/** Loads jsQR once, as a classic script (it is a UMD bundle, not a module). */
function loadJsQr() {
  if (window.jsQR) return Promise.resolve(window.jsQR);
  jsQrLoad ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = JSQR_URL;
    script.async = true;
    script.onload = () => (window.jsQR ? resolve(window.jsQR) : reject(new Error('The QR reader did not load.')));
    script.onerror = () => { jsQrLoad = null; reject(new Error('The QR reader could not be loaded. Reload the page and try again.')); };
    document.head.append(script);
  });
  return jsQrLoad;
}

/** The browser's own QR reader, or null when it has none (or it does not read QR codes). */
async function nativeDetector() {
  if (!('BarcodeDetector' in window)) return null;
  try {
    const formats = await window.BarcodeDetector.getSupportedFormats();
    return formats.includes('qr_code') ? new window.BarcodeDetector({ formats: ['qr_code'] }) : null;
  } catch {
    return null;
  }
}

/** Width and height of a video, image or bitmap. */
const sizeOf = (source) => ({
  width: source.videoWidth || source.naturalWidth || source.width || 0,
  height: source.videoHeight || source.naturalHeight || source.height || 0,
});

/**
 * A reader for one scanning session.
 * @returns {Promise<{ read: (source: HTMLVideoElement|ImageBitmap|HTMLImageElement) => Promise<string|null>, kind: 'native'|'jsqr' }>}
 *   read: the text of the first QR code in the picture, or null when there is none (yet)
 */
export async function createQrReader() {
  const detector = await nativeDetector();
  if (detector) {
    return {
      kind: 'native',
      async read(source) {
        const codes = await detector.detect(source);
        return codes.find((c) => typeof c.rawValue === 'string' && c.rawValue)?.rawValue ?? null;
      },
    };
  }
  const jsQR = await loadJsQr();
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', { willReadFrequently: true });
  return {
    kind: 'jsqr',
    async read(source) {
      const { width, height } = sizeOf(source);
      if (!width || !height) return null;
      const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
      context.drawImage(source, 0, 0, canvas.width, canvas.height);
      const image = context.getImageData(0, 0, canvas.width, canvas.height);
      return jsQR(image.data, image.width, image.height, { inversionAttempts: 'attemptBoth' })?.data || null;
    },
  };
}
