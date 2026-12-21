// The unattended watch page (opened by the lab server in its own browser): for each camera in
// ?cams=, the app's live player in a frame, as on the camera wall, and the lab running on its
// <video> and saving what it finds. Tells the lab server it is alive every 10 s; reloads a player
// whose picture has stood still for a minute. Follows the every-frame test switch per camera (frames/wanted). Works without the lab (runner.js) too, so the players
// keep the recorder's stream warm and show the video is reaching this computer.
import { watchLivePlayer } from '/nvr/js/live-player.js';
import { callJson, el, loadRunner } from './page-kit.js';

const HEARTBEAT_MS = 10_000;
const STUCK_MS = 60_000;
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
      onStatus: (text) => setState(tile, 'running', text),
    });
    if (tile.state !== 'running') setState(tile, 'running', 'The lab is starting on this camera…');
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
  const tile = { cam, frame, line, node, runner: null, state: 'starting', message: '', lastTime: -1, movedAt: Date.now() };
  frame.addEventListener('load', () => { if (frame.src) onFrameLoad(tile); });
  return tile;
}

/** A player whose picture has not moved for a minute is loaded again (the connection may have dropped). */
function checkStuck(tile) {
  const video = playerVideo(tile.frame);
  const t = video?.currentTime ?? -1;
  if (t !== tile.lastTime) {
    tile.lastTime = t;
    tile.movedAt = Date.now();
    return;
  }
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
    checkStuck(tile);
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
  setInterval(heartbeat, HEARTBEAT_MS);
}

start();
