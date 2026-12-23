// The app's pages: the web app's own files, with the security policy the web server gives them.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const INLINE_SCRIPT = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g;
const PAGES = Object.freeze(['index.html', 'popout.html', 'live-rtc.html']);

/** The policy, allowing exactly the scripts written inside our own pages. @param {string[]} pages  their HTML */
export function contentPolicy(pages) {
  const hashes = [...new Set(pages.flatMap((html) => [...html.matchAll(INLINE_SCRIPT)].map(([, code]) => `'sha256-${createHash('sha256').update(code).digest('base64')}'`)))];
  return [
    "default-src 'self'", ["script-src 'self'", ...hashes].join(' '), "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
    "media-src 'self' blob:", "connect-src 'self'", "frame-src 'self'", "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'self'",
  ].join('; ');
}

/**
 * @param {{ publicDir: string, createStaticHandler: (dir: string) => (res: object, pathname: string) => Promise<boolean> }} deps
 * @returns {(res: import('node:http').ServerResponse, pathname: string) => Promise<boolean>}
 */
export function createPages({ publicDir, createStaticHandler }) {
  const serve = createStaticHandler(publicDir);
  const policy = contentPolicy(PAGES.map((name) => readFileSync(path.join(publicDir, name), 'utf8')));
  return (res, pathname) => {
    res.setHeader('Content-Security-Policy', policy);
    res.setHeader('Referrer-Policy', 'no-referrer');
    return serve(res, pathname);
  };
}
