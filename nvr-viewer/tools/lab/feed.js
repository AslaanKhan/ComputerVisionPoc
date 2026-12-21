// One live connection to a camera through the app's go2rtc WebSocket, speaking the same "mse"
// protocol as the browser player: ask for fragmented MP4 in the camera's own codec (no
// re-encoding on the server), then receive the init segment and one fragment per message.
// go2rtc shares one connection to the recorder between all viewers of a stream, so recording a
// stream someone is watching costs no extra bandwidth from the recorder.

// Video only, in the codecs the recorders send (H.264 and H.265): asking for audio would make the
// server start an audio converter, and the lab does not use sound.
export const VIDEO_CODECS = 'avc1.640029,avc1.64002A,avc1.640033,hvc1.1.6.L153.B0';
export const CONNECT_TIMEOUT_MS = 60_000; // the app may take ~20 s to set a stream up, then the recorder starts sending
export const STALL_MS = 30_000;

/** The WebSocket address of a stream: `base` is the app's address, e.g. http://127.0.0.1:8794/nvr. */
export function feedUrl(base, streamName) {
  const url = new URL(`${base.replace(/\/$/, '')}/media/api/ws`);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('src', streamName);
  return url.href;
}

/** "hvc1.1.6.L153.B0" from 'video/mp4; codecs="hvc1.1.6.L153.B0"'. */
export const codecOf = (mime) => /codecs="?([^";]+)"?/.exec(String(mime))?.[1] ?? null;

/**
 * Opens the connection and reports what arrives. `onClose(reason)` is called exactly once, also
 * after `close()`; nothing else is called after it.
 * @param {{ url: string, onCodec?: (codec: string|null) => void, onInit: (buf: Buffer) => void,
 *   onFragment: (buf: Buffer) => void, onClose: (reason: string) => void, WebSocketImpl?: typeof WebSocket,
 *   timers?: { setTimeout: typeof setTimeout, clearTimeout: typeof clearTimeout }, now?: () => number }} options
 */
export function openFeed({ url, onCodec = () => {}, onInit, onFragment, onClose, WebSocketImpl = WebSocket, timers = globalThis, now = Date.now }) {
  let ended = false;
  let gotInit = false;
  let lastData = now();
  const ws = new WebSocketImpl(url);
  ws.binaryType = 'arraybuffer';

  const end = (reason) => {
    if (ended) return;
    ended = true;
    timers.clearTimeout(watchdog);
    try { ws.close(); } catch { /* already closing */ }
    onClose(reason);
  };

  // Until data flows the limit is the connect time; after that, a gap of STALL_MS means a stall.
  let watchdog = timers.setTimeout(function check() {
    const limit = gotInit ? STALL_MS : CONNECT_TIMEOUT_MS;
    if (now() - lastData >= limit) return end(gotInit ? 'no video for a while' : 'no answer from the app');
    watchdog = timers.setTimeout(check, 1000);
  }, 1000);

  ws.onopen = () => ws.send(JSON.stringify({ type: 'mse', value: VIDEO_CODECS }));
  ws.onmessage = (event) => {
    if (ended) return;
    if (typeof event.data === 'string') {
      let msg = null;
      try { msg = JSON.parse(event.data); } catch { /* not JSON: ignore */ }
      if (msg?.type === 'mse') onCodec(codecOf(msg.value));
      if (msg?.type === 'error') end(`the app said: ${String(msg.value).slice(0, 200)}`);
      return;
    }
    lastData = now();
    const buf = Buffer.from(event.data);
    if (gotInit) return onFragment(buf);
    gotInit = true;
    return onInit(buf);
  };
  ws.onerror = () => end('connection failed');
  ws.onclose = () => end('connection closed');

  return { close: () => end('stopped') };
}
