// Sends a file from disk, with byte ranges so a browser's <video> can seek in it.
import { createReadStream } from 'node:fs';

const RANGE_RE = /^bytes=(\d*)-(\d*)$/;

/**
 * The one byte range asked for, or null for the whole file; 'invalid' when it cannot be served.
 * @param {string|undefined} header @param {number} size
 * @returns {{ start: number, end: number }|null|'invalid'}
 */
export function parseRange(header, size) {
  if (!header) return null;
  const m = RANGE_RE.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return 'invalid';
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (!suffix) return 'invalid';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (start >= size || end < start) return 'invalid';
  return { start, end };
}

/** A file name safe inside a Content-Disposition header (letters, digits, - _ . only). */
const safeName = (name) => String(name).replace(/[^\w.-]/g, '_').slice(0, 120) || 'video.mp4';

/**
 * @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res
 * @param {{ path: string, size: number }} file
 * @param {{ contentType: string, downloadName?: string }} opts  downloadName: save instead of show
 */
export function sendFile(req, res, file, { contentType, downloadName }) {
  const range = parseRange(req.headers.range, file.size);
  const headers = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(downloadName ? { 'Content-Disposition': `attachment; filename="${safeName(downloadName)}"` } : {}),
  };
  if (range === 'invalid') {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${file.size}` });
    res.end();
    return;
  }
  const { start, end } = range ?? { start: 0, end: file.size - 1 };
  res.writeHead(range ? 206 : 200, {
    ...headers,
    'Content-Length': end - start + 1,
    ...(range ? { 'Content-Range': `bytes ${start}-${end}/${file.size}` } : {}),
  });
  if (req.method === 'HEAD') { res.end(); return; }
  const stream = createReadStream(file.path, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}
