import { api } from './api.js';
import { authFetch } from './auth/auth-fetch.js';
import { el } from './dom.js';
import { icon } from './icons.js';
import { onlineState, pad2, streamSummary } from './format.js';
import { watchLivePlayer } from './live-player.js';
import { refKey, tileMode, tileQuality } from './wall.js';
import { createLiveTiming } from './live-timing.js';
import { isLowDelayWanted, livePlayerUrl, markDelay, onLowDelayChange, watchDelay } from './live-webrtc.js';
import { isPaused } from './paused.js';
import { startDrag, currentDrag, endDrag } from './drag.js';
import { mainSlot, resolveShape } from './shapes.js';
import { abilityIcons, abilitySummary, canSteer } from './abilities.js';
import { applySound, attachPictureZoom, ptzPad, stopHeldMoveIfGone } from './tile-tools.js';
import { tileToolbar, visibleAnchor } from './tile-toolbar.js';
import { clipButton } from './clip-recording.js';
import { noticeDialog } from './ui-kit.js';
import { createTileReplays } from './replay/tile-replays.js';
import { poppedBlock } from './popout/popped-tile.js';

const SNAPSHOT_REFRESH_MS = 2000;
/** After this long without a first frame, the "Starting video…" cover says the camera is slow. */
const SLOW_START_MS = 20_000;
/** Widest last frame kept for a paused tile; enough for a sharp still, small in memory. */
const FROZEN_MAX_WIDTH = 960;
const FROZEN_QUALITY = 0.8;
/**
 * Which tile buttons stay when a tile is too narrow for all of them (lower stays longer); the rest
 * go into the tile's "More" menu (tile-toolbar.js).
 */
const TILE_PRIORITY = Object.freeze({
  enlarge: 1, snapshot: 2, replay: 3, pause: 4, record: 5, sound: 6, move: 7, popOut: 8, zoomIn: 9, zoomOut: 10, open: 11,
});

/**
 * @typedef {{ cameraNo: number, name: string, ipAddress: string, online: boolean|null,
 *   main: object, sub: object }} Camera
 * @typedef {{ status: 'ready'|'waiting'|'down'|'missing', camera: Camera|null, nvrName: string, token: number }} TileSource
 *   What a tile shows: a camera, a recorder still answering, a recorder that does not answer, or nothing.
 * @typedef {{ key: string, camera: Camera|null, stream: object|null, mode: 'live'|'snapshot', nvrId: string,
 *   media: { url: string }, isSingle: boolean, status: string, nvrName: string, showRecorder: boolean,
 *   showSpec: boolean, hint: boolean, paused: boolean, canPause: boolean, refKey: string }} TileView
 *   paused: the user paused this camera, so it sends nothing and shows its last frame.
 */

/** Shown on a tile while its recorder does not answer; no player runs meanwhile. */
const downBlock = (nvrName) => stateBlock('wifi-slash', 'Recorder not responding',
  `${nvrName || 'The recorder'} is not answering. The picture comes back by itself when it answers.`, 'down');

const stateBlock = (iconName, title, detail, extraClass = '') => el('div', { className: `tile-state ${extraClass}` }, [
  icon(iconName, { size: 22 }),
  el('strong', { text: title }),
  detail ? el('span', { text: detail }) : null,
]);

/** Saves the current full-resolution picture of a camera as a JPEG file. */
export async function downloadSnapshot(nvrId, camera) {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const picture = await fetchPicture(`${api.snapshotUrl(nvrId, camera.main.id)}?t=${Date.now()}`);
  if (picture.error) {
    await noticeDialog({ title: 'No picture', text: picture.error });
    return;
  }
  const href = URL.createObjectURL(picture.blob);
  const link = el('a', { attrs: { href, download: `camera-${pad2(camera.cameraNo)}-${stamp}.jpg` } });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
}

/**
 * The data-perm / data-cap marks of a control (caps.js hides what the person may not use).
 * @param {{ perm?: string, cap?: string, nvrId?: string, cameraNo?: number }} [need]
 * @returns {Record<string, string>}
 */
export function needAttrs(need) {
  if (!need) return {};
  return {
    ...(need.perm ? { 'data-perm': need.perm } : {}),
    ...(need.cap ? { 'data-cap': need.cap } : {}),
    ...(need.perm && need.nvrId ? { 'data-nvr': need.nvrId } : {}),
    ...(need.perm && need.nvrId && need.cameraNo != null ? { 'data-camera': String(need.cameraNo) } : {}),
  };
}

/**
 * Fetches a picture; on failure, the server's plain-words reason (e.g. the recorder is busy).
 * @param {string} url @returns {Promise<{ blob?: Blob, error?: string }>}
 */
async function fetchPicture(url) {
  try {
    const res = await authFetch(url);
    if (res.ok) return { blob: await res.blob() };
    const json = await res.json().catch(() => null);
    return { error: json?.error || `The picture could not be taken (code ${res.status}).` };
  } catch {
    return { error: "This app's server isn't responding. Make sure it is running, then try again." };
  }
}

/** Opens the current full-resolution picture of a camera in a new tab. */
export function openSnapshot(nvrId, camera) {
  window.open(`${api.snapshotUrl(nvrId, camera.main.id)}?t=${Date.now()}`, '_blank', 'noopener');
}

/**
 * The picture a tile shows right now, as a small JPEG data URL, or null when it has none yet.
 * Used to keep the last frame on screen when a camera is paused.
 * @param {HTMLElement} tile @returns {string|null}
 */
function currentFrame(tile) {
  const media = tile.querySelector('.tile-video');
  let source = null;
  try {
    if (media?.tagName === 'IFRAME') {
      const video = media.contentDocument?.querySelector('video');
      if (video && video.readyState >= 2 && video.videoWidth) source = { el: video, w: video.videoWidth, h: video.videoHeight };
    } else if (media?.tagName === 'IMG' && media.complete && media.naturalWidth && !media.classList.contains('broken')) {
      source = { el: media, w: media.naturalWidth, h: media.naturalHeight };
    }
    if (!source) return null;
    const scale = Math.min(1, FROZEN_MAX_WIDTH / source.w);
    const canvas = el('canvas', { attrs: { width: String(Math.round(source.w * scale)), height: String(Math.round(source.h * scale)) } });
    canvas.getContext('2d').drawImage(source.el, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', FROZEN_QUALITY);
  } catch {
    return null; // a picture from another origin or a player not ready: the tile shows "Paused" without it
  }
}

/**
 * Renders the video wall. Tiles are only rebuilt when what they show changes,
 * so live players keep playing while the rest of the UI updates.
 * @param {HTMLElement} container
 * @param {{ onSelect: (slot: number) => void, onExpand: (slot: number) => void,
 *   onDropCamera: (ref: { nvrId: string, cameraNo: number }, slot: number) => void,
 *   onMoveSlot: (from: number, to: number) => void, onInfo: (slot: number) => void,
 *   onTogglePause: (slot: number) => void, onToggleSound: (refKey: string) => void,
 *   onPtz: (ref: { nvrId: string, cameraNo: number }, vector: object|null) => void,
 *   onPopOut?: ((slot: number) => void)|null, onBringBack?: (ref: { nvrId: string, cameraNo: number }) => void }} handlers
 *   onPopOut: "Pop out" on a tile (left out: no such button); onBringBack: a camera shown in its own window comes back
 */
export function createGrid(container, {
  onSelect, onExpand, onDropCamera, onMoveSlot, onInfo, onTogglePause, onToggleSound = () => {}, onPtz = () => {},
  onPopOut = null, onBringBack = () => {},
}) {
  let timer = null;
  /** The camera whose sound is on ('' = all quiet), and the picture-zoom tools of each tile. */
  let soundKey = '';
  const zooms = new WeakMap();
  /** Last frame of each paused camera, by camera key, kept while it stays paused. */
  const frozenFrames = new Map();
  /** Time to the first picture of each live start, reported for the technical tools. */
  const timing = createLiveTiming();
  /** Each live tile keeps its last minute of video for "Replay" (replay/tile-replays.js). */
  const replays = createTileReplays();

  /** Wires a tile as a drop target, and (when it holds a camera) as a drag source for reordering. */
  function wireDragAndDrop(tile, slot, hasCamera) {
    if (hasCamera) {
      tile.setAttribute('draggable', 'true');
      tile.addEventListener('dragstart', (e) => {
        startDrag({ type: 'slot', slot });
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', `slot ${slot + 1}`);
      });
      tile.addEventListener('dragend', () => endDrag());
    }
    tile.addEventListener('dragover', (e) => {
      if (!currentDrag()) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      tile.classList.add('drag-over');
    });
    tile.addEventListener('dragleave', () => tile.classList.remove('drag-over'));
    tile.addEventListener('drop', (e) => {
      const drag = currentDrag();
      tile.classList.remove('drag-over');
      if (!drag) return;
      e.preventDefault();
      if (drag.type === 'camera') onDropCamera({ nvrId: drag.nvrId, cameraNo: drag.cameraNo }, slot);
      else if (drag.type === 'slot' && drag.slot !== slot) onMoveSlot(drag.slot, slot);
      endDrag();
    });
  }

  // media.url is "/media"; make it relative so it resolves under the page's <base href>.
  /** How long a hidden tab keeps its live video before disconnecting it. */
  const HIDDEN_PAUSE_MS = 30_000;
  /** How long the wall keeps its live video while another section of the app is on screen. */
  const SECTION_PAUSE_MS = 5_000;
  /** Live video is stopped because nobody sees the wall: new tiles start stopped too. */
  let away = false;
  // Low delay (WebRTC) only when the server offers it and this browser asked for it (Settings).
  const liveUrl = (media, stream) => livePlayerUrl(media, stream, isLowDelayWanted());
  /** The last wall drawn: drawn again when the low-delay choice changes (only live tiles change). */
  let lastWall = null;
  onLowDelayChange(() => { if (lastWall) render(lastWall); });

  /** Shows why a picture failed. Asks the server once for the reason; broken tiles are not retried. */
  async function markFailed(tile, img) {
    img.classList.add('broken');
    if (tile.querySelector('.tile-state.failed')) return;
    const block = stateBlock('warning', 'No picture', 'The recorder did not send a picture. Press Reload to try again.', 'failed');
    tile.append(block);
    try {
      const res = await authFetch(img.dataset.base, { cache: 'no-store' });
      const reason = (await res.json().catch(() => null))?.error;
      if (reason) block.querySelector('span').textContent = reason;
    } catch { /* keep the generic text */ }
  }

  /**
   * Puts the player's state on the tile: a "No video" block on error, nothing while playing.
   * On error the player is removed, because go2rtc would keep retrying, and repeated failed
   * logins can lock the recorder account. Reload starts it again.
   */
  function liveHandlers(tile, frame, loaded, source) {
    return {
      onFirstFrame: () => {
        loaded();
        applySound(container, soundKey);
        timing.firstFrame(frame, source.name, () => frame.contentDocument?.querySelector('video') ?? null);
      },
      onError: (message) => {
        // Removed rather than blanked: a blank frame paints a white page over the dark tile.
        loaded();
        frame.remove();
        const badge = tile.querySelector('.tile-badge');
        if (badge) { badge.classList.remove('live'); badge.textContent = 'No video'; }
        tile.querySelector('.tile-state.failed')?.remove();
        const block = stateBlock('warning', 'No video', `${message} Press Reload to try again.`, 'failed');
        tile.append(block);
        explainFromServer(block, source);
      },
      onPlaying: () => tile.querySelector('.tile-state.failed')?.remove(),
    };
  }

  /** Replaces a tile's generic "No video" text with the server's reason, when it has one. */
  async function explainFromServer(block, source) {
    if (!source?.nvrId || !source.streamId) return;
    try {
      const problem = (await api.liveProblem(source.nvrId, source.streamId))?.problem;
      const text = block.querySelector('span');
      if (problem && text) text.textContent = `${problem} Then press Reload.`;
    } catch { /* keep the player's explanation */ }
  }

  /** Still no picture: say so (the player keeps trying), instead of a cover that never changes. */
  function markSlow(tile) {
    const cover = tile.querySelector('.tile-state.tile-starting');
    if (!tile.isConnected || !tile.classList.contains('loading') || !cover) return;
    cover.querySelector('strong').textContent = 'Still waiting for video';
    if (!cover.querySelector('span')) cover.append(el('span', { text: 'The recorder is slow to send this camera. Press Reload to try again.' }));
  }

  function buildMedia(tile, { camera, stream, mode, nvrId, media }) {
    const loaded = () => tile.classList.remove('loading');
    if (mode === 'live') {
      const frame = el('iframe', {
        className: 'tile-video',
        // draggable=false so dragging the tile (to rearrange) is not hijacked by the media.
        // While nobody sees the wall the player waits, stopped, until the wall is shown again.
        attrs: {
          src: away ? 'about:blank' : liveUrl(media, stream), 'data-paused-src': away ? liveUrl(media, stream) : null,
          title: `${camera.name} live`, allow: 'autoplay; fullscreen', draggable: 'false',
        },
        // The tile keeps "Starting video…" until the first frame: a black tile saying "Live" looked broken.
        on: {
          load: (e) => {
            replays.tap(tile, e.target); // the player after a pause, or one not seen yet (replays.watch)
            const handlers = liveHandlers(tile, e.target, loaded, { nvrId, streamId: stream.id, name: stream.stream });
            if (!watchLivePlayer(e.target, handlers)) { loaded(); return; }
            watchDelay(e.target, (state) => markDelay(tile, state));
            setTimeout(() => markSlow(tile), SLOW_START_MS);
          },
        },
      });
      if (!away) timing.started(frame);
      if (!away) replays.watch(tile, frame); // keeps the replay's first bytes, sent before "load"
      return frame;
    }
    const base = api.snapshotUrl(nvrId, stream.id);
    return el('img', {
      className: 'tile-video snapshot',
      attrs: { src: `${base}?t=${Date.now()}`, alt: '', 'data-base': base, draggable: 'false' },
      on: {
        load: (e) => {
          loaded();
          e.target.classList.remove('broken');
          tile.querySelector('.tile-state.failed')?.remove();
        },
        error: (e) => { loaded(); markFailed(tile, e.target); },
      },
    });
  }

  /**
   * A tile button. `name` is its short name in the "More" menu (the label when it has one); a lower
   * `priority` keeps it on a narrow tile longer (tile-toolbar.js).
   */
  const tileButton = (iconName, label, title, handler, { className = 'tile-action', name = label, priority = TILE_PRIORITY.open, need } = {}) => el('button', {
    className, attrs: { type: 'button', title, 'aria-label': title, 'data-icon': iconName, 'data-name': name, 'data-priority': String(priority), ...needAttrs(need) },
    on: { click: (e) => { e.stopPropagation(); handler(); }, dblclick: (e) => e.stopPropagation() },
  }, [icon(iconName, { size: 14 }), label ? el('span', { text: label }) : null]);

  function tileActions(slot, view) {
    const { camera, nvrId, isSingle, paused, canPause } = view;
    const P = TILE_PRIORITY;
    /** What a tool needs on this camera (caps.js hides it otherwise). */
    const need = (perm, cap) => ({ perm, cap, nvrId, cameraNo: camera.cameraNo });
    let pauseButton = null;
    if (paused) pauseButton = tileButton('play', 'Play', `Play ${camera.name} again`, () => onTogglePause(slot), { priority: P.pause });
    else if (canPause) pauseButton = tileButton('pause', 'Pause', 'Pause this camera: it stops sending video until you press Play', () => onTogglePause(slot), { priority: P.pause });
    const hasPicture = !paused;
    const isLive = hasPicture && view.mode === 'live';
    const zoom = (factor) => () => zooms.get(container.children[slot])?.zoomBy(factor);
    const replay = isLive
      ? tileButton('clock-counter-clockwise', 'Replay', 'Replay the last 30 or 60 seconds', () => replays.menu(visibleAnchor(replay), replay.closest('.tile'),
        { nvrId, cameraNo: camera.cameraNo, name: camera.name }, { showKept: view.showSpec }), { className: 'tile-action tile-replay-btn', priority: P.replay, need: need('playback.view', 'live.replay') })
      : null;
    const clip = isLive && view.stream ? clipButton(nvrId, view.stream.id) : null;
    if (clip) {
      clip.dataset.priority = String(P.record);
      Object.entries(needAttrs(need('clips.record', 'live.clips'))).forEach(([k, v]) => clip.setAttribute(k, v));
    }
    return tileToolbar([
      isLive && view.sound
        ? tileButton('speaker-slash', 'Sound', 'Turn the sound on', () => onToggleSound(view.refKey), { className: 'tile-action tile-sound', priority: P.sound, need: need('live.audio', 'live.audio') }) : null,
      hasPicture ? tileButton('arrows-out-cardinal', 'Move', 'Turn or zoom the camera itself', () => togglePad(container.children[slot]), { className: 'tile-action tile-move', priority: P.move, need: need('ptz.control', 'live.ptz') }) : null,
      hasPicture ? tileButton('magnifying-glass-plus', '', 'Zoom into the picture (or scroll on it)', zoom(1.5), { className: 'tile-action tile-zoom-in', name: 'Zoom in', priority: P.zoomIn }) : null,
      hasPicture ? tileButton('magnifying-glass-minus', '', 'Zoom out of the picture', zoom(1 / 1.5), { className: 'tile-action tile-zoom-out', name: 'Zoom out', priority: P.zoomOut }) : null,
      pauseButton,
      clip,
      replay,
      onPopOut ? tileButton('app-window', '', 'Pop out into its own window (for another screen)', () => onPopOut(slot), { className: 'tile-action tile-popout', name: 'Pop out', priority: P.popOut, need: need(undefined, 'live.popout') }) : null,
      tileButton('camera', 'Save picture', 'Save a full-size picture', () => downloadSnapshot(nvrId, camera), { priority: P.snapshot }),
      tileButton('arrow-square-out', 'Open', 'Open a full-size picture in a new tab', () => openSnapshot(nvrId, camera), { name: 'Open picture', priority: P.open }),
      tileButton(isSingle ? 'corners-in' : 'corners-out', isSingle ? 'Back to grid' : 'Enlarge',
        isSingle ? 'Return to the grid' : 'Show this camera alone, in high quality', () => onExpand(slot), { priority: P.enlarge }),
    ], { label: `${camera.name}: camera buttons` });
  }

  function tileHeader(slot, { camera, stream, mode, status, nvrName, showRecorder, showSpec, paused }, offline) {
    // A paused tile says "Paused" under its Play button, so it needs no badge.
    let badge;
    if (status === 'down') badge = el('span', { className: 'tile-badge', text: 'Not responding' });
    else if (offline) badge = el('span', { className: 'tile-badge', text: 'Offline' });
    else if (paused) badge = null;
    else if (mode === 'live') badge = el('span', { className: 'tile-badge live', text: 'Live' });
    else badge = null; // pictures: the top bar already says they refresh every 2 s
    return el('div', { className: 'tile-top' }, [
      el('div', { className: 'tile-title' }, [
        el('span', { className: 'tile-name', text: camera.name }),
        showRecorder ? el('span', { className: 'tile-recorder', text: nvrName }) : null,
      ]),
      showSpec && stream ? el('span', { className: 'tile-spec', text: streamSummary(stream) }) : null,
      el('span', { className: 'tile-abilities' }),
      badge,
      tileButton('info', '', `Details for ${camera.name}`, () => onInfo(slot), { className: 'tile-info', name: 'Details' }),
    ]);
  }

  function emptyTile(tile, slot, view) {
    if (view.status === 'down') {
      tile.setAttribute('aria-label', `Tile ${slot + 1}, recorder not responding`);
      tile.append(downBlock(view.nvrName));
      return tile;
    }
    if (view.status === 'waiting') {
      tile.setAttribute('aria-label', `Tile ${slot + 1}, loading`);
      tile.append(el('div', { className: 'skeleton' }), stateBlock('video-camera', 'Asking the recorder', `${view.nvrName || 'The recorder'} can take up to 15 seconds to answer.`, 'waiting'));
      return tile;
    }
    tile.classList.add('tile-empty');
    tile.setAttribute('aria-label', `Empty tile ${slot + 1}. Select it, then pick a camera from the list.`);
    tile.append(view.hint
      ? stateBlock('plus', 'Add a camera', 'Drag a camera here from the list, or select this tile and click a camera.', 'hint')
      : el('div', { className: 'tile-state plus' }, [icon('plus', { size: 20 })]));
    return tile;
  }

  function buildTile(slot, view) {
    const { camera } = view;
    const tile = el('div', {
      className: 'tile',
      attrs: { 'data-key': view.key, 'data-ref-key': view.refKey, 'data-slot': String(slot), tabindex: '0', role: 'button' },
      on: {
        click: () => onSelect(slot),
        dblclick: () => onExpand(slot),
        keydown: (e) => { if (e.key === 'Enter' && e.target === tile) onSelect(slot); },
      },
    });
    wireDragAndDrop(tile, slot, Boolean(camera) && !view.isSingle); // alone, there is no other place to drag it to
    if (!camera) return emptyTile(tile, slot, view);
    const where = view.showRecorder ? ` on ${view.nvrName}` : '';
    if (view.status === 'down') {
      tile.setAttribute('aria-label', `${camera.name}${where}, recorder not responding`);
      tile.append(downBlock(view.nvrName), tileHeader(slot, view, true));
      return tile;
    }
    tile.setAttribute('aria-label', `${camera.name}${where}`);
    const offline = onlineState(camera.online) === 'offline';
    if (offline) {
      tile.append(stateBlock('video-camera-slash', 'Camera offline',
        'The recorder gets no picture from this camera. Check its power and cable.', 'offline'));
      tile.append(tileHeader(slot, view, true));
      return tile;
    }
    if (view.status === 'popped') {
      tile.classList.add('tile-popped');
      tile.append(poppedBlock(camera.name, () => onBringBack(view.ref)), tileHeader(slot, { ...view, paused: true }, false)); // no "Live" badge
      return tile;
    }
    if (view.paused) return pausedTile(tile, slot, view);
    tile.classList.add('loading');
    const starting = view.mode === 'live' ? stateBlock('video-camera', 'Starting video…', '', 'tile-starting') : null;
    tile.append(...[el('div', { className: 'skeleton' }), buildMedia(tile, view), starting, tileHeader(slot, view, false), tileActions(slot, view)].filter(Boolean));
    zooms.set(tile, attachPictureZoom(tile));
    return tile;
  }

  /** A paused camera: its last frame, dimmed, and one big Play button. No video is fetched. */
  function pausedTile(tile, slot, view) {
    const { camera } = view;
    tile.classList.add('tile-paused');
    tile.setAttribute('aria-label', `${tile.getAttribute('aria-label')}, paused`);
    const frame = frozenFrames.get(view.refKey);
    const play = el('button', {
      className: 'tile-play', attrs: { type: 'button', title: `Play ${camera.name}`, 'aria-label': `Play ${camera.name}` },
      on: { click: (e) => { e.stopPropagation(); onTogglePause(slot); }, dblclick: (e) => e.stopPropagation() },
    }, [icon('play', { size: 22 })]);
    tile.append(...[
      frame ? el('img', { className: 'tile-video frozen', attrs: { src: frame, alt: '', draggable: 'false' } }) : null,
      el('div', { className: 'tile-state paused' }, [play, el('strong', { text: 'Paused' })]),
      tileHeader(slot, view, false),
      tileActions(slot, view),
    ].filter(Boolean));
    return tile;
  }

  function refreshSnapshots() {
    // A broken tile (wrong password, recorder down) is not retried every 2 s: repeated
    // failed logins would lock the recorder user. Reload to try again.
    if (away) return; // nobody sees the wall: no new pictures
    container.querySelectorAll('img.snapshot:not(.broken)').forEach((img) => {
      if (img.complete) img.src = `${img.dataset.base}?t=${Date.now()}`;
    });
  }

  function syncTimer() {
    const needsTimer = container.querySelector('img.snapshot') !== null;
    if (needsTimer && !timer) timer = setInterval(refreshSnapshots, SNAPSHOT_REFRESH_MS);
    if (!needsTimer && timer) { clearInterval(timer); timer = null; }
  }

  function tileView(slot, ref, source, wall) {
    const camera = source.status === 'missing' ? null : source.camera;
    const stream = camera ? camera[tileQuality(wall.quality, { layout: wall.layout, slot, mainSlot: wall.main })] : null;
    const mode = tileMode(wall.media, stream);
    const isSingle = wall.layout === 1;
    const showRecorder = wall.mixed && Boolean(camera);
    const hint = !camera && source.status === 'missing' && slot === wall.firstEmpty;
    const paused = Boolean(camera) && wall.canPause && isPaused(wall.paused, ref);
    const sound = stream?.audio || ''; // the stream this tile plays: the other one may have no sound
    const key = camera
      ? [ref.nvrId, stream.id, mode, camera.online, camera.name, isSingle, source.token, source.status, showRecorder && source.nvrName, wall.showSpec, paused, wall.canPause, sound,
        Boolean(wall.media?.lowLatency) && isLowDelayWanted()].join('|')
      : ['empty', ref?.nvrId ?? '', source.status, source.nvrName, source.token, hint].join('|');
    return {
      key, camera, stream, mode, nvrId: ref?.nvrId ?? '', media: wall.media, isSingle,
      status: source.status, nvrName: source.nvrName, showRecorder, showSpec: wall.showSpec, hint,
      paused, canPause: wall.canPause, refKey: refKey(ref), sound, ref,
    };
  }

  /**
   * @param {{ layout: number, shape: import('./shapes.js').LayoutChoice, tiles: ({ nvrId: string, cameraNo: number }|null)[], quality: 'main'|'sub',
   *   media: { running: boolean, url: string }, selectedSlot: number, mixed: boolean, showSpec: boolean,
   *   paused: readonly string[], canPause: boolean, soundKey?: string,
   *   abilitiesOf?: (ref: { nvrId: string, cameraNo: number }) => import('./abilities.js').Abilities,
   *   resolve: (ref: { nvrId: string, cameraNo: number }|null) => TileSource }} wall
   *   mixed: the wall shows cameras from more than one recorder, so tiles name their recorder.
   *   canPause: false while one camera is enlarged; it then plays even if it is paused on the grid.
   */
  function render(wall) {
    lastWall = wall;
    const sources = wall.tiles.map((ref) => wall.resolve(ref));
    const firstEmpty = sources.findIndex((s) => s.status === 'missing');
    const shape = resolveShape(wall.shape);
    const main = mainSlot(wall.shape);
    container.className = `grid${wall.layout === 1 ? ' grid-single' : ''}`;
    container.style.setProperty('--cols', String(shape?.cols ?? 1));
    container.style.setProperty('--rows', String(shape?.rows ?? 1));
    while (container.children.length > wall.layout) container.lastElementChild.remove();
    for (let slot = 0; slot < wall.layout; slot += 1) {
      const view = tileView(slot, wall.tiles[slot] ?? null, sources[slot], { ...wall, firstEmpty, main });
      const existing = container.children[slot];
      if (existing && existing.dataset.key !== view.key) keepFrame(existing, view);
      const tile = existing?.dataset.key === view.key ? existing : buildTile(slot, view);
      if (tile !== existing) {
        if (existing) existing.replaceWith(tile); else container.append(tile);
      }
      tile.classList.toggle('selected', slot === wall.selectedSlot);
      tile.classList.toggle('tile-main', slot === main);
      const c = shape?.cells[slot];
      if (c) tile.style.setProperty('--area', `${c.y + 1} / ${c.x + 1} / span ${c.h} / span ${c.w}`);
      if (view.camera && wall.abilitiesOf) decorate(tile, view, wall.abilitiesOf(view.ref));
    }
    soundKey = wall.soundKey ?? '';
    applySound(container, soundKey);
    stopHeldMoveIfGone(); // a held arrow on a tile that was just redrawn must not keep the camera turning
    syncTimer();
    // A frame is kept while its camera stays paused, so paging or enlarging another camera does not lose it.
    const pausedKeys = new Set(wall.paused);
    [...frozenFrames.keys()].forEach((k) => { if (!pausedKeys.has(k)) frozenFrames.delete(k); });
  }

  /**
   * Shows what the camera can do (sound, moves, zooms) and offers Move only for cameras with a motor.
   * Done in place: what the recorder says arrives after the tile is built, and the video keeps playing.
   */
  function decorate(tile, view, abilities) {
    const sig = JSON.stringify(abilities);
    if (tile.dataset.abilities === sig) return;
    tile.dataset.abilities = sig;
    tile.querySelector('.tile-abilities')?.replaceChildren(abilityIcons(abilities));
    const steer = canSteer(abilities);
    const move = tile.querySelector('.tile-move');
    if (move) move.hidden = !steer;
    tile.ptzCaps = steer ? { move: Boolean(abilities.move), zoom: Boolean(abilities.zoom) } : null;
    tile.ptzRef = view.ref;
    if (!steer && tile.querySelector('.tile-ptz')) { tile.querySelector('.tile-ptz').remove(); stopHeldMoveIfGone(); }
    tile.setAttribute('aria-description', abilitySummary(abilities));
  }

  /** Opens or closes the move pad on a tile whose camera has a motor. */
  function togglePad(tile) {
    if (!tile) return;
    const open = tile.querySelector('.tile-ptz');
    if (open) { open.remove(); stopHeldMoveIfGone(); onPtz(tile.ptzRef, null); return; }
    if (!tile.ptzCaps) return;
    const send = (vector) => onPtz(tile.ptzRef, vector);
    tile.append(ptzPad(tile.ptzCaps, send, () => { tile.querySelector('.tile-ptz')?.remove(); send(null); }));
  }

  /** Just before a playing tile becomes paused, keep what it shows so the paused tile is not blank. */
  function keepFrame(existing, view) {
    if (!view.paused || existing.classList.contains('tile-paused') || existing.dataset.refKey !== view.refKey) return;
    const frame = currentFrame(existing);
    if (frame) frozenFrames.set(view.refKey, frame);
  }

  // While the tab is hidden (minimised, another tab in front), or the wall is (another section of
  // the app on screen), live players are disconnected after a short grace period, so recorders and
  // the server only send video someone sees. They reconnect as soon as the wall is seen again.
  let hiddenTimer = null;
  let sectionShown = true;
  const isAway = () => document.hidden || !sectionShown;
  /**
   * Points a player at another page without a new history entry (setting src would add one, and the
   * browser's Back button would then step through the players instead of leaving the section).
   */
  function navigateFrame(frame, url) {
    try {
      frame.contentWindow.location.replace(new URL(url, document.baseURI).href);
    } catch {
      frame.src = url;
    }
  }
  function pauseLive() {
    away = true;
    container.querySelectorAll('iframe.tile-video:not([data-paused-src])').forEach((frame) => {
      frame.dataset.pausedSrc = frame.dataset.liveSrc ?? frame.src;
      navigateFrame(frame, 'about:blank');
    });
  }
  function resumeLive() {
    away = false;
    container.querySelectorAll('iframe.tile-video[data-paused-src]').forEach((frame) => {
      frame.closest('.tile')?.classList.add('loading');
      frame.dataset.liveSrc = frame.dataset.pausedSrc;
      timing.started(frame);
      navigateFrame(frame, frame.dataset.pausedSrc);
      delete frame.dataset.pausedSrc;
    });
  }
  /** Pauses after `delay` while away, or resumes at once when the wall is seen again. */
  function syncAway(delay) {
    clearTimeout(hiddenTimer);
    if (!isAway()) { if (away) resumeLive(); return; }
    if (delay) hiddenTimer = setTimeout(pauseLive, delay);
    else pauseLive();
  }
  document.addEventListener('visibilitychange', () => syncAway(HIDDEN_PAUSE_MS));

  return Object.freeze({
    render,
    /**
     * The wall is on screen (Live) or not (another section). Hidden, its live video stops after
     * a few seconds, so a quick look at another section does not restart every camera.
     * @param {boolean} shown @param {{ now?: boolean }} [opts]  now: stop at once (the app opened elsewhere)
     */
    setShown(shown, { now = false } = {}) {
      if (shown === sectionShown) return;
      sectionShown = shown;
      syncAway(now ? 0 : SECTION_PAUSE_MS);
    },
  });
}
