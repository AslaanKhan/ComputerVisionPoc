// The Motion lab panel: runs the lab (lab-core.js) on the selected camera's live video, in this
// browser, and shows what each step sees. Started and stopped by lab-toggle.js. Frames are only saved
// when you press "Save frame for testing" (local lab server only); faces and people's sightings go to
// the findings database when the local lab server has one (lab-findings), and stay in memory otherwise.
// The same core runs without this panel in runner.js, for unattended watching.
import { drawArrows, drawOverlay, paintGray, paintMask } from './draw.js';
import { createLabPanel } from './panel.js';
import { saveFrame, testSetAvailable } from './testset.js';
import { createLabCore, DEFAULT_SETTINGS } from './lab-core.js';
import { followFrames } from './follow-frames.js';
import { joinShared } from './lab-shared.js';
import {
  everyFrameNote, facesNote, movingLines, roomText, savingNote, statsRows, statusLine, streamHint,
} from './panel-report.js';

const WATCH_MS = 500; // how often to check which camera is selected
const STATS_MS = 250; // the numbers in the panel are refreshed this often
const NOTICE_MS = 4000;

let running = null;

/** @param {{ onClose: () => void }} options */
export function startLab({ onClose }) {
  if (!running) running = createLab(onClose);
}

export function stopLab() {
  running?.stop();
  running = null;
}

/** The tile the lab watches: the selected one, or the only one. */
function pickTile() {
  const selected = document.querySelector('#grid .tile.selected');
  if (selected) return selected;
  const tiles = document.querySelectorAll('#grid .tile');
  return tiles.length === 1 ? tiles[0] : null;
}

function videoOf(tile) {
  try {
    return tile?.querySelector('iframe.tile-video')?.contentDocument?.querySelector('video') ?? null;
  } catch {
    return null;
  }
}

const isPlaying = (video) => Boolean(video && video.readyState >= 2 && video.videoWidth);

/** Where the picture really is inside its player (the player keeps the shape and adds bars). */
function contentRect(video) {
  const r = video.getBoundingClientRect();
  const fit = getComputedStyle(video).objectFit;
  if (!video.videoWidth || fit === 'fill') return { x: r.left, y: r.top, w: r.width, h: r.height };
  const scale = Math.min(r.width / video.videoWidth, r.height / video.videoHeight);
  const w = video.videoWidth * scale;
  const h = video.videoHeight * scale;
  return { x: r.left + (r.width - w) / 2, y: r.top + (r.height - h) / 2, w, h };
}

/** The camera a tile shows: its "<nvrId>:<cameraNo>" key and its name. */
const cameraOf = (tile) => ({ key: tile?.dataset.refKey || null, name: (tile?.getAttribute('aria-label') ?? '').slice(0, 80) });

function createLab(onClose) {
  let settings = { ...DEFAULT_SETTINGS, layers: { ...DEFAULT_SETTINGS.layers } };
  const shared = joinShared();
  const panel = createLabPanel({
    settings, onClose, onChange: changeSettings, onScan: () => core?.scanNow(), onSave: save,
    onNameFace: (id, name) => { shared.book.rename(id, name); shared.store.rename(shared.groupRef(id), name); },
    onDetector: (choice) => shared.chooseDetector(choice),
  });
  const overlay = document.createElement('canvas');
  overlay.className = 'lab-overlay';
  const overlayCtx = overlay.getContext('2d');

  let stopped = false;
  let tile = null;
  let video = null;
  let core = null; // one per watched video: a camera switch starts afresh (the face book is kept)
  let unfollow = null;
  let lastStatsAt = 0;
  let notice = { text: '', until: 0 };
  let saving = false;

  function changeSettings(next) {
    const relist = next.showScore !== settings.showScore || next.expectedOnly !== settings.expectedOnly;
    settings = next;
    if (relist) core?.relist();
  }

  /** Watches `nextTile`'s `nextVideo` (either may be null): the old core stops, a new one starts. */
  function watchVideo(nextTile, nextVideo) {
    unfollow?.();
    unfollow = null;
    core?.stop();
    core = null;
    if (nextTile !== tile) {
      tile = nextTile;
      panel.clearStage('still');
      if (tile) tile.append(overlay); else overlay.remove();
      panel.setCamera(tile?.getAttribute('aria-label') ?? '');
    }
    video = nextVideo;
    if (!video) return;
    // Each frame's result comes back a moment later (the pixels are read in a worker): drawn then.
    core = createLabCore({
      video, camera: cameraOf(tile), shared, settings: () => settings, source: 'panel',
      onFrame: (frame, now) => {
        if (stopped || !isPlaying(video)) return;
        paint(frame, now);
        if (now - lastStatsAt >= STATS_MS) { lastStatsAt = now; report(now); }
      },
    });
    unfollow = followFrames(video, (now) => {
      if (isPlaying(video)) core.frame(now);
    });
  }

  /** Every WATCH_MS: follow the selected camera, and say so when there is nothing to watch. */
  function watch() {
    const picked = pickTile();
    const nextTile = picked?.isConnected ? picked : null;
    const nextVideo = videoOf(nextTile);
    if (nextTile !== tile || nextVideo !== video) watchVideo(nextTile, nextVideo);
    if (isPlaying(video)) return;
    overlayCtx.clearRect(0, 0, overlay.width, overlay.height);
    panel.setStatus(tile ? 'Waiting for live video on this camera…' : 'Select a camera tile that is playing live video.');
  }

  async function save() {
    if (saving || !isPlaying(video)) return;
    saving = true;
    panel.setSaving(true);
    try {
      const name = await saveFrame(video, tile?.getAttribute('aria-label') ?? 'camera');
      notice = { text: `Saved ${name} to the test set on this computer.`, until: performance.now() + NOTICE_MS };
    } catch (err) {
      notice = { text: `Not saved: ${err.message}`, until: performance.now() + NOTICE_MS };
    } finally {
      saving = false;
      panel.setSaving(false);
    }
  }

  function paint(frame, now) {
    const { width, height } = core.info().lastFrame;
    paintStages(frame, width, height);
    paintOverlay(frame, width, now);
  }

  function paintStages(frame, width, height) {
    const diff = panel.stage('difference', width, height);
    paintMask(diff.image, frame.difference, frame.gray);
    diff.ctx.putImageData(diff.image, 0, 0);
    const fg = panel.stage('foreground', width, height);
    paintMask(fg.image, frame.foreground, frame.gray);
    fg.ctx.putImageData(fg.image, 0, 0);
    const flow = panel.stage('flow', width, height);
    paintGray(flow.image, frame.gray);
    flow.ctx.putImageData(flow.image, 0, 0);
    drawArrows(flow.ctx, frame.flow, 1);
    const bg = panel.stage('background', width, height);
    paintGray(bg.image, frame.background);
    bg.ctx.putImageData(bg.image, 0, 0);
    const picture = core.info().room.picture();
    if (picture) panel.stage('still', width, height).ctx.drawImage(picture, 0, 0, width, height);
  }

  function paintOverlay(frame, frameWidth, now) {
    const player = tile.querySelector('iframe.tile-video');
    if (!player) return;
    const w = player.offsetWidth;
    const h = player.offsetHeight;
    if (overlay.width !== w || overlay.height !== h) { overlay.width = w; overlay.height = h; }
    // Follow the picture zoom: the overlay takes the same place and transform as the player.
    overlay.style.left = `${player.offsetLeft}px`;
    overlay.style.top = `${player.offsetTop}px`;
    overlay.style.width = `${w}px`;
    overlay.style.height = `${h}px`;
    overlay.style.transform = player.style.transform;
    overlay.style.transformOrigin = player.style.transformOrigin;
    const r = contentRect(video);
    overlayCtx.setTransform(1, 0, 0, 1, 0, 0);
    overlayCtx.clearRect(0, 0, w, h);
    overlayCtx.translate(r.x, r.y);
    const scene = core.scene(now);
    drawOverlay(overlayCtx, {
      width: r.w, height: r.h, frameWidth, layers: settings.layers,
      regions: frame.regions, flow: frame.flow, tracks: scene.areas, people: scene.people, inventory: scene.room, faces: scene.faces,
    });
  }

  function report(now) {
    const info = core.info();
    const t = info.pipeline.timings();
    const room = info.room.state();
    panel.setStageTime('difference', `${t.difference.toFixed(1)} ms`);
    panel.setStageTime('foreground', `${(t.background + t.regions).toFixed(1)} ms`);
    panel.setStageTime('flow', `${t.flow.toFixed(1)} ms`);
    panel.setStageTime('background', '');
    panel.setStageTime('still', room.still ? `${room.stillMs.toFixed(1)} ms` : '');
    panel.setStatus(statusLine(info, now < notice.until ? notice.text : ''));
    const { lines, when } = roomText(info, settings, now);
    panel.setRoom(lines, when);
    panel.setMoving(movingLines(core.scene(now), settings.layers.names && info.vision.state === 'ready'));
    const groups = settings.layers.faces ? shared.book.groups().filter((g) => g.seenHere > 0).sort((a, b) => b.lastAt - a.lastAt) : [];
    panel.setFaces({ groups, thumbs: shared.thumbs, now, note: facesNote(info, settings), saving: savingNote(info) });
    panel.setScanning(room.busy, info.vision.state === 'ready' && info.room.ready());
    panel.setHint(streamHint(video));
    panel.setEveryFrame(everyFrameNote(info));
    panel.setStats(statsRows(info, settings, now));
  }

  testSetAvailable().then((ok) => { if (!stopped) panel.setSaveAvailable(ok); });
  watch();
  const watcher = setInterval(watch, WATCH_MS);

  return Object.freeze({
    stop() {
      stopped = true;
      clearInterval(watcher);
      unfollow?.();
      core?.stop();
      overlay.remove();
      panel.destroy();
      shared.leave();
    },
  });
}
