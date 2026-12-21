/**
 * Glue between a tile and the go2rtc player page it embeds. The page is served from our own
 * origin (/media), so we can hide go2rtc's raw overlay and report its state to the tile instead.
 */

const GENERIC = 'The recorder sent no video.';

/** Ordered rules that turn go2rtc's error text into something a person can act on. */
const RULES = [
  [/dial tcp|connection refused|no route|host is unreachable/i,
    'Could not reach the recorder\'s video port. Check "Video port" under Edit recorder… › Advanced, or ask your installer.'],
  [/401|unauthori[sz]ed|user\/pass/i,
    'The recorder refused the video login. Check the user name and password.'],
  [/codecs? not matched|h\.?265|hevc/i,
    'This browser can\'t play this camera\'s video format. Choose Quality: Standard.'],
  [/\b503\b|service unavailable/i,
    'This recorder is already sending as many videos as it can; close one to watch another.'],
  [/i\/o timeout|EOF|timed? ?out/i,
    'The recorder answered but sent no video. This camera is probably switched off or not connected to the recorder.'],
];

/**
 * @param {string|undefined} raw  error text shown by the go2rtc player
 * @returns {string}
 */
export function explainPlayerError(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return GENERIC;
  const rule = RULES.find(([pattern]) => pattern.test(text));
  if (rule) return rule[1];
  const plain = text.replace(/^streams:\s*/i, '');
  return /[.!?]$/.test(plain) ? plain : `${plain}.`;
}

// go2rtc 1.11's player gives <video-stream> a 320 px minimum width, wider than a tile in
// a 16-camera grid (it showed scrollbars); make the player fill the frame at any size.
const PLAYER_CSS = `
  html, body { margin: 0; height: 100%; overflow: hidden !important; background: #000; }
  video-stream { display: block; min-width: 0 !important; width: 100% !important; height: 100% !important; }
  video-stream video { width: 100% !important; height: 100% !important; }
  video-stream .info { display: none !important; }
  video::-webkit-media-controls { display: none !important; }
  video { object-fit: contain; }
`;

/** Calls `onFrame` once, when the player's video has a picture to show. */
function watchFirstFrame(doc, onFrame) {
  let done = false;
  const seen = new WeakSet();
  const fire = () => { if (!done) { done = true; onFrame(); } };
  return () => {
    if (done) return;
    const video = doc.querySelector('video');
    if (!video || seen.has(video)) return;
    seen.add(video);
    if (video.readyState >= 2) { fire(); return; }
    video.addEventListener('loadeddata', fire, { once: true });
    video.addEventListener('playing', fire, { once: true });
  };
}

/**
 * Hides go2rtc's own overlay in a loaded player iframe and reports errors, playback and the first frame.
 * @param {HTMLIFrameElement} frame
 * @param {{ onError: (message: string) => void, onPlaying: () => void, onFirstFrame?: () => void }} handlers
 * @returns {boolean} false when the frame is not readable (for example a different origin): nothing is reported
 */
export function watchLivePlayer(frame, { onError, onPlaying, onFirstFrame = () => {} }) {
  let doc;
  try { doc = frame.contentDocument; } catch { return false; }
  if (!doc?.head) return false;
  const style = doc.createElement('style');
  style.textContent = PLAYER_CSS;
  doc.head.append(style);

  let lastMode = '';
  const findVideo = watchFirstFrame(doc, onFirstFrame);
  const check = () => {
    findVideo();
    const mode = doc.querySelector('video-stream .mode')?.textContent?.trim() ?? '';
    if (mode === lastMode) return;
    lastMode = mode;
    if (mode === 'error') onError(explainPlayerError(doc.querySelector('video-stream .status')?.textContent));
    else if (mode && mode !== 'loading') onPlaying();
  };
  new MutationObserver(check).observe(doc.body, { subtree: true, childList: true, characterData: true });
  check();
  return true;
}
