// The scoring page: runs the room scan on the marked frames, under each setting asked for, and shows
// found / missed / invented at each score cut-off, so a change is judged by numbers, not by eye.
// The last result is also on window.labScore.
import { createDetector } from '/nvr/js/lab/detector.js';
import { onlyExpected } from '/nvr/js/lab/objects.js';
import { sweep } from './scoring.js';
import { listFrames, loadPicture } from './testset-client.js';

export const CUTOFFS = Object.freeze([0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7]);
const $ = (id) => document.getElementById(id);
const say = (text) => { $('status').textContent = text; };
const pct = (v) => (v === null ? '–' : `${Math.round(v * 100)}%`);
/** Precision and recall in one number (F1), to point at a balanced cut-off. */
const balance = ({ precision: p, recall: r }) => (p && r ? (2 * p * r) / (p + r) : 0);

let detector = null;

function settingsToTry() {
  const grids = $('quarters').checked ? [1, 2] : [2];
  const lights = $('light').checked ? [false, true] : [true];
  return grids.flatMap((grid) => lights.map((evenLight) => ({ grid, evenLight })));
}

const nameOf = ({ grid, evenLight }) => `${grid === 1 ? 'Whole picture' : 'Whole + 4 quarters'}, ${evenLight ? 'light evened out' : 'light as it comes'}`;

function cell(tag, text) {
  return Object.assign(document.createElement(tag), { textContent: text });
}

function table(head, rows, bestRow = -1) {
  const t = document.createElement('table');
  const tr = document.createElement('tr');
  tr.append(...head.map((h) => cell('th', h)));
  t.append(tr);
  rows.forEach((row, i) => {
    const r = document.createElement('tr');
    if (i === bestRow) r.className = 'best';
    r.append(...row.map((v) => cell('td', String(v))));
    t.append(r);
  });
  return t;
}

function render(result) {
  const best = result.sweep.reduce((b, row, i, all) => (balance(row.overall) > balance(all[b].overall) ? i : b), 0);
  const rows = result.sweep.map(({ minScore, overall: o }) => [
    pct(minScore), o.marks, o.found, o.missed, o.invented, o.wrongKind, pct(o.precision), pct(o.recall),
  ]);
  const kinds = Object.entries(result.sweep[best].kinds).sort((a, b) => b[1].marks - a[1].marks)
    .map(([kind, k]) => [kind, k.marks, k.found, k.missed, k.invented, k.wrongKind, pct(k.precision), pct(k.recall)]);
  const box = document.createElement('section');
  box.className = 'result';
  box.append(
    cell('h2', nameOf(result.setting)),
    cell('p', `${result.frames} frames, ${(result.ms / result.frames / 1000).toFixed(1)} s a frame. Highlighted: the most balanced cut-off.`),
    table(['List from', 'Marks', 'Found', 'Missed', 'Invented', 'Wrong kind', 'Right when listed', 'Marks found'], rows, best),
    cell('p', `By kind, listed from ${pct(result.sweep[best].minScore)}:`),
    table(['Kind', 'Marks', 'Found', 'Missed', 'Invented', 'Wrong kind', 'Right when listed', 'Marks found'], kinds),
  );
  $('results').append(box);
}

async function scoreSetting(setting, marked, expected) {
  const start = performance.now();
  const frames = [];
  for (const [i, f] of marked.entries()) {
    say(`${nameOf(setting)}: frame ${i + 1} of ${marked.length}…`);
    const picture = await loadPicture(f.name);
    const { detections } = await detector.scan(picture, setting);
    frames.push({ name: f.name, marks: f.note.marks, checked: f.note.checked, answers: expected ? onlyExpected(detections) : detections });
  }
  return { setting, frames: frames.length, ms: performance.now() - start, sweep: sweep(frames, CUTOFFS), answers: frames };
}

async function run() {
  $('run').disabled = true;
  $('results').replaceChildren();
  try {
    const marked = (await listFrames()).filter((f) => Array.isArray(f.note.marks) && f.note.checked?.length);
    if (!marked.length) { say('No marked frames yet: mark some on the marking page first.'); return; }
    const results = [];
    for (const setting of settingsToTry()) {
      const result = await scoreSetting(setting, marked, $('expected').checked);
      results.push(result);
      render(result);
    }
    window.labScore = results;
    say(`Done: ${marked.length} marked frames, ${results.length} settings.`);
  } catch (err) {
    say(`Scoring stopped: ${err.message}`);
  } finally {
    $('run').disabled = false;
  }
}

$('run').addEventListener('click', run);
say('Loading the detector…');
createDetector().then((d) => {
  detector = d;
  $('run').disabled = false;
  say(`Detector ready (${d.model}). Press Score.`);
}, (err) => say(`The detector could not start: ${err.message}`));
