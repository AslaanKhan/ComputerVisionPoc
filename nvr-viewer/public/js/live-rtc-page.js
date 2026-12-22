/**
 * The low-delay live player (live-rtc.html?src=<stream>&codec=h264|h265): go2rtc's own
 * <video-stream> player, loaded from this app's /media proxy, with the WebRTC rules of
 * live-webrtc.js. Signalling goes over the proxied WebSocket (behind the app's login); no outside
 * STUN server is asked. The state for the tile is kept on <body> as data-delay / data-delay-note.
 */
import { attachLowDelay, receiverCodecs } from './live-webrtc.js';
import { createHeartbeat } from './rtc-heartbeat.js';

const LIVE_STREAM_RE = /^nvr_[a-f0-9]{8}_\d{3,5}$/;
const SOURCE_CODECS = new Set(['h264', 'h265']);

/** Posts a presence beat; `last` uses keepalive so it still goes out while the page closes. */
function sendPresence(body, { last }) {
  fetch(new URL('api/live-presence', document.baseURI), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    keepalive: last,
    credentials: 'same-origin',
  }).catch(() => { /* the next beat retries */ });
}

async function start() {
  const params = new URLSearchParams(location.search);
  const src = params.get('src') ?? '';
  if (!LIVE_STREAM_RE.test(src)) return;
  const codec = params.get('codec') ?? '';
  await import('../media/video-stream.js'); // defines <video-stream>
  const player = document.createElement('video-stream');
  player.mode = 'mse';
  player.background = true;
  player.pcConfig = { bundlePolicy: 'max-bundle', iceServers: [] };
  const heartbeat = createHeartbeat({ stream: src, send: sendPresence });
  addEventListener('pagehide', () => heartbeat.stop());
  attachLowDelay(player, {
    rtcCodecs: receiverCodecs(() => globalThis.RTCRtpReceiver?.getCapabilities?.('video') ?? null),
    source: SOURCE_CODECS.has(codec) ? codec : '',
    onState: ({ delay, note }) => {
      document.body.dataset.delayNote = note;
      document.body.dataset.delay = delay;
      heartbeat.update(delay);
    },
  });
  document.body.append(player);
  player.src = new URL(`media/api/ws?src=${encodeURIComponent(src)}`, location.href);
}

start();
