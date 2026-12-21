// One server-side reader of the ISUP gateway's live events (GET /events/stream, Server-Sent
// Events, Bearer token). It keeps the last event number and reconnects with `?since=` after a
// break, waiting a little longer each time (1 s up to 30 s). The token stays on this server.
import http from 'node:http';
import https from 'node:https';

const MIN_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
/** The gateway sends a keep-alive every 15 s; silence for this long means the link is gone. */
const SILENCE_MS = 45_000;
const MAX_LINE = 64 * 1024;

/**
 * Splits a Server-Sent Events stream into messages.
 * @param {(msg: { event: string, id: string, data: string }) => void} onMessage
 * @returns {(chunk: Buffer|string) => void}
 */
export function createSseParser(onMessage) {
  let buffer = '';
  let msg = { event: '', id: '', data: [] };
  const dispatch = () => {
    if (msg.data.length) onMessage({ event: msg.event || 'message', id: msg.id, data: msg.data.join('\n') });
    msg = { event: '', id: '', data: [] };
  };
  return (chunk) => {
    buffer += String(chunk);
    let at;
    while ((at = buffer.search(/\r\n|\n|\r/)) >= 0) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + (buffer.startsWith('\r\n', at) ? 2 : 1));
      if (line === '') { dispatch(); continue; }
      if (line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (field === 'data') msg.data.push(value);
      else if (field === 'event') msg.event = value;
      else if (field === 'id') msg.id = value;
    }
    if (buffer.length > MAX_LINE) buffer = '';
  };
}

/**
 * @param {{ url: string, token: string, onEvent: (event: object) => void, logger?: object,
 *   setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout }} options
 */
export function createEventFeed({ url, token, onEvent, logger = null, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let since = 0;
  let retryMs = MIN_RETRY_MS;
  let req = null;
  let timer = null;
  let silence = null;
  let stopped = true;
  let connected = false;

  const schedule = () => {
    if (stopped || timer) return; // one reconnect at a time, whichever side noticed the break
    timer = setTimer(() => { timer = null; connect(); }, retryMs);
    retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
  };
  const quiet = () => {
    clearTimer(silence);
    silence = setTimer(() => req?.destroy(new Error('no keep-alive')), SILENCE_MS);
  };

  function handle({ event, id, data }) {
    if (event !== 'alarm') return;
    let parsed;
    try { parsed = JSON.parse(data); } catch { return; }
    const seq = Number(parsed?.seq ?? id);
    if (Number.isFinite(seq) && seq > since) since = seq;
    onEvent(parsed);
  }

  function connect() {
    if (stopped) return;
    const target = new URL(url);
    target.searchParams.set('since', String(since));
    const lib = target.protocol === 'https:' ? https : http;
    req = lib.get(target, { headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream', ...(since ? { 'Last-Event-ID': String(since) } : {}) } }, (res) => {
      if (res.statusCode !== 200) {
        logger?.warn?.(`Live events: the gateway answered ${res.statusCode}; trying again.`);
        res.resume();
        res.on('end', schedule);
        return;
      }
      connected = true;
      retryMs = MIN_RETRY_MS;
      logger?.info?.('Live events: connected to the gateway.');
      const parse = createSseParser(handle);
      quiet();
      res.on('data', (chunk) => { quiet(); parse(chunk); });
      res.on('end', () => { connected = false; clearTimer(silence); schedule(); });
      res.on('error', () => undefined);
    });
    req.on('error', (err) => {
      if (connected) logger?.warn?.(`Live events: the link to the gateway broke (${err.message}).`);
      connected = false;
      clearTimer(silence);
      schedule();
    });
  }

  return Object.freeze({
    start() { if (!stopped) return; stopped = false; connect(); },
    stop() { stopped = true; clearTimer(timer); timer = null; clearTimer(silence); req?.destroy(); },
    isConnected: () => connected,
    lastSeq: () => since,
  });
}
