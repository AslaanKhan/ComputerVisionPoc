// The Motion lab panel: live pictures of the steps, the room inventory, what to draw over the camera,
// the settings, and how long each step takes on this computer.
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { COLORS } from './draw.js';
import { CHOICES, choiceKey, loadChoice } from './detector-choice.js';

export const STAGES = Object.freeze([
  { key: 'difference', title: '1 · Change', text: 'Frame differencing: white where this frame differs from the last one. A still person disappears.' },
  { key: 'foreground', title: '2 · Foreground', text: 'Background subtraction, cleaned: white where the picture differs from the learned empty scene.' },
  { key: 'flow', title: '3 · Movement', text: 'Optical flow: where each moving patch went, found by block matching, as a mouse sensor does.' },
  { key: 'background', title: '4 · Learned background', text: 'What the lab thinks the empty scene looks like. Things that stay put slowly fade into it.' },
  { key: 'still', title: '5 · Still picture', text: 'Recent frames averaged, moving parts left out, so grain fades. The last one the room inventory scanned.' },
]);

/** What can be drawn over the camera, with the colour it is drawn in. */
const LAYERS = Object.freeze([
  ['regions', 'Moving areas', COLORS.region, true],
  ['flow', 'Movement arrows', COLORS.arrow, false],
  ['tracks', 'Number moving areas', COLORS.track, false],
  ['names', 'Name moving things', COLORS.track, false],
  ['inventory', 'Room inventory', COLORS.object, false],
  ['faces', 'Find and compare faces', COLORS.face, false],
  ['people', 'Number people', COLORS.person, false],
]);

function checkbox(checked, onToggle) {
  const input = el('input', { attrs: { type: 'checkbox', ...(checked ? { checked: '' } : {}) }, on: { change: () => onToggle(input.checked) } });
  return input;
}

function slider({ label, min, max, step, value, format, onInput }) {
  const output = el('output', { className: 'mono', text: format(value) });
  const input = el('input', {
    attrs: { type: 'range', min: String(min), max: String(max), step: String(step), value: String(value), 'aria-label': label },
    on: { input: () => { output.textContent = format(Number(input.value)); onInput(Number(input.value)); } },
  });
  return el('label', { className: 'lab-range' }, [el('span', { text: label }), input, output]);
}

/**
 * The detector picker: which model and whole-picture size every lab on this page uses.
 * @param {(choice: { model: string, size: number }) => Promise<unknown>} onChoose
 */
function detectorPicker(onChoose) {
  const note = el('p', { className: 'lab-hint', attrs: { role: 'status' } });
  const select = el('select', {
    attrs: { 'aria-label': 'Object detector' },
    on: {
      change: () => {
        const choice = CHOICES.find((c) => choiceKey(c) === select.value);
        select.disabled = true;
        note.textContent = 'Loading…';
        onChoose(choice).then(
          () => { note.textContent = ''; },
          (err) => { note.textContent = `Could not switch: ${err?.message || err}`; },
        ).finally(() => { select.disabled = false; });
      },
    },
  }, CHOICES.map((c) => el('option', { text: c.label, attrs: { value: choiceKey(c) } })));
  select.value = choiceKey(loadChoice());
  return el('label', { className: 'lab-range' }, [el('span', { text: 'Detector' }), select, note]);
}

/**
 * @param {{ settings: { sensitivity: number, showScore: number, expectedOnly: boolean, evenLight: boolean,
 *   everyFrame: boolean, layers: Record<string, boolean> }, onChange: (settings: object) => void, onClose: () => void,
 *   onScan: () => void, onSave: () => void, onNameFace: (id: number, name: string) => void,
 *   onDetector?: (choice: { model: string, size: number }) => Promise<unknown> }} options
 */
export function createLabPanel({ settings, onChange, onClose, onScan, onSave, onNameFace, onDetector = async () => {} }) {
  let current = settings;
  const update = (patch) => { current = { ...current, ...patch }; onChange(current); };

  const camera = el('span', { className: 'lab-camera' });
  const status = el('p', { className: 'lab-status', attrs: { role: 'status' } });
  const stats = el('dl', { className: 'lab-stats' });
  const movingList = el('ul', { className: 'lab-inview-list' });
  const moving = el('section', { className: 'lab-inview lab-moving', attrs: { 'aria-label': 'Moving now' } }, [
    el('h3', { text: 'Moving now' }),
    movingList,
  ]);
  const faceCards = new Map(); // group id → its card, kept so typing a name is never interrupted
  const faceList = el('div', { className: 'lab-faces' });
  const faceNote = el('p', { className: 'lab-hint' });
  const facesBox = el('section', { className: 'lab-inview lab-faces-box', attrs: { 'aria-label': 'Faces' } }, [
    el('h3', { text: 'Faces' }),
    faceList,
    el('p', { className: 'lab-hint', text: 'Type a name to recognise that person from now on.' }),
    faceNote,
  ]);
  const roomList = el('ul', { className: 'lab-inview-list' });
  const roomWhen = el('p', { className: 'lab-hint' });
  const hint = el('p', { className: 'lab-hint' });
  const scanButton = el('button', { className: 'btn btn-sm', text: 'Scan now', attrs: { type: 'button' }, on: { click: () => onScan() } });
  const saveButton = el('button', {
    className: 'btn btn-sm btn-quiet', text: 'Save frame for testing', attrs: { type: 'button', hidden: '', title: 'Keeps this frame, full size, in the test-set folder on this computer' },
    on: { click: () => onSave() },
  });
  const room = el('section', { className: 'lab-inview', attrs: { 'aria-label': 'Room inventory' } }, [
    el('div', { className: 'lab-inview-head' }, [el('h3', { text: 'In the room' }), scanButton, saveButton]),
    roomList,
    roomWhen,
    hint,
  ]);
  const stages = STAGES.map((s) => {
    const canvas = el('canvas', { className: 'lab-canvas', attrs: { width: '320', height: '180', 'aria-label': s.title } });
    const ms = el('span', { className: 'lab-ms mono' });
    const node = el('figure', { className: 'lab-stage' }, [
      canvas,
      el('figcaption', {}, [el('strong', { text: s.title }), ms, el('span', { className: 'lab-stage-text', text: s.text })]),
    ]);
    return { key: s.key, canvas, ctx: canvas.getContext('2d'), ms, node, image: null };
  });

  const layerInputs = LAYERS.map(([key, label, color, dashed]) => el('label', { className: 'lab-check' }, [
    checkbox(current.layers[key], (on) => update({ layers: { ...current.layers, [key]: on } })),
    el('span', { className: `lab-swatch${dashed ? ' dashed' : ''}`, attrs: { 'aria-hidden': 'true', style: `--c: ${color}` } }),
    el('span', { text: label }),
  ]));
  const expected = el('label', { className: 'lab-check' }, [
    checkbox(current.expectedOnly, (on) => update({ expectedOnly: on })),
    el('span', { text: 'Only things expected indoors (hides animals, food, toys and other likely mistakes)' }),
  ]);
  const even = el('label', { className: 'lab-check' }, [
    checkbox(current.evenLight, (on) => update({ evenLight: on })),
    el('span', { text: 'Even out light before identifying (retina-style contrast)' }),
  ]);
  const everyNote = el('p', { className: 'lab-hint' });
  const every = el('div', {}, [
    el('label', { className: 'lab-check' }, [
      checkbox(current.everyFrame, (on) => update({ everyFrame: on })),
      el('span', { text: 'Keep every frame of each person (test)' }),
    ]),
    el('p', {
      className: 'lab-hint',
      text: 'Saves a small picture of each person on every frame (about 8–15 KB each, so roughly 10–20 MB a minute per person in view), '
        + 'with its sharpness, to judge the frames the lab picks. Stops by itself after 15 minutes. Review on the lab server\'s "Every frame" page.',
    }),
    everyNote,
  ]);

  const fold = el('button', {
    className: 'icon-btn', attrs: { type: 'button', title: 'Fold the panel', 'aria-label': 'Fold the Motion lab panel', 'aria-expanded': 'true' },
    on: { click: () => setFolded(!node.classList.contains('folded')) },
  }, [icon('caret-down', { size: 16 })]);
  function setFolded(folded) {
    node.classList.toggle('folded', folded);
    fold.setAttribute('aria-expanded', String(!folded));
    fold.title = folded ? 'Open the panel' : 'Fold the panel';
    fold.replaceChildren(icon(folded ? 'caret-up' : 'caret-down', { size: 16 }));
  }

  const node = el('aside', { className: 'lab-panel', attrs: { 'aria-label': 'Motion lab' } }, [
    el('header', { className: 'lab-head' }, [
      el('div', {}, [el('h2', { text: 'Motion lab' }), camera]),
      fold,
      el('button', {
        className: 'icon-btn', attrs: { type: 'button', title: 'Turn the Motion lab off', 'aria-label': 'Turn the Motion lab off' },
        on: { click: () => onClose() },
      }, [icon('x', { size: 16 })]),
    ]),
    status,
    moving,
    facesBox,
    room,
    el('div', { className: 'lab-stages' }, stages.map((s) => s.node)),
    el('fieldset', { className: 'lab-layers' }, [el('legend', { text: 'Draw on the camera' }), ...layerInputs]),
    detectorPicker(onDetector),
    expected,
    even,
    every,
    slider({ label: 'Sensitivity', min: 1, max: 10, step: 1, value: current.sensitivity, format: String, onInput: (v) => update({ sensitivity: v }) }),
    slider({ label: 'List from', min: 0.2, max: 0.8, step: 0.05, value: current.showScore, format: (v) => `${Math.round(v * 100)}%`, onInput: (v) => update({ showScore: v }) }),
    stats,
  ]);
  document.body.append(node);

  const stageOf = (key) => stages.find((x) => x.key === key);

  return Object.freeze({
    setCamera: (name) => { camera.textContent = name || ''; },
    setStatus: (text) => { if (status.textContent !== text) status.textContent = text; },
    /** A stage's canvas, sized to the analysed frame, with an ImageData made once per size. */
    stage(key, width, height) {
      const s = stageOf(key);
      if (s.canvas.width !== width || s.canvas.height !== height || !s.image) {
        s.canvas.width = width; s.canvas.height = height;
        s.image = s.ctx.createImageData(width, height);
      }
      return s;
    },
    setStageTime: (key, ms) => { stageOf(key).ms.textContent = ms; },
    clearStage: (key) => { const s = stageOf(key); s.ctx.clearRect(0, 0, s.canvas.width, s.canvas.height); },
    /** @param {Array<[string, string]>} rows */
    setStats: (rows) => stats.replaceChildren(...rows.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })])),
    setHint: (text) => { if (hint.textContent !== text) hint.textContent = text; },
    /** How the every-frame test is going (empty when off). */
    setEveryFrame: (text) => { if (everyNote.textContent !== text) everyNote.textContent = text; },
    /**
     * The room inventory: a line per kind, and when it was scanned.
     * @param {string[] | null} lines null: no scan yet (or identification not available)
     * @param {string} when e.g. "Scanned 12 s ago in 0.6 s; next in 18 s."
     */
    setRoom(lines, when) {
      const text = lines ? (lines.length ? lines : ['Nothing identified.']) : ['Not scanned yet.'];
      if (roomList.textContent !== text.join('')) roomList.replaceChildren(...text.map((line) => el('li', { text: line })));
      if (roomWhen.textContent !== when) roomWhen.textContent = when;
    },
    /** The named moving things; null hides the section (naming off). */
    setMoving(lines) {
      moving.hidden = !lines;
      if (!lines) return;
      const text = lines.length ? lines : ['Nothing moving.'];
      if (movingList.textContent !== text.join('')) movingList.replaceChildren(...text.map((line) => el('li', { text: line })));
    },
    /**
     * The face groups seen this session, most recent first, or (when there are none) a note saying
     * why: face finding off, still loading, or what the looks found so far.
     * @param {{ groups: Array<{ id: number, label: string, name: string, seen: number, lastAt: number, largestPx: number }>,
     *   thumbs: Map<number, { bitmap: ImageBitmap }>, now: number, note: string, saving: string }} faces
     */
    setFaces({ groups, thumbs, now, note, saving }) {
      if (faceNote.textContent !== saving) faceNote.textContent = saving;
      const ids = new Set(groups.map((g) => g.id));
      for (const [id, card] of faceCards) {
        if (!ids.has(id)) { card.node.remove(); faceCards.delete(id); }
      }
      if (!groups.length) {
        if (faceList.textContent !== note) faceList.textContent = note;
        return;
      }
      if (!faceCards.size) faceList.textContent = '';
      for (const g of groups) {
        let card = faceCards.get(g.id);
        if (!card) {
          const canvas = el('canvas', { className: 'lab-face-thumb', attrs: { width: '56', height: '56', 'aria-hidden': 'true' } });
          const title = el('strong');
          const info = el('span', { className: 'lab-face-info' });
          const input = el('input', {
            className: 'lab-face-name', attrs: { type: 'text', placeholder: 'Name…', 'aria-label': `Name for ${g.label}`, maxlength: '40', value: g.name },
            on: { change: () => onNameFace(g.id, input.value) },
          });
          card = { node: el('div', { className: 'lab-face' }, [canvas, el('div', {}, [title, info, input])]), canvas, title, info, drawn: null };
          faceCards.set(g.id, card);
          faceList.prepend(card.node);
        }
        card.title.textContent = g.name ? `${g.name} (${g.label})` : g.label;
        card.info.textContent = `seen ${g.seen}× · ${Math.max(0, Math.round((now - g.lastAt) / 1000))} s ago · up to ${g.largestPx} px`;
        const thumb = thumbs.get(g.id)?.bitmap;
        if (thumb && card.drawn !== thumb) {
          card.canvas.getContext('2d').drawImage(thumb, 0, 0, 56, 56);
          card.drawn = thumb;
        }
      }
    },
    setScanning: (busy, canScan) => {
      scanButton.disabled = busy || !canScan;
      scanButton.textContent = busy ? 'Scanning…' : 'Scan now';
    },
    setSaveAvailable: (available) => { saveButton.hidden = !available; },
    setSaving: (busy) => { saveButton.disabled = busy; },
    destroy: () => node.remove(),
  });
}
