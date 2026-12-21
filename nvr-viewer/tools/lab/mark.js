// The marking page: pick a saved frame, box what is really in it, and save the marks next to it.
// The detector can suggest boxes to start from; each must be checked by eye.
import { createDetector } from '/nvr/js/lab/detector.js';
import { boxAt, boxFromDrag, checkedKinds, cleanMark, freshSuggestions } from './marks.js';
import { kindList, listFrames, loadPicture, writeNote } from './testset-client.js';

const COLORS = { mark: '#f2783a', guess: '#2dd4bf', picked: '#fde047' };
const $ = (id) => document.getElementById(id);
const canvas = $('picture');
const ctx = canvas.getContext('2d');

let frames = [];
let index = -1;
let picture = null;
let marks = [];
let guesses = [];
let picked = -1;
let drag = null;
let dirty = false;
let detector = null;
let opening = 0; // bumped by each open(), so a slower earlier load or scan is dropped

const say = (text) => { $('status').textContent = text; };

function setDirty(next) {
  dirty = next;
  $('save').disabled = !dirty || index < 0;
}

function syncButtons() {
  $('remove').disabled = picked < 0;
  $('suggest').disabled = !picture || !detector;
  $('accept-all').disabled = !guesses.length;
  $('hide-guesses').disabled = !guesses.length;
  $('prev').disabled = index <= 0;
  $('next').disabled = index >= frames.length - 1;
}

function renderList() {
  $('frames').replaceChildren(...frames.map((f, i) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('aria-current', String(i === index));
    const count = f.note.marks ? `${f.note.marks.length} marks` : 'not marked';
    button.append(f.name, Object.assign(document.createElement('small'), { textContent: `${f.note.camera ?? ''} · ${count}` }));
    button.addEventListener('click', () => open(i));
    const li = document.createElement('li');
    li.append(button);
    return li;
  }));
}

function strokeBox(b, color, dashed, text) {
  const [x, y, w, h] = [b.x * canvas.width, b.y * canvas.height, b.w * canvas.width, b.h * canvas.height];
  ctx.setLineDash(dashed ? [8, 6] : []);
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(2, canvas.width / 640);
  ctx.strokeRect(x, y, w, h);
  ctx.setLineDash([]);
  const size = Math.max(12, Math.round(canvas.width / 90));
  ctx.font = `600 ${size}px system-ui, sans-serif`;
  const tw = ctx.measureText(text).width + 8;
  const top = Math.max(0, y - size - 6);
  ctx.fillStyle = color;
  ctx.fillRect(x, top, tw, size + 6);
  ctx.fillStyle = '#0b0b0c';
  ctx.fillText(text, x + 4, top + size + 1);
}

function draw() {
  if (!picture) { ctx.clearRect(0, 0, canvas.width, canvas.height); return; }
  ctx.drawImage(picture, 0, 0);
  guesses.forEach((g) => strokeBox(g, COLORS.guess, true, `${g.label} ${Math.round(g.score * 100)}%`));
  marks.forEach((m, i) => strokeBox(m, i === picked ? COLORS.picked : COLORS.mark, false, m.label));
  if (drag?.box) strokeBox(drag.box, COLORS.picked, false, $('label').value);
}

async function open(i) {
  if (dirty && !window.confirm('This frame has unsaved marks. Leave it without saving?')) return;
  const ticket = ++opening;
  const { name, note } = frames[i];
  say(`Loading ${name}…`);
  let next;
  try {
    next = await loadPicture(name);
  } catch (err) {
    if (ticket === opening) say(`Could not open ${name}: ${err.message}`);
    return;
  }
  if (ticket !== opening) { next.close(); return; } // another frame was asked for meanwhile
  const old = picture;
  index = i;
  picture = next;
  old?.close();
  canvas.width = picture.width;
  canvas.height = picture.height;
  marks = (note.marks ?? []).map((m) => ({ ...m }));
  guesses = [];
  picked = -1;
  drag = null;
  $('checked').value = (note.checked ?? []).join(', ');
  setDirty(false);
  renderList();
  syncButtons();
  draw();
  say(`${name}: ${note.camera ?? ''}, ${picture.width} × ${picture.height}.`);
}

async function suggest() {
  if (!picture || !detector) return;
  $('suggest').disabled = true;
  const ticket = opening;
  say('Looking at the whole frame and its quarters…');
  try {
    const copy = await createImageBitmap(picture);
    const { detections, ms } = await detector.scan(copy, { evenLight: true, grid: 2 });
    if (ticket !== opening) return; // the frame changed meanwhile: these are not its suggestions
    guesses = freshSuggestions(detections, marks);
    say(`${guesses.length} suggestions in ${(ms / 1000).toFixed(1)} s. Click the right ones; ignore the rest.`);
  } catch (err) {
    if (ticket === opening) say(`No suggestions: ${err.message}`);
  }
  syncButtons();
  draw();
}

function pointOf(event) {
  const r = canvas.getBoundingClientRect();
  return { x: (event.clientX - r.left) / r.width, y: (event.clientY - r.top) / r.height };
}

canvas.addEventListener('pointerdown', (event) => {
  if (!picture) return;
  canvas.setPointerCapture(event.pointerId);
  drag = { from: pointOf(event), box: null };
});

canvas.addEventListener('pointermove', (event) => {
  if (!drag) return;
  drag = { ...drag, box: boxFromDrag(drag.from, pointOf(event)) };
  draw();
});

canvas.addEventListener('pointercancel', () => { drag = null; draw(); });

canvas.addEventListener('pointerup', (event) => {
  if (!drag) return;
  const { from, box } = drag;
  drag = null;
  if (box) {
    marks = [...marks, { label: $('label').value.trim().toLowerCase() || 'person', ...box }];
    picked = marks.length - 1;
    setDirty(true);
  } else {
    clickAt(from);
  }
  syncButtons();
  draw();
});

/** A click: pick a mark under it, or else accept the suggestion under it. */
function clickAt(p) {
  const onMark = boxAt(marks, p);
  if (onMark >= 0) {
    picked = onMark;
    $('label').value = marks[onMark].label;
    return;
  }
  const onGuess = boxAt(guesses, p);
  if (onGuess < 0) { picked = -1; return; }
  const { label, x, y, w, h } = guesses[onGuess];
  marks = [...marks, { label, x, y, w, h }];
  guesses = guesses.filter((_, i) => i !== onGuess);
  picked = marks.length - 1;
  $('label').value = label;
  setDirty(true);
}

function removePicked() {
  if (picked < 0) return;
  marks = marks.filter((_, i) => i !== picked);
  picked = -1;
  setDirty(true);
  syncButtons();
  draw();
}

$('label').addEventListener('input', () => {
  if (picked < 0) return;
  const label = $('label').value.trim().toLowerCase();
  if (!label) return;
  marks = marks.map((m, i) => (i === picked ? { ...m, label } : m));
  setDirty(true);
  draw();
});
$('checked').addEventListener('input', () => setDirty(true));
$('remove').addEventListener('click', removePicked);
$('suggest').addEventListener('click', suggest);
$('accept-all').addEventListener('click', () => {
  marks = [...marks, ...guesses.map(({ label, x, y, w, h }) => ({ label, x, y, w, h }))];
  guesses = [];
  setDirty(true);
  syncButtons();
  draw();
});
$('hide-guesses').addEventListener('click', () => { guesses = []; syncButtons(); draw(); });
$('prev').addEventListener('click', () => index > 0 && open(index - 1));
$('next').addEventListener('click', () => index < frames.length - 1 && open(index + 1));
$('save').addEventListener('click', save);

document.addEventListener('keydown', (event) => {
  if (event.target instanceof HTMLInputElement) return;
  if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); removePicked(); }
  if (event.key === 'Escape') { picked = -1; syncButtons(); draw(); }
});
window.addEventListener('beforeunload', (event) => { if (dirty) event.preventDefault(); });

async function save() {
  const ticket = opening;
  const { name, note } = frames[index];
  const clean = marks.map(cleanMark);
  const next = { ...note, marks: clean, checked: checkedKinds($('checked').value, clean), markedAt: new Date().toISOString() };
  $('save').disabled = true;
  try {
    await writeNote(name, next);
  } catch (err) {
    say(`Not saved: ${err.message}`);
    if (ticket === opening) setDirty(true);
    return;
  }
  frames = frames.map((f) => (f.name === name ? { ...f, note: next } : f));
  renderList();
  if (ticket !== opening) return; // another frame is open now: leave its page as it is
  $('checked').value = next.checked.join(', ');
  setDirty(false);
  say(`Saved ${clean.length} marks; scored kinds: ${next.checked.join(', ') || 'none'}.`);
}

async function start() {
  try {
    frames = await listFrames();
  } catch (err) {
    say(`${err.message}. Is the lab server running (npm run lab)?`);
    return;
  }
  renderList();
  if (frames.length) await open(0); else say('No frames yet: save some with "Save frame for testing" in the Motion lab.');
  kindList().then((kinds) => {
    $('kinds').replaceChildren(...kinds.map((k) => Object.assign(document.createElement('option'), { value: k })));
  }, () => {});
  say(`${$('status').textContent} Loading the detector for suggestions…`);
  createDetector().then((d) => { detector = d; syncButtons(); say(`Detector ready (${d.model}).`); },
    (err) => say(`Suggestions not available: ${err.message}`));
}

window.labMark = { get marks() { return marks; }, get guesses() { return guesses; }, get frames() { return frames; } };
start();
