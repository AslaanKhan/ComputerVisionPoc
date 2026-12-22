// The "Tours" window: make a new tour, or change or delete one. A tour is a name, how long each
// screen stays, and the views and recorders it shows, in order.
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { ALL_VIEW_ID } from '../wall.js';
import { refusalText } from '../form-issues.js';
import { DEFAULT_TOUR_SECS, MAX_TOUR_STEPS, MAX_TOURS, TOUR_SECS, kioskLink, stepLabel, tourIdFor } from './tour-model.js';

/**
 * @typedef {import('./tour-model.js').Tour} Tour
 * @typedef {import('./tour-model.js').TourStep} TourStep
 */

const NEW = '';
const stepKey = (s) => `${s.kind}:${s.id}`;

/**
 * Everything a tour can show: "All cameras", each saved view, each recorder's cameras.
 * @param {{ views: { id: string, name: string }[], nvrs: { id: string, name: string }[] }} ctx
 * @returns {{ step: TourStep, label: string }[]}
 */
export function stepChoices({ views, nvrs }) {
  return [
    { step: { kind: 'view', id: ALL_VIEW_ID }, label: 'All cameras' },
    ...views.map((v) => ({ step: { kind: 'view', id: v.id }, label: `View: ${v.name}` })),
    ...nvrs.map((n) => ({ step: { kind: 'recorder', id: n.id }, label: `All cameras of ${n.name}` })),
  ];
}

/**
 * The tour list after saving `draft` (new or changed). Pure, for tests.
 * @param {Tour[]} tours @param {{ id: string, name: string, secs: number, skipOffline: boolean, steps: TourStep[] }} draft
 * @returns {{ tours?: Tour[], id?: string, error?: string }}
 */
export function withSavedTour(tours, draft) {
  const name = draft.name.trim();
  if (!name) return { error: 'Give the tour a name.' };
  if (!draft.steps.length) return { error: 'Add at least one view or recorder to show.' };
  if (!draft.id && tours.length >= MAX_TOURS) return { error: `You can keep up to ${MAX_TOURS} tours. Delete one first.` };
  const id = draft.id || tourIdFor(name);
  const tour = { id, name: name.slice(0, 40), secs: draft.secs, skipOffline: draft.skipOffline, steps: draft.steps.slice(0, MAX_TOUR_STEPS) };
  const next = draft.id ? tours.map((t) => (t.id === id ? tour : t)) : [...tours, tour];
  return { tours: next, id };
}

/** What the tour window calls each field, by a refused field's name (§12.9 details.issues paths). */
const TOUR_PARTS = Object.freeze({ name: 'Name', secs: 'Show each screen for', skipOffline: 'Skip cameras that are offline', steps: 'What to show' });

/**
 * Why a tour couldn't be saved: the server's message and what it refused, a step by its place and name.
 * Pure, for tests.
 * @param {unknown} err @param {{ index: number, steps: TourStep[], ctx: { views: object[], nvrs: object[] } }} draft
 *   index: the tour's place in the list sent; steps: its steps as sent
 * @returns {string}
 */
export function tourSaveError(err, { index, steps, ctx }) {
  return refusalText(err, (path) => {
    const [, at, part, j] = path;
    if (Number(at) !== index) return null;
    if (part === 'steps' && /^\d+$/.test(j ?? '') && steps[Number(j)]) {
      const label = stepLabel(steps[Number(j)], ctx);
      return `Step ${Number(j) + 1} (${label ? `“${label}”` : 'a deleted view or recorder'})`;
    }
    return TOUR_PARTS[part] ?? null;
  });
}

/**
 * Opens the Tours window.
 * @param {{ tours: Tour[], ctx: { views: object[], nvrs: object[] }, startId?: string,
 *   save: (tours: Tour[]) => Promise<void>, start: (id: string) => void, location?: Location }} opts
 */
export function openTourEditor({ tours, ctx, startId = NEW, save, start, location = window.location }) {
  const choices = stepChoices(ctx);
  let draft = null;
  const dialog = el('dialog', { className: 'confirm-dialog tour-editor', attrs: { 'aria-labelledby': 'tour-editor-title' } });
  const error = el('p', { className: 'field-error', attrs: { role: 'alert' } });
  const pick = el('select', { attrs: { id: 'tour-pick' } });
  const name = el('input', { attrs: { id: 'tour-name', maxlength: '40', autocomplete: 'off' } });
  const secs = el('select', { attrs: { id: 'tour-secs' } }, TOUR_SECS.map((s) => el('option', { text: `${s} seconds`, attrs: { value: String(s) } })));
  const skip = el('input', { attrs: { id: 'tour-skip', type: 'checkbox' } });
  const list = el('ol', { className: 'tour-steps' });
  const add = el('select', { attrs: { id: 'tour-add', 'aria-label': 'Add a view or recorder' } });
  const link = el('div', { className: 'tour-link' });
  const remove = el('button', { className: 'btn btn-danger', text: 'Delete tour', attrs: { type: 'button' }, on: { click: () => removeTour() } });

  const tourOf = (id) => tours.find((t) => t.id === id) ?? null;
  const blank = () => ({ id: NEW, name: '', secs: DEFAULT_TOUR_SECS, skipOffline: true, steps: [] });

  function load(id) {
    const t = tourOf(id);
    draft = t ? { ...t, steps: [...t.steps] } : blank();
    pick.replaceChildren(el('option', { text: 'New tour', attrs: { value: NEW } }), ...tours.map((x) => el('option', { text: x.name, attrs: { value: x.id } })));
    pick.value = draft.id;
    name.value = draft.name;
    secs.value = String(TOUR_SECS.includes(draft.secs) ? draft.secs : DEFAULT_TOUR_SECS);
    skip.checked = draft.skipOffline;
    remove.hidden = !t;
    error.textContent = '';
    renderSteps();
    renderLink();
  }

  function move(i, delta) {
    const j = i + delta;
    if (j < 0 || j >= draft.steps.length) return;
    const steps = [...draft.steps];
    [steps[i], steps[j]] = [steps[j], steps[i]];
    draft = { ...draft, steps };
    renderSteps();
  }

  function renderSteps() {
    const iconBtn = (name_, title, handler, disabled = false) => el('button', {
      className: 'icon-btn', attrs: { type: 'button', title, 'aria-label': title, disabled: disabled ? '' : undefined }, on: { click: handler },
    }, [icon(name_, { size: 14 })]);
    list.replaceChildren(...draft.steps.map((step, i) => {
      const label = stepLabel(step, ctx) ?? 'Deleted view or recorder (skipped)';
      return el('li', {}, [
        el('span', { text: label }),
        iconBtn('caret-up', `Move “${label}” up`, () => move(i, -1), i === 0),
        iconBtn('caret-down', `Move “${label}” down`, () => move(i, 1), i === draft.steps.length - 1),
        iconBtn('x', `Take “${label}” out of the tour`, () => { draft = { ...draft, steps: draft.steps.filter((_, k) => k !== i) }; renderSteps(); }),
      ]);
    }));
    if (!draft.steps.length) list.append(el('li', { className: 'tour-steps-empty', text: 'Nothing yet. Add a view or a recorder below.' }));
    const used = new Set(draft.steps.map(stepKey));
    add.replaceChildren(el('option', { text: 'Add to the tour…', attrs: { value: '' } }),
      ...choices.filter((c) => !used.has(stepKey(c.step))).map((c) => el('option', { text: c.label, attrs: { value: stepKey(c.step) } })));
    add.disabled = draft.steps.length >= MAX_TOUR_STEPS;
  }

  function renderLink() {
    if (!draft.id) { link.replaceChildren(el('small', { text: 'After saving, this window shows a link that opens the tour full screen, for a screen on the wall.' })); return; }
    const url = kioskLink(location, draft.id);
    const input = el('input', { attrs: { readonly: '', value: url, 'aria-label': 'Link that opens this tour full screen' } });
    link.replaceChildren(el('label', { text: 'Link for a wall screen (opens this tour full screen)' }), el('div', { className: 'tour-link-row' }, [
      input,
      el('button', {
        className: 'btn btn-sm', text: 'Copy', attrs: { type: 'button' },
        on: { click: (e) => { navigator.clipboard?.writeText(url).then(() => { e.target.textContent = 'Copied'; }, () => input.select()); } },
      }),
    ]));
  }

  async function commit(andStart) {
    const result = withSavedTour(tours, { ...draft, name: name.value, secs: Number(secs.value), skipOffline: skip.checked });
    if (result.error) { error.textContent = result.error; return; }
    try {
      await save(result.tours);
    } catch (err) {
      const index = result.tours.findIndex((t) => t.id === result.id);
      error.textContent = `The tour was not saved: ${tourSaveError(err, { index, steps: result.tours[index]?.steps ?? [], ctx })}`;
      return;
    }
    dialog.close();
    if (andStart) start(result.id);
  }

  async function removeTour() {
    if (!draft.id) return;
    try {
      await save(tours.filter((t) => t.id !== draft.id));
      dialog.close();
    } catch (err) {
      error.textContent = `The tour was not deleted: ${err.message}`;
    }
  }

  pick.addEventListener('change', () => load(pick.value));
  add.addEventListener('change', () => {
    const choice = choices.find((c) => stepKey(c.step) === add.value);
    if (choice) { draft = { ...draft, steps: [...draft.steps, choice.step] }; renderSteps(); add.focus(); }
  });
  const field = (id, label, control, hint) => el('div', { className: 'field' }, [el('label', { text: label, attrs: { for: id } }), control, hint ? el('small', { text: hint }) : null]);
  dialog.append(el('form', { className: 'dialog-body', attrs: { method: 'dialog', novalidate: '' }, on: { submit: (e) => { e.preventDefault(); commit(true); } } }, [
    el('div', { className: 'dialog-head' }, [
      el('h2', { text: 'Tours', attrs: { id: 'tour-editor-title' } }),
      el('button', { className: 'icon-btn', attrs: { type: 'button', title: 'Close', 'aria-label': 'Close' }, on: { click: () => dialog.close() } }, [icon('x')]),
    ]),
    el('p', { className: 'confirm-text', text: 'A tour shows your views and recorders one after another, on a timer. It waits while you look at or use the wall.' }),
    tours.length ? field('tour-pick', 'Tour', pick) : null,
    field('tour-name', 'Name', name),
    field('tour-secs', 'Show each screen for', secs),
    el('div', { className: 'field' }, [el('span', { className: 'field-label', text: 'What to show, in this order' }), list, add]),
    el('label', { className: 'check' }, [skip, el('span', { text: 'Skip cameras that are offline' })]),
    link,
    error,
    el('div', { className: 'dialog-actions' }, [
      remove,
      el('span', { className: 'spacer' }),
      el('button', { className: 'btn btn-quiet', text: 'Cancel', attrs: { type: 'button' }, on: { click: () => dialog.close() } }),
      el('button', { className: 'btn', text: 'Save', attrs: { type: 'button' }, on: { click: () => commit(false) } }),
      el('button', { className: 'btn btn-primary', text: 'Save and start', attrs: { type: 'submit' } }),
    ]),
  ]));
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  load(startId);
  dialog.showModal();
  name.focus();
}
