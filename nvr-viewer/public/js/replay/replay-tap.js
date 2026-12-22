// Listens to the live video a tile already receives, without changing how it plays. go2rtc's
// player (<video-stream>, same origin) keeps its WebSocket in `ws`, and makes a new one when it
// reconnects; this listens to each one's messages: the "mse" text message names the codecs, the
// binary ones are the init segment and the fragments. Nothing is sent and no stream is opened.

/**
 * @typedef {{ onMime: (mime: string) => void, onData: (chunk: Uint8Array) => void, onReset: () => void }} TapHandlers
 *   onReset: a new connection starts (or the old one closed): what was kept no longer follows on.
 */

/**
 * The bytes of a message as a copy made in this page, so nothing keeps the player's page alive
 * after its tile is gone. @param {unknown} data @returns {Uint8Array|null}
 */
export function copyBytes(data) {
  if (!data || typeof data !== 'object' || typeof data.byteLength !== 'number' || ArrayBuffer.isView(data)) return null;
  return new Uint8Array(data).slice();
}

/** The MIME type from go2rtc's {"type":"mse","value":"video/mp4; codecs=…"} message, or ''. @param {string} text */
export function mimeFromMessage(text) {
  try {
    const msg = JSON.parse(text);
    return msg?.type === 'mse' && typeof msg.value === 'string' && msg.value.startsWith('video/') ? msg.value : '';
  } catch {
    return '';
  }
}

/**
 * Starts listening to a player element's WebSocket, and to the next ones it makes.
 * @param {HTMLElement & { ws?: WebSocket|null }} player  go2rtc's <video-stream>
 * @param {TapHandlers} on
 * @returns {() => void} stops listening
 */
export function tapPlayer(player, on) {
  let current = null;
  const onMessage = (ev) => {
    if (typeof ev.data === 'string') {
      const mime = mimeFromMessage(ev.data);
      if (mime) on.onMime(mime);
      return;
    }
    const chunk = copyBytes(ev.data);
    if (chunk) on.onData(chunk);
  };
  const onClose = () => on.onReset();
  const listen = (ws) => {
    if (ws === current) return;
    current?.removeEventListener('message', onMessage);
    current?.removeEventListener('close', onClose);
    current = ws ?? null;
    on.onReset();
    current?.addEventListener('message', onMessage);
    current?.addEventListener('close', onClose);
  };

  // `ws` becomes an accessor on this one element, so a reconnect's new socket is heard from its start.
  let socket = player.ws ?? null;
  Object.defineProperty(player, 'ws', {
    configurable: true, enumerable: true,
    get: () => socket,
    set: (value) => { socket = value; listen(value); },
  });
  listen(socket);

  return () => {
    listen(null);
    Object.defineProperty(player, 'ws', { configurable: true, enumerable: true, writable: true, value: socket });
  };
}

/**
 * The go2rtc player inside a live tile's frame, or null (not loaded, or not readable).
 * @param {HTMLIFrameElement} frame @returns {HTMLElement|null}
 */
export function playerIn(frame) {
  try {
    return frame.contentDocument?.querySelector('video-stream') ?? null;
  } catch {
    return null;
  }
}
