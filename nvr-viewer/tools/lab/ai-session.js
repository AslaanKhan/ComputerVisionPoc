// GET /lab-ai/session: where the TensorRT service (nvr-ai-service) listens and its token for this run,
// for the lab page's detection worker (tools/lab/ai-native.js). The service writes them to its
// run/session.json on every start (a fresh random token each time) and deletes the file when it stops.
// Only this lab server hands the token out, only to its own pages: the Host must be this server's
// (a DNS-rebinding page has another name), and a browser's Sec-Fetch-Site, when sent, must be
// same-origin. Other sites cannot read the answer anyway (no CORS headers), and the service checks the
// page's Origin as well. Answers 404 when the service is not running, so the lab uses WebGPU.
import { readFileSync } from 'node:fs';

export const AI_SESSION_PATH = '/lab-ai/session';
const SERVICE_URL = /^ws:\/\/127\.0\.0\.1:\d{2,5}\/v1$/;

/** Whether a process with this id is running (EPERM: it is, but belongs to someone else). */
export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** The running service's { url, token }, or null when there is none (no file, unreadable, stale). */
export function readSession(file, { read = readFileSync, alive = isAlive } = {}) {
  let body;
  try {
    body = JSON.parse(read(file, 'utf8'));
  } catch {
    return null;
  }
  if (typeof body?.url !== 'string' || !SERVICE_URL.test(body.url)) return null;
  if (typeof body.token !== 'string' || body.token.length < 16 || body.token.length > 200) return null;
  if (!alive(body.pid)) return null; // left behind by a service that was ended by force
  return { url: body.url, token: body.token };
}

function reply(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}

/**
 * @param {{ file: string | null, port: number, read?: Function, alive?: Function }} options
 *   file: the service's run/session.json (null: the service is not used)
 */
export function createAiSessionHandler({ file, port, read, alive }) {
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  return (req, res) => {
    if (req.method !== 'GET') return reply(res, 405, { error: 'GET only' });
    if (!hosts.has(req.headers.host)) return reply(res, 403, { error: 'not this server' });
    const site = req.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin') return reply(res, 403, { error: 'same-origin only' });
    const session = file ? readSession(file, { read, alive }) : null;
    if (!session) return reply(res, 404, { error: 'the AI service is not running' });
    return reply(res, 200, session);
  };
}
