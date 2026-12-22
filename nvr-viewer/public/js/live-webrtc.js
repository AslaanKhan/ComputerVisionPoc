/**
 * Low-delay live video: go2rtc's WebRTC instead of MSE, where the camera's video allows it.
 *
 * The low-delay player (live-rtc.html) starts like every tile, on MSE, so the first picture is
 * as quick as before. go2rtc's MSE answer names the video format it sends; WebRTC is only tried
 * when that is the camera's own format (not go2rtc's H.264 conversion, which it makes for browsers
 * that cannot play H.265) and this browser can receive it over WebRTC: H.264 always, H.265 where
 * supported. WebRTC asks for video only. Asking go2rtc for anything else could make it start its
 * ffmpeg conversion (a heavy transcode on the server), which this never does. Once WebRTC carries
 * video it takes over and MSE stops; when it cannot connect, MSE simply keeps playing and the tile
 * says why. Sound plays only in standard delay (cameras' AAC sound cannot go over WebRTC as is).
 *
 * Nothing here touches the wall's DOM except markDelay; the player glue is attachLowDelay.
 */

/** Where the low-delay player page is, next to index.html (it loads go2rtc's player from /media). */
const RTC_PAGE = 'live-rtc.html';
const PREF_KEY = 'nvr-low-delay';
const PC_OPEN = 1; // WebSocket.OPEN, as go2rtc's player stores its WebRTC state
const PC_CLOSED = 3;
/** WebRTC that has not connected after this long is given up (MSE keeps playing). */
export const RTC_CONNECT_MS = 20_000;
/** Connection drops after which WebRTC is not tried again on this tile. */
const MAX_RTC_FAILURES = 2;

export const NOTES = Object.freeze({
  h265Browser: 'Standard delay: this browser cannot receive this camera\'s H.265 video in low-delay mode. '
    + 'Chrome or Edge 136 or later, or Safari 18, can; or set the camera\'s stream to H.264.',
  converted: 'Standard delay: this browser plays this camera\'s H.265 video only after the server converts it.',
  format: 'Standard delay: this camera\'s video format cannot be sent in low-delay mode.',
  refused: 'Standard delay: the low-delay connection was refused for this camera.',
  blocked: 'Standard delay: the low-delay connection could not get through. The network may block it.',
  trying: 'Connecting with low delay…',
  low: 'Low-delay video (WebRTC). Sound plays only in standard delay.',
});

/** @typedef {{ delay: 'trying'|'low'|'standard', note: string }} DelayState */

/**
 * The video format in go2rtc's MSE answer, e.g. 'video/mp4; codecs="hvc1.1.6.L153.B0,mp4a.40.2"'.
 * @param {unknown} mime @returns {'h264'|'h265'|''}
 */
export function codecOfMse(mime) {
  const text = String(mime ?? '');
  if (/\b(?:hvc1|hev1)\./.test(text)) return 'h265';
  if (/\b(?:avc1|avc3)\./.test(text)) return 'h264';
  return '';
}

/**
 * The camera's own format as the recorder reports it ("H.265", "H.264+", "HEVC", "h264").
 * @param {unknown} name @returns {'h264'|'h265'|''}
 */
export function codecOfName(name) {
  const text = String(name ?? '');
  if (/265|hevc/i.test(text)) return 'h265';
  if (/264|avc/i.test(text)) return 'h264';
  return '';
}

/**
 * Which of H.264 / H.265 this browser can receive over WebRTC.
 * @param {() => ({ codecs?: { mimeType?: string }[] }|null)} getCapabilities
 * @returns {ReadonlySet<'h264'|'h265'>}
 */
export function receiverCodecs(getCapabilities) {
  let codecs = [];
  try { codecs = getCapabilities()?.codecs ?? []; } catch { codecs = []; }
  const names = new Set(codecs.map((c) => String(c?.mimeType ?? '').toLowerCase()));
  return new Set([names.has('video/h264') ? 'h264' : null, names.has('video/h265') ? 'h265' : null].filter(Boolean));
}

/**
 * Whether to try WebRTC once MSE has named the video format.
 * @param {string} mseMime  go2rtc's MSE answer @param {ReadonlySet<string>} rtcCodecs
 * @param {{ source?: string, failedNote?: string }} [opts]  source: the camera's format (codecOfName);
 *   failedNote: why WebRTC already failed on this tile (it is then not tried again)
 * @returns {{ tryRtc: boolean } & DelayState}
 */
export function rtcPlan(mseMime, rtcCodecs, { source = '', failedNote = '' } = {}) {
  const standard = (note) => ({ tryRtc: false, delay: 'standard', note });
  if (failedNote) return standard(failedNote);
  const sent = codecOfMse(mseMime);
  if (!sent || !source) return standard(NOTES.format);
  if (sent !== source) return standard(NOTES.converted); // MSE plays go2rtc's conversion
  if (!rtcCodecs.has(sent)) return standard(sent === 'h265' ? NOTES.h265Browser : NOTES.format);
  return { tryRtc: true, delay: 'trying', note: NOTES.trying };
}

/** go2rtc's player keeps its connections on itself; drop a WebRTC one that will not be used. */
function dropPc(player, pc) {
  if (player.pc !== pc) return;
  pc.close();
  player.pc = null;
  player.pcState = PC_CLOSED;
}

/**
 * Hooks go2rtc's <video-stream> player: MSE first, WebRTC (video only) when rtcPlan allows it,
 * WebRTC preferred once it has video (go2rtc's own rule would keep MSE when MSE carries sound).
 * The player must be in 'mse' mode; this only overrides methods on this one element.
 * @param {object} player  a <video-stream> element (or a stand-in with the same methods)
 * @param {{ rtcCodecs: ReadonlySet<string>, source: string, onState: (state: DelayState) => void,
 *   later?: (fn: () => void, ms: number) => unknown, cancel?: (t: unknown) => void }} deps
 *   source: the camera's own format (codecOfName of the recorder's answer)
 */
export function attachLowDelay(player, {
  rtcCodecs, source, onState, later = (fn, ms) => setTimeout(fn, ms), cancel = (t) => clearTimeout(t),
}) {
  const base = Object.getPrototypeOf(player);
  let failures = 0;
  let failedNote = '';
  const fail = (note, { final = false } = {}) => {
    failures += 1;
    if (final || failures >= MAX_RTC_FAILURES) failedNote = note;
    onState({ delay: 'standard', note });
  };
  player.media = 'video'; // never ask go2rtc for sound over WebRTC (see the top of this file)

  player.onopen = function onopen() {
    const modes = base.onopen.call(this);
    this.onmessage.lowDelay = (msg) => {
      if (msg?.type === 'error' && String(msg.value).includes('webrtc')) { fail(NOTES.refused, { final: true }); return; }
      if (msg?.type !== 'mse') return;
      const plan = rtcPlan(msg.value, rtcCodecs, { source, failedNote });
      onState({ delay: plan.delay, note: plan.note });
      if (plan.tryRtc && !this.pc) this.onwebrtc();
    };
    return modes;
  };

  player.onwebrtc = function onwebrtc() {
    base.onwebrtc.call(this);
    const pc = this.pc;
    if (!pc) return;
    const timer = later(() => {
      if (pc.connectionState === 'connected') return;
      dropPc(this, pc);
      fail(NOTES.blocked, { final: true });
    }, RTC_CONNECT_MS);
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'connected') cancel(timer);
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') { cancel(timer); fail(NOTES.blocked); }
    });
  };

  player.onpcvideo = function onpcvideo(video) {
    const hasVideo = (video?.srcObject?.getVideoTracks?.().length ?? 0) > 0;
    if (!hasVideo) {
      // go2rtc found nothing to send: keep MSE (go2rtc's own rule picks it) and say so.
      base.onpcvideo.call(this, video);
      fail(NOTES.format, { final: true });
      return;
    }
    this.mseCodecs = ''; // WebRTC was asked for: let it win go2rtc's MSE-or-WebRTC choice
    base.onpcvideo.call(this, video);
    if (this.pcState === PC_OPEN) onState({ delay: 'low', note: NOTES.low });
  };
}

/**
 * The tile's player address: the low-delay page when the server offers it and this browser
 * wants it, otherwise go2rtc's own player on MSE, as before.
 * @param {{ url: string, lowLatency?: boolean }} media  the server's media status
 * @param {{ stream: string, codec?: string }} stream  go2rtc stream name and the recorder's codec
 * @param {boolean} wanted
 * @returns {string} relative to the page's <base href>
 */
export function livePlayerUrl(media, stream, wanted) {
  const src = encodeURIComponent(stream.stream);
  if (media?.lowLatency && wanted) return `${RTC_PAGE}?src=${src}&codec=${codecOfName(stream.codec) || 'unknown'}`;
  return `${String(media?.url ?? '/media').replace(/^\//, '')}/stream.html?src=${src}&mode=mse`;
}

/**
 * Words for the tile's Live badge. @param {DelayState|null} state
 * @returns {{ text: string, title: string }|null} null: leave the badge as it is
 */
export function delayBadge(state) {
  if (state?.delay === 'low') return { text: 'Live · low delay', title: state.note || NOTES.low };
  if (state?.delay === 'standard') return { text: 'Live · standard delay', title: state.note };
  if (state?.delay === 'trying') return { text: 'Live', title: NOTES.trying };
  return null;
}

/**
 * Follows the low-delay player's state (data-delay on its <body>) and reports every change.
 * @param {HTMLIFrameElement} frame @param {(state: DelayState) => void} onChange
 * @returns {boolean} false when the player cannot be read (not the low-delay page)
 */
export function watchDelay(frame, onChange) {
  let body;
  try { body = frame.contentDocument?.body; } catch { return false; }
  if (!body) return false;
  const report = () => {
    const delay = body.dataset.delay;
    if (delay) onChange({ delay, note: body.dataset.delayNote ?? '' });
  };
  new MutationObserver(report).observe(body, { attributes: true, attributeFilter: ['data-delay', 'data-delay-note'] });
  report();
  return true;
}

/** Puts a delay state on a tile's Live badge. @param {HTMLElement} tile @param {DelayState} state */
export function markDelay(tile, state) {
  const words = delayBadge(state);
  const badge = tile.querySelector('.tile-badge.live');
  if (!words || !badge) return;
  badge.textContent = words.text;
  badge.title = words.title;
}

/** @param {Storage|null} [storage] @returns {boolean} whether this browser wants low-delay live video */
export function isLowDelayWanted(storage = globalThis.localStorage ?? null) {
  try { return storage?.getItem(PREF_KEY) === '1'; } catch { return false; }
}

const listeners = new Set();

/**
 * Calls `fn` whenever the choice changes (here or in another tab). @param {() => void} fn
 * @returns {() => void} stops listening
 */
export function onLowDelayChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

globalThis.addEventListener?.('storage', (e) => {
  if (e.key === PREF_KEY) listeners.forEach((fn) => fn());
});

/** @param {boolean} on @param {Storage|null} [storage] */
export function setLowDelayWanted(on, storage = globalThis.localStorage ?? null) {
  try {
    if (on) storage?.setItem(PREF_KEY, '1');
    else storage?.removeItem(PREF_KEY);
  } catch { /* private mode: the choice lasts until the page reloads */ }
  listeners.forEach((fn) => fn());
}
