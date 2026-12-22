// The replay page: pick a camera and a day; the bar shows when video was recorded and what the lab
// saved; clicking plays that moment from the right file. "Run the lab on this video" runs the
// current lab code on the recording without saving anything, to check changes on the same footage,
// and draws what it finds over the video (replay-overlay.js).
import { callJson, clockTime, el, loadRunner } from './page-kit.js';
import {
  DAY_MS, dayOf, dayStart, findMoment, markTime, nearby, nextRecording, percentOf, restingCenter, timeAt, viewRange,
} from './replay-time.js';
import { startOverlay } from './replay-overlay.js';

const PAGE = 500;
const MAX_ITEMS = 3000;
const $ = (id) => document.getElementById(id);
const video = $('video');

let recordings = [];
let items = [];
let current = null; // the recording loaded in the video
let runner = null;
let stopOverlay = () => {};
let labTurn = 0; // each switch of the lab box; a runner that finishes loading after a newer switch is stopped
let names = new Map(); // camera key → name
let lastNearbyAt = 0;

const say = (text) => { $('message').textContent = text; };
const camera = () => $('camera').value;
const start = () => dayStart($('day').value);
const playingAt = () => (current ? timeAt(current, video.currentTime) : null);
const view = () => {
  const minutes = Number($('zoom').value);
  return viewRange(start(), minutes, playingAt() ?? restingCenter(recordings, start(), minutes));
};

async function loadCameraNames() {
  const [stats, watch, recs] = await Promise.all([
    callJson('GET', '/lab-findings/stats').catch(() => ({ cameras: [] })),
    callJson('GET', '/lab-watch/status').catch(() => ({ cameras: [] })),
    callJson('GET', '/lab-findings/recordings').catch(() => []),
  ]);
  names = new Map([...stats.cameras.map((c) => [c.key, c.name]), ...watch.cameras.map((c) => [c.camera, c.name])].filter(([, n]) => n));
  const keys = [...new Set([...recs.map((r) => r.camera), ...watch.cameras.map((c) => c.camera)])].sort();
  const keep = new URLSearchParams(location.search).get('camera') ?? $('camera').value;
  $('camera').replaceChildren(...keys.map((k) => el('option', { value: k, textContent: names.get(k) ?? k })));
  if (keys.includes(keep)) $('camera').value = keep;
  if (!keys.length) say('Nothing recorded yet. Start recording under "Watch cameras" on the Findings page.');
}

async function loadTimeline(from, to) {
  const out = [];
  for (let offset = 0; offset < MAX_ITEMS; offset += PAGE) {
    const q = new URLSearchParams({ camera: camera(), from: String(from), to: String(to), limit: String(PAGE), offset: String(offset) });
    const page = await callJson('GET', `/lab-findings/timeline?${q}`);
    out.push(...page.items);
    if (page.nextOffset === null) break;
  }
  return out;
}

async function loadDay() {
  if (!camera()) return;
  const from = start();
  const to = from + DAY_MS - 1;
  try {
    const q = new URLSearchParams({ camera: camera(), from: String(from), to: String(to) });
    [recordings, items] = await Promise.all([callJson('GET', `/lab-findings/recordings?${q}`), loadTimeline(from, to)]);
    say(recordings.length ? `${recordings.length} recorded file${recordings.length === 1 ? '' : 's'} on this day, ${items.length} findings.` : 'No video recorded on this day for this camera.');
  } catch (err) {
    say(`Could not load this day: ${err.message}`);
  }
  drawBar();
}

function markButton(item) {
  const kind = item.kind === 'face' ? (item.personName ? 'named' : 'face') : 'sighting';
  const who = item.personName ?? item.groupLabel ?? (item.kind === 'face' ? 'a face' : item.label);
  const left = percentOf(markTime(item), view());
  if (left === null) return null;
  const b = el('button', { type: 'button', className: `mark ${kind}`, title: `${clockTime(markTime(item))} · ${who}` });
  b.style.left = `${left}%`;
  b.setAttribute('aria-label', `Play ${who} at ${clockTime(markTime(item))}`);
  b.addEventListener('click', (e) => { e.stopPropagation(); playAt(markTime(item) - 2000); });
  return b;
}

function spanNode(rec, v) {
  const from = Math.max(rec.startedAt, v.from);
  const to = Math.min(rec.endedAt ?? Date.now(), v.to);
  if (to <= from) return null;
  const node = el('div', { className: rec.kept ? 'span kept' : 'span', title: rec.kept ? `Kept${rec.note ? `: ${rec.note}` : ''}` : '' });
  node.style.left = `${percentOf(from, v)}%`;
  node.style.width = `${((to - from) / (v.to - v.from)) * 100}%`;
  return node;
}

function drawBar() {
  const v = view();
  const head = el('div', { className: 'head', id: 'head' });
  $('bar').replaceChildren(...recordings.map((r) => spanNode(r, v)).filter(Boolean), ...items.map(markButton).filter(Boolean), head);
  drawScale(v);
  moveHead();
}

function drawScale(v) {
  const span = v.to - v.from;
  const step = span > 6 * 3600_000 ? 2 * 3600_000 : span > 3600_000 ? 15 * 60_000 : 2 * 60_000;
  const ticks = [];
  for (let t = Math.ceil(v.from / step) * step; t <= v.to; t += step) {
    const s = el('span', { textContent: new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) });
    s.style.left = `${percentOf(t, v)}%`;
    ticks.push(s);
  }
  $('scale').replaceChildren(...ticks);
}

function moveHead() {
  const head = $('head');
  const t = playingAt();
  const left = t === null ? null : percentOf(t, view());
  if (head) {
    head.hidden = left === null;
    if (left !== null) head.style.left = `${left}%`;
  }
  $('bar').setAttribute('aria-valuenow', String(t === null ? 0 : Math.round((t - start()) / 60_000)));
}

/** Plays the moment `t` (ms), loading the file that holds it. */
function playAt(t) {
  const found = findMoment(recordings, t);
  if (!found) return say('No video at or after that moment on this day.');
  if (found.gap) say('No video at that moment; playing the next recording.');
  load(found.rec, found.offset);
  return undefined;
}

function load(rec, offset) {
  const seek = () => { video.currentTime = offset; video.play().catch(() => {}); };
  if (current?.id === rec.id && video.readyState >= 1) return seek();
  current = rec;
  video.src = rec.url;
  video.addEventListener('loadedmetadata', seek, { once: true });
  $('file').textContent = `${rec.file.split('/')[1]} · ${rec.width ?? '?'}×${rec.height ?? '?'}${rec.endedAt ? '' : ' · still recording'}`;
  showKept(rec);
  return undefined;
}

function showKept(rec) {
  $('keep-form').hidden = false;
  $('keep').checked = rec.kept;
  $('keep-note').value = rec.note ?? '';
  $('kept-badge').hidden = !rec.kept;
  $('kept-badge').textContent = rec.note ? `kept · ${rec.note}` : 'kept';
}

/** Saves "keep" and the note for the recording playing, then redraws with the saved row. */
async function saveKept() {
  if (!current) return;
  try {
    const saved = await callJson('PUT', `/lab-findings/recordings/${current.id}`, { kept: $('keep').checked, note: $('keep-note').value.trim() || null });
    recordings = recordings.map((r) => (r.id === saved.id ? saved : r));
    current = saved;
    showKept(saved);
    drawBar();
    say(saved.kept ? 'This recording is kept.' : 'This recording will be deleted with the rest when it gets old.');
  } catch (err) {
    say(`Could not save: ${err.message}`);
  }
}

function onTime() {
  const t = playingAt();
  if (t === null) return;
  $('clock').textContent = new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
  if (Number($('zoom').value) < 1440 && percentOf(t, view()) === null) drawBar();
  moveHead();
  if (Math.abs(t - lastNearbyAt) >= 1000) drawNearby(t);
}

function nearbyItem(item, t) {
  const who = item.personName ?? item.groupLabel ?? null;
  const what = item.kind === 'face' ? `Face${who ? ` · ${who}` : ''}` : `${item.label}${who ? ` · ${who}` : ''}`;
  const pic = item.thumb ? el('img', { src: item.thumb, alt: '', loading: 'lazy' }) : el('span', { className: 'no-pic' });
  const b = el('button', { type: 'button', className: Math.abs(markTime(item) - t) < 3000 ? 'now' : '' }, pic,
    el('span', {}, what, el('small', { textContent: clockTime(markTime(item)) })));
  b.addEventListener('click', () => playAt(markTime(item) - 2000));
  return el('li', {}, b);
}

function drawNearby(t) {
  lastNearbyAt = t;
  const list = nearby(items, t);
  $('nearby').replaceChildren(...list.map((i) => nearbyItem(i, t)));
  $('nearby-note').textContent = list.length ? 'What the lab saved within 5 minutes of the time playing.' : 'Nothing saved within 5 minutes of this moment.';
}

async function setLab(on) {
  labTurn += 1;
  const mine = labTurn;
  stopOverlay();
  stopOverlay = () => {};
  try { runner?.stop(); } catch { /* already stopped */ }
  runner = null;
  if (!on) { $('lab-status').textContent = ''; return; }
  const createLabRunner = await loadRunner();
  if (!createLabRunner) {
    $('lab-status').textContent = 'The lab runner is not available yet.';
    $('lab').checked = false;
    return;
  }
  const [nvrId, cameraNo] = camera().split(':');
  try {
    const made = await createLabRunner({
      video, camera: { nvrId, cameraNo: Number(cameraNo), name: names.get(camera()) ?? '' }, store: false, source: 'replay',
      wallClock: () => playingAt() ?? Date.now(),
      onStatus: (text) => { if (mine === labTurn) $('lab-status').textContent = text; },
    });
    if (mine !== labTurn) { made.stop(); return; } // switched off (or on again) while it loaded
    runner = made;
    runner.setKeepEveryFrame?.($('every-frame').checked);
    const shown = runner;
    if (typeof shown.scene === 'function') stopOverlay = startOverlay(video, $('overlay'), () => shown.scene());
    $('lab-status').textContent = 'The lab is starting…';
  } catch (err) {
    $('lab-status').textContent = `The lab could not start: ${err.message}`;
    $('lab').checked = false;
  }
}

function barClick(e) {
  const rect = $('bar').getBoundingClientRect();
  const v = view();
  playAt(v.from + ((e.clientX - rect.left) / rect.width) * (v.to - v.from));
}

function barKey(e) {
  const t = playingAt();
  if (t === null || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
  e.preventDefault();
  playAt(t + (e.key === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 60_000 : 10_000));
}

video.addEventListener('timeupdate', onTime);
video.addEventListener('ended', () => { const next = current && nextRecording(recordings, current); if (next) load(next, 0); });
video.addEventListener('error', () => say('This file could not be played here. H.265 video needs Chrome or Brave (Edge needs the HEVC add-on).'));
$('bar').addEventListener('click', barClick);
$('bar').addEventListener('keydown', barKey);
$('zoom').addEventListener('change', drawBar);
$('camera').addEventListener('change', () => { current = null; video.removeAttribute('src'); video.load(); loadDay(); });
$('day').addEventListener('change', loadDay);
$('reload').addEventListener('click', loadDay);
$('lab').addEventListener('change', () => setLab($('lab').checked));
$('every-frame').addEventListener('change', () => runner?.setKeepEveryFrame?.($('every-frame').checked));
$('controls').addEventListener('submit', (e) => e.preventDefault());
$('keep').addEventListener('change', saveKept);
$('keep-form').addEventListener('submit', (e) => { e.preventDefault(); saveKept(); });
$('day').value = dayOf(Date.now());
loadCameraNames().then(loadDay);
