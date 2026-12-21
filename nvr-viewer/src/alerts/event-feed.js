// One server-side reader of the ISUP gateway's live events (GET /events/stream, Server-Sent
// Events, Bearer token). The first connection asks for new events only (no `since`), so an app
// start never replays the gateway's old events as alerts. It keeps the last event number and
// reconnects with `?since=` after a break, waiting a little longer each time (1 s up to 30 s);
// before that it asks GET /events for the gateway's latest number, and when that is lower than
// ours the gateway has restarted, so it reads the new ring from its start. Events already seen
// are skipped; "event: missed" (events dropped before they were read) is logged and counted.
// The token stays on this server.
import http from 'node:http';
import https from 'node:https';

const MIN_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
/** The gateway sends a keep-alive every 15 s; silence for this long means the link is gone. */
const SILENCE_MS = 45_000;
const MAX_LINE = 64 * 1024;
const PROBE_TIMEOUT_MS = 10_000;
const MAX_PROBE_BYTES = 256 * 1024;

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
 * @param {{ url: string, token: string, onEvent: (event: object) => void, onMissed?: () => void, logger?: object,
 *   setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout }} options
 */
export function createEventFeed({ url, token, onEvent, onMissed = null, logger = null, setTimer = setTimeout, clearTimer = clearTimeout }) {
  /** The last event number seen; null until the first event (new events only). */
  let since = null;
  let missed = 0;
  let probe = null;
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
    if (event === 'missed') {
      missed += 1;
      logger?.warn?.('Live events: the gateway dropped some events before they were read.');
      onMissed?.();
      return;
    }
    if (event !== 'alarm') return;
    let parsed;
    try { parsed = JSON.parse(data); } catch { return; }
    const seq = Number(parsed?.seq ?? id);
    if (Number.isFinite(seq)) {
      if (since !== null && seq <= since) return; // seen already
      since = seq;
    }
    onEvent(parsed);
  }

  /** The gateway's latest event number (GET /events), or null when it cannot be told. */
  function latestSeq() {
    const target = new URL(url);
    if (!/\/events\/stream$/.test(target.pathname)) return Promise.resolve(null);
    target.pathname = target.pathname.replace(/\/stream$/, '');
    target.search = new URLSearchParams({ since: String(since), limit: '1' }).toString();
    const lib = target.protocol === 'https:' ? https : http;
    return new Promise((resolve) => {
      let body = '';
      probe = lib.get(target, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, timeout: PROBE_TIMEOUT_MS }, (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; if (body.length > MAX_PROBE_BYTES) res.destroy(); });
        res.on('end', () => {
          try {
            const latest = Number(JSON.parse(body)?.latest);
            resolve(res.statusCode === 200 && Number.isFinite(latest) ? latest : null);
          } catch {
            resolve(null);
          }
        });
        res.on('error', () => resolve(null));
      });
      probe.on('timeout', () => probe.destroy());
      probe.on('error', () => resolve(null));
      probe.on('close', () => { probe = null; resolve(null); });
    });
  }

  async function connect() {
    if (stopped) return;
    if (since !== null && since > 0) {
      const latest = await latestSeq();
      if (stopped) return;
      if (latest !== null && latest < since) {
        logger?.info?.('Live events: the gateway has restarted; reading its new events from the start.');
        since = 0;
      }
    }
    open();
  }

  function open() {
    const target = new URL(url);
    if (since !== null) target.searchParams.set('since', String(since));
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
    stop() { stopped = true; clearTimer(timer); timer = null; clearTimer(silence); probe?.destroy(); req?.destroy(); },
    isConnected: () => connected,
    lastSeq: () => since,
    missedCount: () => missed,
  });
}
