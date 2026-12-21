// The "Watch cameras" part of the findings page: choose up to 6 cameras, whether to record their
// video and whether to run the lab on them, and see how it is going. The lab server does the work
// (/lab-watch/), so it carries on when this page is closed.
import { callJson, clockTime, diskSize, el, megabytes } from './page-kit.js';
import { bytesPerMinute } from '/nvr/js/lab/frame-rank.js';

const MAX = 6;
const REFRESH_MS = 5000;
const $ = (id) => document.getElementById(id);

let cameras = []; // { key, nvrId, cameraNo, name, recorder, streams }
let status = null;
let wanted = {}; // camera key → until when the every-frame test is wanted there
const EVERY_FRAME_HINT = `Saves each person's picture on every analysed frame, to compare the lab's picks with everything it had`
  + ` (about ${megabytes(bytesPerMinute({ fps: 20, people: 1, kbPerCrop: 8 }))}–${megabytes(bytesPerMinute({ fps: 25, people: 1, kbPerCrop: 15 }))}`
  + ` a minute for each person in view). Stops by itself after 15 minutes; see the Every frame page.`;

const say = (text) => { $('watch-message').textContent = text; };
const checked = () => [...$('watch-cameras').querySelectorAll('input:checked')].map((i) => i.value);
const QUALITY = Object.freeze([
  ['main', 'Full quality · about 0.4–1 GB an hour · needed for faces'],
  ['sub', 'Small · about 0.1–0.3 GB an hour · movement and clothing only'],
]);
const streamChosen = (key) => $('watch-cameras').querySelector(`select[data-key="${key}"]`)?.value ?? 'main';

/** Online cameras of every recorder; recorders that did not answer are listed in `failed`. */
async function loadCameras() {
  const nvrs = await callJson('GET', '/nvr/api/nvrs');
  const failed = [];
  const lists = await Promise.all(nvrs.map(async (nvr) => {
    try {
      const { cameras: list } = await callJson('GET', `/nvr/api/nvrs/${nvr.id}/cameras`);
      return list.filter((c) => c.online).map((c) => ({
        key: `${nvr.id}:${c.cameraNo}`, nvrId: nvr.id, cameraNo: c.cameraNo, name: c.name, recorder: nvr.name,
        streams: { main: c.main?.id, sub: c.sub?.id },
      }));
    } catch {
      failed.push(nvr.name);
      return [];
    }
  }));
  return { online: lists.flat(), failed };
}

function limitChoices() {
  const full = checked().length >= MAX;
  for (const box of $('watch-cameras').querySelectorAll('input')) box.disabled = full && !box.checked;
  $('watch-count').textContent = `${checked().length} of at most ${MAX} chosen`;
}

/** @param {Map<string, string>} selected camera key → stream */
function renderChoices(selected) {
  const rows = cameras.map((c) => {
    const box = el('input', { type: 'checkbox', value: c.key, checked: selected.has(c.key) });
    box.addEventListener('change', limitChoices);
    const quality = el('select', {}, ...QUALITY.map(([value, text]) => el('option', { value, textContent: text })));
    quality.dataset.key = c.key;
    quality.value = selected.get(c.key) ?? 'main';
    quality.setAttribute('aria-label', `Picture for ${c.name}`);
    const label = el('label', {}, box, ` ${c.name} `, el('span', { className: 'note', textContent: `${c.recorder} · camera ${c.cameraNo}` }));
    return el('div', { className: 'watch-choice' }, label, quality);
  });
  $('watch-cameras').replaceChildren(...rows);
  limitChoices();
}

function recordingText(r) {
  if (!r) return 'Not recording';
  if (r.state === 'recording') return `Recording · ${megabytes(r.fileBytes)} in the current file · ${megabytes(r.bytes)} since it started`;
  if (r.state === 'waiting') return `Waiting for the connection (${r.lastError ?? 'it dropped'}); trying again shortly`;
  if (r.state === 'paused') return r.lastError ?? 'Recording is paused';
  return 'Starting…';
}

function labText(l, on) {
  if (!on) return 'Lab off';
  if (!l) return 'The lab has not reported yet';
  if (!l.alive) return 'The lab stopped reporting; the lab server will restart its browser if it closed';
  return l.message ?? l.state;
}

async function setEveryFrame(camera, on) {
  try {
    wanted = await callJson('PUT', '/lab-findings/frames/wanted', { camera, on });
    say(on ? 'The every-frame test starts on that camera within about 10 seconds.' : 'The every-frame test stops on that camera within about 10 seconds.');
  } catch (err) {
    say(`That did not work: ${err.message}`);
  }
  renderStatus();
}

function everyFrameCell(c, labOn) {
  if (!labOn) return el('td', { className: 'note', textContent: '—' });
  const until = wanted[c.camera];
  const box = el('input', { type: 'checkbox', checked: Boolean(until), title: EVERY_FRAME_HINT, onchange: (e) => setEveryFrame(c.camera, e.target.checked) });
  return el('td', {}, el('label', { title: EVERY_FRAME_HINT }, box, ' Keep every frame of each person (test)'),
    until ? el('span', { className: 'note', textContent: ` until ${clockTime(until)}` }) : null);
}

function renderStatus() {
  const s = status;
  const rows = s.cameras.map((c) => el('tr', {},
    el('td', { textContent: `${c.name ?? c.camera} · ${c.stream === 'sub' ? 'small picture' : 'full quality'}` }),
    el('td', { textContent: s.watching.record ? recordingText(c.recording) : 'Not recording' }),
    el('td', { textContent: labText(c.lab, s.watching.lab) }),
    everyFrameCell(c, s.watching.lab)));
  $('watch-rows').replaceChildren(...rows);
  $('watch-table').hidden = !rows.length;
  const b = s.browser;
  $('watch-browser').textContent = !s.watching.lab ? ''
    : b.running ? `The lab runs in its own ${b.headless ? 'hidden ' : ''}browser window (${b.browser}).`
      : b.browser ? `The lab's browser is not running (${b.lastExit?.why ?? 'starting'}).` : 'No Chrome, Brave or Edge was found, so the lab cannot run here.';
  const d = s.disk;
  const free = d.freeBytes === null ? '' : ` · ${diskSize(d.freeBytes)} free on the disk`;
  const oldest = d.oldest ? ` · oldest from ${new Date(d.oldest).toLocaleString()}` : '';
  const kept = d.keptFiles ? ` ${d.keptFiles} kept file${d.keptFiles === 1 ? '' : 's'} (${diskSize(d.keptBytes)}) are never deleted.` : '';
  $('watch-disk').textContent = `Video uses ${diskSize(d.videoBytes)} in ${d.files} files${oldest}. It is kept for ${d.hours} hours or up to ${d.gb} GB, whichever comes first;`
    + `${kept} Recording pauses when less than ${d.minFreeGb} GB is free${free}.`;
  $('watch-stop').disabled = !s.cameras.length;
}

async function refresh() {
  try {
    status = await callJson('GET', '/lab-watch/status');
    wanted = await callJson('GET', '/lab-findings/frames/wanted').catch(() => wanted);
    renderStatus();
  } catch (err) {
    $('watch-disk').textContent = `Could not ask the lab server: ${err.message}`;
  }
}

async function startWatching() {
  const chosen = checked().map((key) => cameras.find((c) => c.key === key)).filter(Boolean).map((c) => ({ ...c, stream: streamChosen(c.key) }));
  if (!chosen.length) return say('Tick at least one camera first.');
  const record = $('watch-record').checked;
  const lab = $('watch-lab').checked;
  if (!record && !lab) return say('Choose "Record video", "Run the lab", or both.');
  say('Starting…');
  try {
    status = await callJson('POST', '/lab-watch/start', {
      cameras: chosen.map(({ nvrId, cameraNo, name, stream, streams }) => ({ nvrId, cameraNo, name, stream, streams })),
      record, lab,
    });
    renderStatus();
    say(`Watching ${chosen.length} camera${chosen.length === 1 ? '' : 's'}. It carries on when you close this page.`);
  } catch (err) {
    say(`That did not work: ${err.message}`);
  }
  return undefined;
}

async function stopWatching() {
  try {
    status = await callJson('POST', '/lab-watch/stop', { cameras: 'all' });
    renderStatus();
    say('Stopped. The video already recorded is kept.');
  } catch (err) {
    say(`That did not work: ${err.message}`);
  }
}

export async function initWatchPanel() {
  $('watch-start').addEventListener('click', startWatching);
  $('watch-stop').addEventListener('click', stopWatching);
  await refresh();
  if (status) {
    $('watch-record').checked = status.cameras.length ? status.watching.record : true;
    $('watch-lab').checked = status.cameras.length ? status.watching.lab : true;
  }
  setInterval(refresh, REFRESH_MS);
  $('watch-reload').addEventListener('click', showCameras);
  await showCameras();
}

/** Fills the camera choices: online cameras, plus watched ones that are offline now. Keeps ticks. */
async function showCameras() {
  const before = new Map(checked().map((k) => [k, streamChosen(k)]));
  $('watch-cameras').textContent = 'Loading cameras…';
  try {
    const { online, failed } = await loadCameras();
    const watched = (status?.cameras ?? []).filter((w) => !online.some((c) => c.key === w.camera))
      .map((w) => ({ key: w.camera, nvrId: w.nvrId, cameraNo: w.cameraNo, name: w.name ?? w.camera, recorder: 'offline now', streams: w.streams }));
    cameras = [...online, ...watched];
    renderChoices(before.size ? before : new Map((status?.cameras ?? []).map((c) => [c.camera, c.stream ?? 'main'])));
    if (!cameras.length) $('watch-cameras').textContent = 'No cameras are online right now.';
    say(failed.length ? `Could not reach ${failed.join(', ')} just now (the connection to the app is slow). Press "Reload cameras" to try again.` : '');
  } catch (err) {
    $('watch-cameras').textContent = `Could not get the cameras from the app: ${err.message}. Press "Reload cameras" to try again.`;
  }
}
