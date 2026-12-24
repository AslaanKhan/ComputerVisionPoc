// One place requests can go: our server (https, with its cookies) or the engine on this PC (loopback,
// with its secret). Both speak the same API, so the gateway treats them alike.
import http from 'node:http';
import https from 'node:https';

/** Request headers that go on. Everything else (cookies, the page's origin, sec-*) stays here. */
const REQUEST_HEADERS = Object.freeze(['content-type', 'accept', 'accept-language', 'if-match', 'if-none-match', 'range', 'if-range', 'x-nvr-org']);
const SOCKET_HEADERS = Object.freeze(['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol']);
/** Answer headers that belong to one connection, or that the page must not get. */
const DROPPED_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'set-cookie', 'strict-transport-security', 'alt-svc']);
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_ANSWER_BYTES = 32 * 1024 * 1024;

const pick = (headers, names) => Object.fromEntries(names.filter((n) => headers[n] !== undefined).map((n) => [n, headers[n]]));

/** A failure to reach the place at all (no network, refused, a certificate that is not ours). */
export class UnreachableError extends Error {
  /** @param {string} message @param {string} [cause] */
  constructor(message, cause = '') { super(message); this.name = 'UnreachableError'; this.code = 'OFFLINE'; this.cause = cause; }
}

const PROBLEM = '"type":"error"';
const WATCHED_BYTES = 4096;
/** The video server says what is wrong in one of its first, plain messages; video soon exceeds what is looked at. */
function watchForProblem(far, head, onProblem) {
  let text = head?.toString('latin1') ?? '';
  const look = (chunk) => {
    text += chunk.toString('latin1', 0, WATCHED_BYTES);
    const isProblem = text.includes(PROBLEM);
    if (isProblem || text.length >= WATCHED_BYTES) far.off('data', look);
    if (isProblem) onProblem();
  };
  if (text.includes(PROBLEM)) onProblem(); else far.on('data', look);
}

/** Node's codes for a certificate that is not the pinned server's. */
const isCertificateProblem = (code) => /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|ERR_TLS/.test(String(code));

/**
 * @param {{ base: string, name: string, ca?: string|null, jar?: ReturnType<typeof import('./cookie-jar.js').createCookieJar>|null,
 *   headers?: Record<string, string>, timeoutMs?: number }} opts
 *   base: e.g. "https://203.0.113.5/nvr/"; ca: the only root this server's certificate may come from (PEM);
 *   name: what a person is told did not answer
 */
export function createBackend({ base, name, ca = null, jar = null, headers: extra = {}, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const root = new URL(base.endsWith('/') ? base : `${base}/`);
  const secure = root.protocol === 'https:';
  const lib = secure ? https : http;
  const agent = new lib.Agent({ keepAlive: true, ...(ca ? { ca } : {}) });
  const urlOf = (path) => new URL(path.replace(/^\/+/, ''), root);

  const headersFor = (given) => {
    const cookie = jar?.header() ?? '';
    return { ...given, ...extra, origin: root.origin, ...(cookie ? { cookie } : {}) };
  };
  const unreachable = (err) => (err instanceof UnreachableError ? err : new UnreachableError(isCertificateProblem(err?.code)
    ? `${name} answered with a certificate this app does not trust, so nothing was sent to it.`
    : `${name} isn't answering. Check this PC's connection, then try again.`, err?.code ?? err?.message));

  /** Starts a request; the promise gives the answer's head. */
  function open(method, path, headers, body, signal) {
    return new Promise((resolve, reject) => {
      const req = lib.request(urlOf(path), { method, agent, headers: headersFor(headers), signal }, (res) => {
        jar?.store(res.headers['set-cookie']);
        resolve(res);
      });
      req.setTimeout(timeoutMs, () => req.destroy(new UnreachableError(`${name} took too long to answer.`, 'TIMEOUT')));
      req.on('error', (err) => reject(unreachable(err)));
      if (body?.pipe) body.pipe(req); else req.end(body);
    });
  }

  async function readAll(res) {
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of res) {
        size += chunk.length;
        if (size > MAX_ANSWER_BYTES) throw new Error('answer too large');
        chunks.push(chunk);
      }
    } catch (err) {
      res.destroy();
      throw unreachable(err);
    }
    return Buffer.concat(chunks);
  }

  return Object.freeze({
    name,
    /**
     * Sends a request and reads its JSON envelope.
     * @returns {Promise<{ status: number, headers: Record<string, unknown>, json: any }>} json: null when there is none
     */
    async call(method, path, { body, headers = {}, signal } = {}) {
      const text = body === undefined ? undefined : JSON.stringify(body);
      const res = await open(method, path, {
        accept: 'application/json', ...headers, ...(text === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) }),
      }, text, signal);
      const raw = await readAll(res);
      let json = null;
      try { json = raw.length ? JSON.parse(raw.toString('utf8')) : null; } catch { json = null; }
      return { status: res.statusCode, headers: res.headers, json };
    },

    /** A file from there, as a stream; an answer other than the file itself is an error. */
    async download(path) {
      const res = await open('GET', path, { accept: 'application/octet-stream' });
      if (res.statusCode === 200) return res;
      res.resume();
      throw new Error(`${name} did not give the file (HTTP ${res.statusCode})`);
    },

    /** Sends the page's request on as it is, and the answer back as it comes (files, live events). */
    async forward(req, res, path, { body, headerChange = (h) => h } = {}) {
      const gone = new AbortController();
      res.on('close', () => { if (!res.writableFinished) gone.abort(); });
      const given = pick(req.headers, REQUEST_HEADERS);
      const length = body === undefined ? req.headers['content-length'] : Buffer.byteLength(body);
      const hasBody = !['GET', 'HEAD'].includes(req.method);
      const up = await open(req.method, path, { ...given, ...(hasBody && length !== undefined ? { 'content-length': length } : {}) },
        hasBody ? body ?? req : undefined, gone.signal);
      // Live events may be quiet for long, and a recording waits while its viewer pauses: only a broken connection ends them.
      if (/^(text\/event-stream|video\/mp4)/.test(up.headers['content-type'] ?? '')) up.socket.setTimeout(0);
      const kept = Object.fromEntries(Object.entries(up.headers).filter(([k]) => !DROPPED_HEADERS.has(k)));
      res.writeHead(up.statusCode, headerChange(kept));
      up.on('error', () => res.destroy());
      up.pipe(res);
    },

    /**
     * Joins the page's WebSocket to one there.
     * onProblem: told once when the other side opens the stream but then says it cannot play it.
     * @returns {Promise<boolean>} true once it opened; false when it was refused or did not answer (the
     *   page's socket is untouched then, so another place can be tried)
     */
    upgrade(req, socket, head, path, { onProblem = null } = {}) {
      return new Promise((resolve) => {
        const out = lib.request(urlOf(path), {
          agent: false, ...(ca ? { ca } : {}),
          headers: { ...headersFor(pick(req.headers, SOCKET_HEADERS)), connection: 'Upgrade', upgrade: 'websocket' },
        });
        out.setTimeout(timeoutMs, () => out.destroy(new Error('timeout')));
        out.on('error', () => resolve(false));
        out.on('response', (res) => { res.resume(); resolve(false); });
        out.on('upgrade', (res, far, farHead) => {
          far.setTimeout(0);
          if (socket.destroyed) { far.destroy(); resolve(true); return; }
          const lines = Object.entries(res.headers).filter(([k]) => k !== 'set-cookie').map(([k, v]) => `${k}: ${v}`);
          socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join('\r\n')}\r\n\r\n`);
          if (farHead?.length) socket.write(farHead);
          if (head?.length) far.write(head);
          if (onProblem) watchForProblem(far, farHead, onProblem);
          far.pipe(socket).pipe(far);
          far.on('error', () => socket.destroy());
          socket.on('error', () => far.destroy());
          far.on('close', () => socket.destroy());
          socket.on('close', () => far.destroy());
          resolve(true);
        });
        out.end();
      });
    },

    close: () => agent.destroy(),
  });
}
