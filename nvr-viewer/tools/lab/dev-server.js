// Local lab server, for testing on this computer only (never deployed):
// - /nvr/…            this checkout's public/ files, so lab changes can be tried without a deploy;
// - /nvr/lab-tools/…  the marking and scoring pages in tools/lab/;
// - /lab-data/…       the test set on this computer (store.js);
// - /lab-findings/…   faces, people and sightings the lab saved (findings-db.js, findings-routes.js),
//                      the every-frame test (frames-store.js, frames-routes.js),
//                      and recorded video (video-routes.js);
// - /lab-watch/…      recording cameras and running the lab on them unattended (watch-station.js);
// - /lab-ai/session   where the TensorRT service (../nvr-ai-service) listens and its token (ai-session.js);
// - /nvr/api/status   the app's own answer with the AI lab switched on (status-flag.js): the app keeps
//                      it off (NVR_APP_LAB unset), and only pages opened here show it;
// - everything else   passed to a running NVR Viewer (LAB_UPSTREAM), e.g. test8 through an SSH tunnel.
// Usage: node tools/lab/dev-server.js   (LAB_PORT=8795 LAB_UPSTREAM=http://127.0.0.1:8794
//        LAB_DATA_DIR=../nvr-lab-testset LAB_FINDINGS_DIR=../nvr-lab-findings LAB_FINDINGS_DAYS=0 (0: findings kept with no time limit)
//        LAB_APP_BASE=<LAB_UPSTREAM>/nvr LAB_VIDEO_HOURS=48 LAB_VIDEO_GB=60 by default; LAB_BROWSER=<exe>
//        and LAB_WATCH_WINDOW=1 to pick or show the watcher browser; LAB_WATCH=0 runs without the watch station,
//        LAB_VIDEO_DIR serves recorded video from another folder, e.g. for a test server; LAB_AI=0 keeps the lab
//        off the TensorRT service, LAB_AI_SESSION=<its run/session.json> if it lives elsewhere). Listens on 127.0.0.1 only.
import http from 'node:http';
import net from 'node:net';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contentType, createStore, MAX_BYTES } from './store.js';
import { createFindings } from './findings-db.js';
import { createFindingsHandler, FINDINGS_PREFIX } from './findings-routes.js';
import { createFramesHandler, isFrameRoute } from './frames-routes.js';
import { createVideoHandler, isVideoRoute } from './video-routes.js';
import { createWatchHandler, WATCH_PREFIX } from './watch-routes.js';
import { createWatchStation } from './watch-station.js';
import { AI_SESSION_PATH, createAiSessionHandler } from './ai-session.js';
import { STATUS_PATH, withLabOn } from './status-flag.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const PUBLIC = path.join(ROOT, 'public');
const PORT = Number(process.env.LAB_PORT || 8795);
const UPSTREAM = new URL(process.env.LAB_UPSTREAM || 'http://127.0.0.1:8794');
const store = createStore(path.resolve(ROOT, process.env.LAB_DATA_DIR || '../nvr-lab-testset'));
const findings = openFindings();
const serveFindings = createFindingsHandler(findings);
const serveFrames = createFramesHandler(findings?.frames ?? null);
const APP_BASE = process.env.LAB_APP_BASE || `${UPSTREAM.origin}/nvr`;
const station = openStation();
const serveWatch = createWatchHandler(station);
const VIDEO_DIR = process.env.LAB_VIDEO_DIR ? path.resolve(ROOT, process.env.LAB_VIDEO_DIR) : null;
const serveVideo = createVideoHandler({
  recordings: findings?.recordings ?? null, videoDir: VIDEO_DIR ?? station?.videoDir ?? path.join(findings?.dir ?? HERE, 'video'),
});

const AI_SESSION_FILE = process.env.LAB_AI === '0' ? null
  : path.resolve(ROOT, process.env.LAB_AI_SESSION || '../nvr-ai-service/run/session.json');
const serveAiSession = createAiSessionHandler({ file: AI_SESSION_FILE, port: PORT });

const TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json',
  '.wasm': 'application/wasm', '.tflite': 'application/octet-stream', '.onnx': 'application/octet-stream',
  '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
});

/** The findings database, purged now and hourly; null (and the reason on stderr) when it cannot open. */
function openFindings() {
  try {
    const db = createFindings();
    db.startRetention((err) => process.stderr.write(`lab-findings purge: ${err.message}\n`));
    return db;
  } catch (err) {
    process.stderr.write(`lab-findings: could not open the database: ${err.message}\n`);
    return null;
  }
}

/** The watch station (recording and the unattended lab); null (and the reason on stderr) without the database. */
function openStation() {
  if (!findings || process.env.LAB_WATCH === '0') return null;
  const log = (line) => process.stderr.write(`${new Date().toISOString()} ${line}\n`);
  try {
    const s = createWatchStation({ dir: findings.dir, recordings: findings.recordings, appBase: APP_BASE, port: PORT, log });
    s.resume().catch((err) => log(`watch: could not carry on: ${err.message}`));
    return s;
  } catch (err) {
    log(`watch: could not start: ${err.message}`);
    return null;
  }
}

/** Finishes the video files and closes the watcher browser before the process ends. */
function shutdown() {
  const done = () => process.exit(0);
  setTimeout(done, 5000).unref();
  (station ? station.shutdown() : Promise.resolve()).finally(done);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGBREAK', shutdown);

/** A file under `base` for a URL path, or null when it is outside it, unknown or missing. */
function localFile(base, rel) {
  const file = path.resolve(base, `.${decodeURIComponent(rel)}`);
  if (!file.startsWith(base + path.sep) || !TYPES[path.extname(file)] || !existsSync(file)) return null;
  return file;
}

function serveFile(res, file, rel) {
  let body = readFileSync(file);
  // The app's page carries its base path; served here it lives under /nvr/.
  if (rel === '/index.html') body = body.toString().replace('<base href="/">', '<base href="/nvr/">');
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)], 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BYTES) { reject(Object.assign(new Error('File too large'), { status: 413 })); req.destroy(); }
      else parts.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}

async function serveData(req, res, name) {
  try {
    if (!name && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(await store.list()));
    } else if (req.method === 'GET') {
      const body = await store.read(name);
      res.writeHead(200, { 'Content-Type': contentType(name), 'Cache-Control': 'no-store' });
      res.end(body);
    } else if (req.method === 'PUT') {
      await store.write(name, await readBody(req));
      res.writeHead(204).end();
    } else if (req.method === 'DELETE') {
      await store.remove(name);
      res.writeHead(204).end();
    } else {
      res.writeHead(405).end();
    }
  } catch (err) {
    const status = err.status || (err.code === 'ENOENT' ? 404 : 500);
    res.writeHead(status, { 'Content-Type': 'text/plain' }).end(status === 500 ? 'Could not do that' : err.message);
    if (status === 500) process.stderr.write(`lab-data: ${err.message}\n`);
  }
}

function upstreamHeaders(headers) {
  const host = UPSTREAM.host;
  return { ...headers, host, ...(headers.origin ? { origin: UPSTREAM.origin } : {}) };
}

function passOn(req, res) {
  const up = http.request({ host: UPSTREAM.hostname, port: UPSTREAM.port, path: req.url, method: req.method, headers: upstreamHeaders(req.headers) }, (r) => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  up.on('error', () => { res.writeHead(502).end(); });
  req.pipe(up);
}

/** The app's /api/status, read whole so the lab switch can be turned on in it. */
function passOnStatus(req, res) {
  const headers = { ...upstreamHeaders(req.headers), 'accept-encoding': 'identity' };
  const up = http.request({ host: UPSTREAM.hostname, port: UPSTREAM.port, path: req.url, method: 'GET', headers }, (r) => {
    const parts = [];
    r.on('data', (c) => parts.push(c));
    r.on('end', () => {
      const body = withLabOn(Buffer.concat(parts).toString('utf8'));
      const { 'content-length': _length, 'transfer-encoding': _chunked, ...rest } = r.headers;
      res.writeHead(r.statusCode, { ...rest, 'content-length': Buffer.byteLength(body) });
      res.end(body);
    });
    r.on('error', () => res.destroy());
  });
  up.on('error', () => { res.writeHead(502).end(); });
  up.end();
}

function passOnUpgrade(req, socket, head) {
  const up = net.connect(Number(UPSTREAM.port), UPSTREAM.hostname, () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`, ...Object.entries(upstreamHeaders(req.headers)).map(([k, v]) => `${k}: ${v}`), '', ''];
    up.write(lines.join('\r\n'));
    up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  });
  up.on('error', () => socket.destroy());
  socket.on('error', () => up.destroy());
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://local');
  const { pathname } = url;
  if (pathname.startsWith(FINDINGS_PREFIX)) {
    const rest = pathname.slice(FINDINGS_PREFIX.length);
    if (isFrameRoute(rest)) return serveFrames(req, res, rest);
    return isVideoRoute(rest) ? serveVideo(req, res, rest, url) : serveFindings(req, res, rest, url);
  }
  if (pathname === AI_SESSION_PATH) return serveAiSession(req, res);
  if (pathname.startsWith(WATCH_PREFIX)) return serveWatch(req, res, pathname.slice(WATCH_PREFIX.length), url);
  if (pathname.startsWith('/lab-data/')) return serveData(req, res, decodeURIComponent(pathname.slice('/lab-data/'.length)));
  if (req.method === 'GET' && pathname.startsWith('/nvr/lab-tools/')) {
    const file = localFile(HERE, pathname.slice('/nvr/lab-tools'.length));
    if (file) return serveFile(res, file, '');
  }
  if (req.method === 'GET' && (pathname === '/nvr' || pathname.startsWith('/nvr/'))) {
    const rel = pathname.slice('/nvr'.length) || '/';
    const file = localFile(PUBLIC, rel === '/' ? '/index.html' : rel);
    if (file) return serveFile(res, file, rel === '/' ? '/index.html' : rel);
  }
  if (req.method === 'GET' && pathname === STATUS_PATH) return passOnStatus(req, res);
  return passOn(req, res);
}).on('upgrade', passOnUpgrade).listen(PORT, '127.0.0.1', () => {
  process.stdout.write(`Lab server on http://127.0.0.1:${PORT}/nvr/ (test set in ${store.dir}, findings in ${findings?.dir ?? 'nowhere'})\n`);
});
