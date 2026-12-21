// The person view on the Findings page: every face picture of a person (or of one unnamed face),
// sorted by angle, with remove / move / profile-picture actions; what they wore, day by day, with a
// "same outfit as" hint; and "this is the same person as…". Opens in a dialog (Escape closes it).
import { callJson, el, pictureStrip } from './page-kit.js';
import { createPicker } from './findings-picker.js';
import { outfitDays, SAME_OUTFIT_AT } from '/nvr/js/lab/outfit.js';

const API = '/lab-findings';
const ANGLE_ORDER = ['front', 'left', 'right', 'up', 'down', 'unknown'];
const ANGLE_TITLES = Object.freeze({
  front: 'Facing the camera', left: 'Turned to their left', right: 'Turned to their right', up: 'Looking up',
  down: 'Looking down, or seen from above', unknown: 'Angle not known (saved before angles were measured)',
});
const COVERED = ['front', 'left', 'right'];
const SIGHTINGS_PER_DAY = 8;
const PARTS = [['upper', 'Top'], ['lower', 'Bottom'], ['shoes', 'Shoes']];

const call = (method, path, body) => callJson(method, `${API}/${path}`, body);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const time = (ms) => new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
const dateTime = (ms) => new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const pad = (n) => String(n).padStart(2, '0');
const dayOf = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const dayTitle = (key) => new Date(`${key}T12:00:00`).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const rgbText = ([r, g, b]) => `rgb(${r}, ${g}, ${b})`;

/** A button; `key` lets focus come back to the same button after the view is drawn again. */
function button(text, onClick, className = '', key = '') {
  const b = el('button', { type: 'button', textContent: text, className });
  if (key) b.dataset.key = key;
  b.addEventListener('click', onClick);
  return b;
}

function swatches(colors) {
  const parts = PARTS.filter(([key]) => Array.isArray(colors?.[key]) && colors[key].length);
  if (!parts.length) return el('p', { className: 'note', textContent: 'No clothing colours saved.' });
  return el('div', { className: 'swatches' }, ...parts.map(([key, title]) => el('span', { className: 'swatch-row' },
    el('span', { className: 'swatch-label', textContent: title }),
    ...colors[key].map((c) => {
      const chip = el('span', { className: 'swatch', title: `${title}: ${rgbText(c.rgb)}, ${Math.round(c.share * 100)}% of it` });
      chip.style.backgroundColor = rgbText(c.rgb);
      chip.setAttribute('role', 'img');
      chip.setAttribute('aria-label', `${title} colour ${Math.round(c.share * 100)}%`);
      return chip;
    }))));
}

/**
 * @param {{ dialog: HTMLDialogElement, pickerDialog: HTMLDialogElement,
 *   directory: () => { people: object[], groups: object[] }, onChanged: () => Promise<void>, say: (text: string) => void }} options
 */
export function createPersonView({ dialog, pickerDialog, directory, onChanged, say }) {
  const picker = createPicker(pickerDialog);
  let subject = null; // { kind: 'person' | 'group', id }
  let data = null;
  const status = el('p', { className: 'status' });
  status.setAttribute('role', 'status');
  status.tabIndex = -1;
  const tell = (text) => { status.textContent = text; };

  /** After drawing again: focus the same button as before, else the status line (so the keyboard stays in the view). */
  function refocus(key) {
    const again = key ? dialog.querySelector(`button[data-key="${key}"]`) : null;
    if (again) again.focus();
    else if (dialog.open) status.focus();
  }

  /** Runs a change, then reloads this view and the page behind it. */
  async function act(work, done) {
    const key = document.activeElement?.dataset?.key ?? '';
    try {
      const next = await work(); // { kind, id } when the view should now show someone else
      if (next?.kind === 'person' || next?.kind === 'group') subject = { kind: next.kind, id: next.id };
      await onChanged();
      await reload();
      tell(done);
    } catch (err) {
      tell(`That did not work: ${err.message}`);
    }
    refocus(key);
  }

  async function reload() {
    try {
      data = await call('GET', `gallery/${subject.kind}/${encodeURIComponent(subject.id)}`);
      render();
    } catch (err) {
      if (/No such/.test(err.message)) {
        dialog.close();
        say('That person or face is no longer saved.');
        return;
      }
      tell(`Could not load: ${err.message}`);
    }
  }

  const title = () => (data.kind === 'person' ? data.name : data.name ? `${data.name} · ${data.label}` : data.label);

  function setCover(sample) {
    const path = data.kind === 'person' ? `people/${data.id}` : `groups/${data.id}`;
    act(() => call('PUT', path, { coverSampleId: sample.id }), 'Profile picture chosen.');
  }

  function removeSample(sample) {
    const last = data.samples.filter((s) => s.groupId === sample.groupId).length === 1
      ? ` It is the last picture of ${sample.groupLabel}, so that face is forgotten too.` : '';
    if (!confirm(`Delete this face picture for good?${last}`)) return;
    act(() => call('DELETE', `samples/${sample.id}`), 'Picture deleted.');
  }

  async function moveSample(sample) {
    const { people, groups } = directory();
    const target = await picker.pick({ title: 'Move this face picture to…', mode: 'group', people, groups, exclude: { groupId: sample.groupId }, allowNew: true });
    if (!target) return;
    const groupId = target.kind === 'new' ? null : target.group.id;
    const where = target.kind === 'new' ? 'a new face of its own' : (target.group.name ?? target.group.label);
    act(() => call('PUT', `samples/${sample.id}`, { groupId }), `Picture moved to ${where}.`);
  }

  function sampleFigure(sample) {
    const isCover = sample.id === data.coverSampleId;
    const facts = [
      `${sample.cameraName ?? sample.camera} · ${dateTime(sample.seenAt)}`,
      `${sample.sizePx} px wide${sample.similarity === null ? '' : ` · ${Math.round(sample.similarity * 100)}% like the rest of ${sample.groupLabel}`}`,
    ];
    return el('figure', { className: `sample${isCover ? ' cover' : ''}` },
      sample.thumb ? el('img', { src: sample.thumb, alt: `Face picture from ${facts[0]}`, loading: 'lazy' }) : el('div', { className: 'face empty', textContent: 'No picture' }),
      el('figcaption', {}, ...facts.map((t) => el('span', { textContent: t })),
        isCover ? el('strong', { textContent: 'Profile picture' }) : null,
        sample.byHand ? el('span', { className: 'note', textContent: 'Placed by hand' }) : null),
      el('div', { className: 'actions' },
        isCover ? null : button('Use as profile picture', () => setCover(sample), '', `s${sample.id}-cover`),
        button('Move to…', () => moveSample(sample), '', `s${sample.id}-move`),
        button('Delete', () => removeSample(sample), 'danger', `s${sample.id}-delete`)));
  }

  function anglesSection() {
    const covered = el('p', { className: 'angles' }, 'Angles covered: ',
      ...COVERED.map((a) => el('span', { className: data.angles[a] ? 'yes' : 'no', textContent: `${a} ${data.angles[a] ? '✓' : '✗'} ` },
        el('span', { className: 'sr-only', textContent: data.angles[a] ? '(have pictures) ' : '(none yet) ' }))));
    const groups = ANGLE_ORDER.filter((a) => data.angles[a]).map((a) => el('section', { className: 'angle' },
      el('h4', { textContent: `${ANGLE_TITLES[a]} · ${plural(data.angles[a], 'picture')}` }),
      el('div', { className: 'samples' }, ...data.samples.filter((s) => (s.yaw ?? 'unknown') === a).map(sampleFigure))));
    return el('section', { ariaLabel: 'Face pictures' }, el('h3', { textContent: `Face pictures (${data.samples.length})` }),
      el('p', { className: 'note', textContent: 'Every saved picture of this face. Delete ones that are someone else, or move them to the right person. Pictures from more angles help the lab recognise them.' }),
      covered, ...groups);
  }

  async function moveSighting(s) {
    const { people, groups } = directory();
    const target = await picker.pick({ title: 'Whose sighting is this?', mode: 'group', people, groups, exclude: { groupId: s.groupId } });
    if (!target || target.kind !== 'group') return;
    act(() => call('PUT', `sightings/${s.id}`, { faceGroupId: target.group.id }), `Sighting moved to ${target.group.name ?? target.group.label}.`);
  }

  function sightingFigure(s) {
    const span = `${time(s.firstAt)}–${time(s.lastAt)} · ${s.cameraName ?? s.camera}`;
    return el('figure', { className: 'sighting' },
      s.thumb ? el('a', { href: s.thumb, target: '_blank', rel: 'noopener' }, el('img', { src: s.thumb, alt: `Full picture, ${span}`, loading: 'lazy' }))
        : el('div', { className: 'body empty', textContent: 'No picture' }),
      pictureStrip(s.pictures, 'Picture'),
      el('figcaption', {}, el('span', { textContent: span }), swatches(s.colors)),
      el('div', { className: 'actions' },
        button('Not this person', () => act(() => call('PUT', `sightings/${s.id}`, { faceGroupId: null }), 'Sighting taken off this person.'), '', `t${s.id}-none`),
        button('Move to…', () => moveSighting(s), '', `t${s.id}-move`),
        button('Delete', () => {
          if (confirm('Delete this sighting and its picture for good?')) act(() => call('DELETE', `sightings/${s.id}`), 'Sighting deleted.');
        }, 'danger', `t${s.id}-delete`)));
  }

  function sameOutfitNote(day) {
    if (!day.sameAs) return null;
    return el('p', { className: 'outfit-match', textContent: `Looks like the same outfit as on ${dayTitle(day.sameAs.day)}: the main top and bottom colours differ by ${day.sameAs.distance} `
      + `(below ${SAME_OUTFIT_AT} counts as the same). Camera light changes colours, so take it as a hint.` });
  }

  function daySection(day) {
    const list = el('div', { className: 'sightings' }, ...day.sightings.slice(0, SIGHTINGS_PER_DAY).map(sightingFigure));
    const more = day.sightings.length > SIGHTINGS_PER_DAY
      ? button(`Show all ${day.sightings.length}`, (e) => { list.replaceChildren(...day.sightings.map(sightingFigure)); e.target.remove(); }) : null;
    return el('section', { className: 'day' },
      el('h4', { textContent: dayTitle(day.day) }),
      el('p', { className: 'meta', textContent: `Seen ${time(day.firstAt)}–${time(day.lastAt)} on ${day.cameras.join(', ')} · ${plural(day.sightings.length, 'sighting')}` }),
      day.outfit ? el('div', { className: 'outfit' }, el('span', { className: 'note', textContent: 'Outfit of the day:' }),
        swatches({ upper: [{ rgb: day.outfit.upper, share: 1 }], lower: [{ rgb: day.outfit.lower, share: 1 }] })) : null,
      sameOutfitNote(day), list, more);
  }

  function clothesSection() {
    const days = outfitDays(data.sightings, dayOf);
    return el('section', { ariaLabel: 'Clothes by day' }, el('h3', { textContent: 'Clothes by day' }),
      el('p', { className: 'note', textContent: days.length
        ? 'Each time the lab followed this person, with a full picture and the colours of their top, bottom and shoes.'
        : 'No sightings linked to this face yet.' }),
      data.moreSightings ? el('p', { className: 'note', textContent: `Showing the newest ${data.sightings.length} sightings.` }) : null,
      ...days.map(daySection));
  }

  async function merge() {
    const { people, groups } = directory();
    const target = await picker.pick({ title: `${title()} is the same person as…`, mode: 'merge', people, groups,
      exclude: { personId: data.kind === 'person' ? data.id : null, groupId: data.kind === 'group' ? data.id : null } });
    if (!target) return;
    if (target.kind === 'person') return mergeIntoPerson(target.person);
    if (data.personId !== null) {
      return act(() => call('PUT', `groups/${target.group.id}`, { personId: data.personId }), `${target.group.label} is now ${data.name}.`);
    }
    const name = prompt(`Neither has a name yet. Type the person's name for ${data.label} and ${target.group.label}:`)?.trim();
    if (!name) return;
    act(async () => {
      const made = await call('PUT', `groups/${data.id}`, { name });
      await call('PUT', `groups/${target.group.id}`, { name });
      return { kind: 'person', id: made.personId };
    }, `Both faces are now ${name}.`);
  }

  function mergeIntoPerson(person) {
    if (data.kind === 'person') {
      if (!confirm(`Join ${data.name} into ${person.name}? All of ${data.name}'s faces and sightings become ${person.name}'s.`)) return;
      act(async () => { await call('PUT', `people/${data.id}`, { name: person.name }); return { kind: 'person', id: person.id }; },
        `${data.name} joined into ${person.name}.`);
      return;
    }
    act(async () => { await call('PUT', `groups/${data.id}`, { personId: person.id }); return { kind: 'person', id: person.id }; },
      `${data.label} is now ${person.name}.`);
  }

  function render() {
    const close = button('Close', () => dialog.close());
    const pictures = data.kind === 'person' ? `${plural(data.groups.length, 'face')} · ` : '';
    dialog.replaceChildren(
      el('div', { className: 'dialog-head' },
        data.coverThumb ? el('img', { src: data.coverThumb, alt: '', className: 'head-face' }) : null,
        el('div', {}, el('h2', { id: 'person-title', textContent: title() }),
          el('p', { className: 'meta', textContent: `${pictures}${plural(data.samples.length, 'face picture')} · ${plural(data.sightings.length, 'sighting')}` })),
        close),
      status,
      el('div', { className: 'row' }, button('This is the same person as…', merge, '', 'merge')),
      anglesSection(),
      clothesSection());
    dialog.setAttribute('aria-labelledby', 'person-title');
  }

  /** Opens the view for { kind: 'person', id } or { kind: 'group', id }. */
  async function open(who) {
    subject = who;
    tell('');
    dialog.replaceChildren(el('p', { className: 'note', textContent: 'Loading…' }));
    if (!dialog.open) dialog.showModal();
    await reload();
  }

  return Object.freeze({ open });
}
