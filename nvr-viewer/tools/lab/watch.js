// The unattended watch page (opened by the lab server in its own browser): for each camera in
// ?cams=, the app's live player in a frame, as on the camera wall, and the lab running on its
// <video> and saving what it finds. Tells the lab server it is alive every 10 s. A picture that has
// stood still for a few seconds is shown as "stalled" at once, and its player is reloaded after a minute;
// a lab whose AI is not answering as it should says so ("degraded", with what is wrong) instead of "running". Follows the every-frame test switch per camera (frames/wanted). Works without the lab (runner.js) too, so the players
// keep the recorder's stream warm and show the video is reaching this computer.
import { watchLivePlayer } from '/nvr/js/live-player.js';
import { backgroundTimers } from '/nvr/js/lab/bg-timers.js';
import { callJson, el, loadRunner } from './page-kit.js';

const HEARTBEAT_MS = 10_000;
const STUCK_MS = 60_000; // a picture still for this long: its player is loaded again
const STALLED_MS = 5_000; // a picture still for this long is shown as stalled
const CHECK_MS = 1_000;
const MAX_CAMERAS = 6;
const MAX_STATS_JSON = 4000;
const KEY = /^[a-f0-9]{8}:\d{1,3}$/;

const params = new URLSearchParams(location.search);
const keys = [...new Set((params.get('cams') ?? '').split(',').filter((k) => KEY.test(k)))].slice(0, MAX_CAMERAS);
const streamsAsked = (params.get('streams') ?? '').split(',');
const streamOf = (key) => (streamsAsked[keys.indexOf(key)] === 'sub' ? 'sub' : 'main');
const tiles = [];

const say = (text) => { document.getElementById('note').textContent = text; };
const streamName = (cam) => {
  const stream = streamOf(cam.camera);
  return `nvr_${cam.nvrId}_${cam.streams?.[stream] ?? `${cam.cameraNo}${stream === 'sub' ? '02' : '01'}`}`;
};
const playerUrl = (cam) => `/nvr/media/stream.html?src=${encodeURIComponent(streamName(cam))}&mode=mse`;

function setState(tile, state, message) {
  tile.state = state;
  tile.message = message;
  tile.node.dataset.state = state;
  tile.line.textContent = message;
}

/** The runner's own state: running, or degraded while its AI is down or stands in on WebGPU. */
function runnerState(stats) {
  const level = stats?.ai?.level;
  return level === 'down' || level === 'degraded' ? 'degraded' : 'running';
}

function onRunnerStatus(tile, text, stats) {
  tile.lastRun = { state: runnerState(stats), text };
  if (tile.state !== 'stalled') setState(tile, tile.lastRun.state, text);
}

function stopRunner(tile) {
  try { tile.runner?.stop(); } catch { /* already stopped */ }
  tile.runner = null;
}

async function startRunner(tile, video) {
  stopRunner(tile);
  const createLabRunner = await loadRunner();
  if (!createLabRunner) return setState(tile, 'no-runner', 'Video is playing. The lab runner is not available yet, so nothing is being analysed.');
  try {
    const { nvrId, cameraNo, name } = tile.cam;
    tile.runner = await createLabRunner({
      video, camera: { nvrId, cameraNo, name }, store: true,
      onStatus: (text, stats) => onRunnerStatus(tile, text, stats),
    });
    if (!tile.lastRun) setState(tile, 'running', 'The lab is starting on this camera…');
  } catch (err) {
    setState(tile, 'error', `The lab could not start: ${err.message}`);
  }
  return undefined;
}

function playerVideo(frame) {
  try { return frame.contentDocument?.querySelector('video') ?? null; } catch { return null; }
}

function loadPlayer(tile) {
  stopRunner(tile);
  tile.lastRun = null;
  tile.lastTime = -1;
  tile.movedAt = Date.now();
  setState(tile, 'starting', 'Waiting for the video…');
  tile.frame.src = playerUrl(tile.cam);
}

function onFrameLoad(tile) {
  const ok = watchLivePlayer(tile.frame, {
    onError: (message) => setState(tile, 'no-video', message),
    onPlaying: () => {},
    onFirstFrame: () => {
      const video = playerVideo(tile.frame);
      if (video) startRunner(tile, video);
    },
  });
  if (!ok) setState(tile, 'error', 'The player could not be read from this page.');
}

function makeTile(cam) {
  const frame = el('iframe', { title: `${cam.name ?? cam.camera} live`, allow: 'autoplay' });
  const line = el('p', { textContent: 'Waiting for the video…' });
  const node = el('article', { className: 'watch-tile' }, el('h2', { textContent: cam.name ?? cam.camera }), frame, line);
  const tile = { cam, frame, line, node, runner: null, state: 'starting', message: '', lastTime: -1, movedAt: Date.now(), lastRun: null, beforeStall: null };
  frame.addEventListener('load', () => { if (frame.src) onFrameLoad(tile); });
  return tile;
}

/**
 * A picture that stands still is shown as stalled within seconds; after a minute its player is loaded
 * again (the connection may have dropped). When it moves again the lab's own state comes back.
 */
function checkStuck(tile) {
  const video = playerVideo(tile.frame);
  const t = video?.currentTime ?? -1;
  if (t !== tile.lastTime) {
    tile.lastTime = t;
    tile.movedAt = Date.now();
    if (tile.state === 'stalled') {
      const back = tile.lastRun ?? tile.beforeStall; // the runner's newest word, else what the tile said before
      setState(tile, back.state, back.text);
    }
    return;
  }
  const stillMs = Date.now() - tile.movedAt;
  if (!['running', 'degraded', 'stalled'].includes(tile.state)) return; // not analysing (starting, no video, error)
  if (stillMs >= STALLED_MS && stillMs < STUCK_MS) {
    if (tile.state !== 'stalled') tile.beforeStall = { state: tile.state, text: tile.message };
    setState(tile, 'stalled', `The picture has not moved for ${Math.round(stillMs / 1000)} s; nothing is being analysed. Reconnecting after ${STUCK_MS / 1000} s.`);
  }
}

/** The minute rule, also for players that never started. */
function reloadIfStuck(tile) {
  if (Date.now() - tile.movedAt < STUCK_MS) return;
  setState(tile, 'no-video', 'The picture stopped; connecting again…');
  loadPlayer(tile);
}

function statsOf(tile) {
  try {
    const stats = tile.runner?.stats() ?? null;
    return stats && JSON.stringify(stats).length <= MAX_STATS_JSON ? stats : null;
  } catch {
    return null;
  }
}

/** The "keep every frame of each person (test)" switch per camera, set on the findings page (until a time). */
async function followEveryFrame() {
  const wanted = await callJson('GET', '/lab-findings/frames/wanted').catch(() => null);
  if (!wanted) return;
  for (const tile of tiles) {
    const until = wanted[tile.cam.camera];
    const minutes = until ? Math.min(60, Math.max(1, Math.round((until - Date.now()) / 60000))) : undefined;
    try { tile.runner?.setKeepEveryFrame?.(Boolean(until), minutes); } catch { /* an older runner without the switch */ }
  }
}

async function heartbeat() {
  await followEveryFrame();
  for (const tile of tiles) {
    reloadIfStuck(tile);
    const body = { camera: tile.cam.camera, state: tile.state, message: tile.message.slice(0, 200) || null, stats: statsOf(tile) };
    await callJson('POST', '/lab-watch/heartbeat', body).catch(() => {});
  }
}

async function start() {
  if (!keys.length) return say('No cameras were given to watch.');
  let known = [];
  try {
    known = (await callJson('GET', '/lab-watch/status')).cameras;
  } catch (err) {
    say(`Could not ask the lab server about the cameras (${err.message}); using their usual stream names.`);
  }
  const cams = keys.map((key) => known.find((c) => c.camera === key) ?? { camera: key, nvrId: key.split(':')[0], cameraNo: Number(key.split(':')[1]) });
  for (const cam of cams) {
    const tile = makeTile(cam);
    tiles.push(tile);
    document.getElementById('tiles').append(tile.node);
    loadPlayer(tile);
  }
  // Worker-kept timers: the watch page often sits in a background tab, where the page's own are slowed.
  const timers = backgroundTimers();
  timers.setInterval(heartbeat, HEARTBEAT_MS);
  timers.setInterval(() => tiles.forEach(checkStuck), CHECK_MS);
}

start();
