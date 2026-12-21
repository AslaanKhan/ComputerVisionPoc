import { promises as fs } from 'node:fs';
import path from 'node:path';

const CONTENT_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  // The Motion lab's object detection (public/vendor/vision, see scripts/setup-vision.js)
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.tflite': 'application/octet-stream',
});

/**
 * Serves files from publicDir, refusing anything that resolves outside it.
 * @param {string} publicDir
 * @returns {(res: import('node:http').ServerResponse, pathname: string) => Promise<boolean>}
 */
export function createStaticHandler(publicDir) {
  const root = path.resolve(publicDir);
  return async (res, pathname) => {
    let relative;
    try {
      relative = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
    } catch {
      return false;
    }
    const file = path.resolve(root, `.${relative}`);
    if (!file.startsWith(root + path.sep)) return false;
    const type = CONTENT_TYPES[path.extname(file).toLowerCase()];
    if (!type) return false;
    try {
      const body = await fs.readFile(file);
      res.writeHead(200, {
        'Content-Type': type,
        'Content-Length': body.length,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(body);
      return true;
    } catch {
      return false;
    }
  };
}
