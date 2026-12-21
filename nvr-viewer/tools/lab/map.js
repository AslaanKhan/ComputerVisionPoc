// The camera map page: every camera of every recorder as a card with its live picture, dragged into
// place like a puzzle; for the selected camera, where each side of its picture leads. Pictures come
// live from the app (the small stream); a small copy stays in this browser so the map opens with
// pictures next time. Only positions and links are saved to disk (camera-map.json).
import { cameraKey, EDGES, emptyMap, linksFrom, MAP_FILE, missingReturns, placeCard, sanitizeMap, setLinks } from './camera-map.js';

const DATA = `/lab-data/${MAP_FILE}`;
const API = '/nvr/api/nvrs';
const CARD_W = 240;
const CARD_H = 165;
const GAP = 40;
const PER_ROW = 6;
const PICTURE_TIMEOUT_MS = 25_000;
const PICTURE_TRIES = 3;
const CACHE_W = 480; // width of the copy kept in this browser
const SAVE_AFTER_MS = 600;
const EDGE_COLORS = { left: '#7dd3fc', right: '#f472b6', far: '#a3e635', near: '#fbbf24', door: '#c4b5fd' };

const $ = (id) => document.getElementById(id);
const board = $('board');
const svg = $('links');
let cameras = []; // { key, nvrId, no, name, tag, online, stream }
let map = emptyMap();
let selected = null;
let saveTimer = null;
const cards = new Map(); // key → card element

const say = (text) => { $('status').textContent = text; };
const byKey = (key) => cameras.find((c) => c.key === key);
const tagOf = (key) => byKey(key)?.tag ?? key;
const pictureUrl = (c) => `${API}/${c.nvrId}/snapshot/${c.stream}?t=${Date.now()}`;

async function getJson(url) {
  const res = await fetch(url, { cache: 'no-store' });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.success) throw new Error(body?.error?.message ?? body?.error ?? `HTTP ${res.status}`);
  return body.data;
}

/** All cameras of all recorders, numbered "H16" (recorder letter + camera number). */
async function loadCameras() {
  const nvrs = await getJson(API);
  const lists = await Promise.all(nvrs.map(async (nvr, i) => {
    const letter = nvr.vendor === 'cpplus' ? 'C' : String.fromCharCode(72 + i); // H for the first (Hikvision)
    try {
      const { cameras: list } = await getJson(`${API}/${nvr.id}/cameras`);
      return list.map((c) => ({
        key: cameraKey(nvr.id, c.cameraNo), nvrId: nvr.id, no: c.cameraNo, name: c.name, tag: `${letter}${c.cameraNo}`,
        online: Boolean(c.online), stream: c.sub?.id ?? c.main?.id, recorder: nvr.name,
      }));
    } catch (err) {
      say(`Recorder ${nvr.name}: ${err.message}`);
      return [];
    }
  }));
  return lists.flat();
}

async function loadMap() {
  const res = await fetch(DATA, { cache: 'no-store' });
  return res.ok ? sanitizeMap(await res.json()) : emptyMap();
}

function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    const res = await fetch(DATA, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...map, savedAt: new Date().toISOString() }),
    }).catch(() => null);
    say(res?.ok ? `Saved (${map.links.length} links).` : 'Not saved: is the lab server running (npm run lab)?');
  }, SAVE_AFTER_MS);
}

/** Cards not placed yet go in rows below the placed ones. */
function placeNewCards() {
  const placed = Object.values(map.cards);
  const top = placed.length ? Math.max(...placed.map((p) => p.y)) + CARD_H + GAP : GAP;
  let i = 0;
  for (const c of cameras) {
    if (map.cards[c.key]) continue;
    map = placeCard(map, c.key, GAP + (i % PER_ROW) * (CARD_W + GAP), top + Math.floor(i / PER_ROW) * (CARD_H + GAP));
    i += 1;
  }
}

function makeCard(c) {
  const img = Object.assign(document.createElement('img'), { alt: '' });
  const node = document.createElement('div');
  node.className = `card${c.online ? '' : ' offline'}`;
  node.setAttribute('role', 'button');
  node.setAttribute('aria-selected', 'false');
  node.title = `${c.tag} ${c.name} (${c.recorder})`;
  const label = document.createElement('div');
  label.className = 'label';
  label.append(
    Object.assign(document.createElement('span'), { className: 'no', textContent: c.tag }),
    Object.assign(document.createElement('span'), { className: 'name', textContent: c.name }),
    ...(c.online ? [] : [Object.assign(document.createElement('span'), { className: 'off', textContent: 'offline' })]),
  );
  node.append(img, label);
  dragging(node, c.key);
  return node;
}

/** Drag to move; a press without a move selects. */
function dragging(node, key) {
  node.addEventListener('pointerdown', (event) => {
    node.setPointerCapture(event.pointerId);
    const start = { x: event.clientX, y: event.clientY };
    const cardStart = { ...map.cards[key] };
    let moved = false;
    const onMove = (e) => {
      const dx = e.clientX - start.x;
      const dy = e.clientY - start.y;
      if (!moved && Math.hypot(dx, dy) < 4) return;
      moved = true;
      node.classList.add('dragging');
      map = placeCard(map, key, cardStart.x + dx, cardStart.y + dy);
      position(node, key);
      drawLinks();
    };
    const up = () => {
      node.removeEventListener('pointermove', onMove);
      node.removeEventListener('pointerup', up);
      node.removeEventListener('pointercancel', up);
      node.classList.remove('dragging');
      if (moved) saveSoon(); else select(key);
    };
    node.addEventListener('pointermove', onMove);
    node.addEventListener('pointerup', up);
    node.addEventListener('pointercancel', up);
  });
}

function position(node, key) {
  const p = map.cards[key];
  node.style.left = `${p.x}px`;
  node.style.top = `${p.y}px`;
}

function render() {
  const showOffline = $('offline').checked;
  for (const c of cameras) {
    let node = cards.get(c.key);
    if (!node) { node = makeCard(c); cards.set(c.key, node); board.append(node); }
    node.hidden = !c.online && !showOffline;
    position(node, c.key);
  }
  drawLinks();
}

const centre = (key) => ({ x: map.cards[key].x + CARD_W / 2, y: map.cards[key].y + CARD_H / 2 });
const svgEl = (tag, attrs) => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  Object.entries(attrs).forEach(([k, v]) => node.setAttribute(k, v));
  return node;
};

/** A line per link, from the camera's card towards the next one, named by the edge. */
function drawLinks() {
  const visible = (key) => !cards.get(key)?.hidden;
  const defs = svgEl('defs', {});
  for (const [edge, color] of Object.entries(EDGE_COLORS)) {
    const marker = svgEl('marker', { id: `arrow-${edge}`, viewBox: '0 0 10 10', refX: '9', refY: '5', markerWidth: '7', markerHeight: '7', orient: 'auto-start-reverse' });
    marker.append(svgEl('path', { d: 'M0,0 L10,5 L0,10 z', fill: color }));
    defs.append(marker);
  }
  const parts = [defs];
  for (const l of map.links) {
    if (!map.cards[l.from] || !map.cards[l.to] || !visible(l.from) || !visible(l.to)) continue;
    const a = centre(l.from);
    const b = centre(l.to);
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const end = { x: b.x - ((b.x - a.x) / len) * 90, y: b.y - ((b.y - a.y) / len) * 70 };
    const color = EDGE_COLORS[l.edge];
    const dim = selected && l.from !== selected && l.to !== selected ? 0.25 : 0.9;
    parts.push(svgEl('line', { x1: a.x, y1: a.y, x2: end.x, y2: end.y, stroke: color, 'stroke-width': 3, opacity: dim, 'marker-end': `url(#arrow-${l.edge})` }));
    const label = svgEl('text', { x: (a.x + end.x) / 2, y: (a.y + end.y) / 2 - 4, fill: color, opacity: dim, 'text-anchor': 'middle' });
    label.textContent = l.edge;
    parts.push(label);
  }
  svg.replaceChildren(...parts);
}

function select(key) {
  selected = key;
  for (const [k, node] of cards) node.setAttribute('aria-selected', String(k === key));
  const c = byKey(key);
  $('empty-detail').hidden = true;
  $('detail').hidden = false;
  $('detail-title').textContent = `${c.tag} · ${c.name}${c.online ? '' : ' (offline)'}`;
  $('detail-picture').src = cards.get(key).querySelector('img').src || '';
  renderEdges();
  drawLinks();
}

function renderEdges() {
  const key = selected;
  const options = cameras.filter((c) => c.key !== key);
  $('edges').replaceChildren(...EDGES.map(({ key: edge, label }) => {
    const box = Object.assign(document.createElement('div'), { className: 'edge' });
    box.style.borderLeft = `4px solid ${EDGE_COLORS[edge]}`;
    const chips = Object.assign(document.createElement('div'), { className: 'chips' });
    const tos = linksFrom(map, key, edge);
    for (const to of tos) {
      const remove = Object.assign(document.createElement('button'), { type: 'button', textContent: '×', title: 'Remove' });
      remove.setAttribute('aria-label', `Remove ${tagOf(to)}`);
      remove.addEventListener('click', () => update(edge, tos.filter((t) => t !== to)));
      const chip = Object.assign(document.createElement('span'), { className: 'chip', textContent: `${tagOf(to)} ${byKey(to)?.name ?? ''}` });
      chip.append(remove);
      chips.append(chip);
    }
    const select = document.createElement('select');
    select.setAttribute('aria-label', `${label}: add a camera`);
    select.append(new Option('Add a camera…', ''), ...options.filter((c) => !tos.includes(c.key)).map((c) => new Option(`${c.tag} ${c.name}${c.online ? '' : ' (offline)'}`, c.key)));
    select.addEventListener('change', () => { if (select.value) update(edge, [...tos, select.value]); });
    box.append(Object.assign(document.createElement('strong'), { textContent: label }), chips, select);
    return box;
  }));
  const back = missingReturns(map, key);
  $('returns').textContent = back.length ? `Leads here with no way back set yet: ${back.map(tagOf).join(', ')}.` : '';
}

function update(edge, tos) {
  map = setLinks(map, selected, edge, tos);
  renderEdges();
  drawLinks();
  saveSoon();
}

/** A small copy of each picture is kept in this browser, so the map shows at once next time. */
const cacheKey = (key) => `labMapPicture:${key}`;

function showPicture(c, src) {
  cards.get(c.key).querySelector('img').src = src;
  if (selected === c.key) $('detail-picture').src = src;
}

function setState(c, state) {
  cards.get(c.key).dataset.state = state;
}

function remember(c, img) {
  try {
    const canvas = Object.assign(document.createElement('canvas'), { width: CACHE_W, height: Math.round((CACHE_W * img.naturalHeight) / img.naturalWidth) });
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    localStorage.setItem(cacheKey(c.key), canvas.toDataURL('image/jpeg', 0.8));
  } catch { /* storage full or unavailable: the picture still shows, it just isn't remembered */ }
}

function showRemembered() {
  for (const c of cameras) {
    const src = localStorage.getItem(cacheKey(c.key));
    if (src) showPicture(c, src);
  }
}

/** One live picture; resolves true when it arrived. */
async function fetchPicture(c) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), PICTURE_TIMEOUT_MS);
  try {
    const res = await fetch(pictureUrl(c), { signal: abort.signal, cache: 'no-store' });
    if (!res.ok) return false;
    const url = URL.createObjectURL(await res.blob());
    const img = new Image();
    await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = url; });
    remember(c, img);
    showPicture(c, url);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Live pictures one at a time (the recorder opens a stream for each and waits for a whole frame,
 * so asking for several at once makes them all time out). Failures are retried at the end.
 */
let loading = false;
async function loadPictures() {
  if (loading) return;
  loading = true;
  $('reload').disabled = true;
  const wanted = cameras.filter((c) => c.online && c.stream);
  const queue = wanted.map((c) => ({ c, tries: 0 }));
  let done = 0;
  wanted.forEach((c) => setState(c, 'waiting'));
  for (let job = queue.shift(); job; job = queue.shift()) {
    setState(job.c, 'loading');
    say(`Pictures: ${done} of ${wanted.length} — now ${job.c.tag} ${job.c.name} (about 8 s each)…`);
    if (await fetchPicture(job.c)) {
      done += 1;
      setState(job.c, 'ok');
    } else if (job.tries + 1 < PICTURE_TRIES) {
      queue.push({ c: job.c, tries: job.tries + 1 });
      setState(job.c, 'waiting');
    } else {
      setState(job.c, 'failed');
    }
  }
  loading = false;
  $('reload').disabled = false;
  const failed = wanted.length - done;
  say(`${done} of ${wanted.length} pictures loaded${failed ? `; ${failed} did not arrive (their last picture is shown if there was one) — press Reload pictures to try again` : ''}. ${map.links.length} links.`);
}

$('offline').addEventListener('change', render);
$('reload').addEventListener('click', loadPictures);

async function start() {
  say('Loading the cameras…');
  try {
    [cameras, map] = await Promise.all([loadCameras(), loadMap()]);
  } catch (err) {
    say(`Could not load: ${err.message}`);
    return;
  }
  placeNewCards();
  render();
  saveSoon();
  window.labMap = { get map() { return map; }, get cameras() { return cameras; } };
  showRemembered();
  await loadPictures();
}

start();
