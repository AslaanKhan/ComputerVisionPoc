// The findings page: the faces and people the motion lab saved on this computer, and a timeline of
// what it saw. Names, merges and forgetting go straight to /lab-findings/ on the lab server.
import { createPersonView } from './findings-person.js';
import { diskSize, pictureStrip } from './page-kit.js';
import { initWatchPanel } from './watch-panel.js';

const API = '/lab-findings';
const PAGE = 100;
const $ = (id) => document.getElementById(id);

let groups = [];
let people = [];
let nextOffset = null;

/** An element with attributes/properties and children (text or elements); never parses HTML. */
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

async function call(method, path, body) {
  const res = await fetch(`${API}/${path}`, {
    method, cache: 'no-store',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.success) throw new Error(json?.error ?? `The lab server answered ${res.status}`);
  return json.data;
}

const say = (text) => { $('message').textContent = text; };

function ago(ms) {
  const minutes = Math.round((Date.now() - ms) / 60000);
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  if (minutes < 60) return rtf.format(-minutes, 'minute');
  if (minutes < 48 * 60) return rtf.format(-Math.round(minutes / 60), 'hour');
  return rtf.format(-Math.round(minutes / 1440), 'day');
}

const when = (ms) => new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const cameraNames = (list) => [...new Set(list.map((c) => c.name || c.key))].join(', ');

function picture(src, alt, className = 'face') {
  return src ? el('img', { src, alt, className, loading: 'lazy' }) : el('div', { className: `${className} empty`, textContent: 'No picture' });
}

const view = createPersonView({
  dialog: $('person-view'),
  pickerDialog: $('picker'),
  directory: () => ({ people, groups }),
  onChanged: () => load(),
  say: (text) => say(text),
});

/** The card's picture as a button that opens the person view, and a plain button saying so. */
function opener(src, alt, who, name) {
  const pic = el('button', { type: 'button', className: 'face-open', title: `See all pictures and clothes of ${name}` }, picture(src, alt));
  pic.addEventListener('click', () => view.open(who));
  const text = el('button', { type: 'button', textContent: 'Pictures and clothes' });
  text.addEventListener('click', () => view.open(who));
  return [pic, text];
}

/** Runs a change, reports failure in the status line, and reloads the page's data on success. */
async function act(work, done) {
  try {
    await work();
    say(done);
    await load();
  } catch (err) {
    say(`That did not work: ${err.message}`);
  }
}

function nameForm(current, label, onSave) {
  const input = el('input', { type: 'text', value: current ?? '', placeholder: 'Type a name', maxLength: 60 });
  input.setAttribute('aria-label', label);
  const form = el('form', {}, input, el('button', { type: 'submit', textContent: 'Save name' }));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (name) onSave(name);
  });
  return form;
}

function joinForm(group) {
  if (!people.length) return null;
  const select = el('select', {}, el('option', { value: '', textContent: 'Same person as…' }),
    ...people.map((p) => el('option', { value: String(p.id), textContent: p.name })));
  select.setAttribute('aria-label', `Say ${group.label} is the same person as`);
  const form = el('form', {}, select, el('button', { type: 'submit', textContent: 'Join' }));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!select.value) return;
    const person = people.find((p) => String(p.id) === select.value);
    act(() => call('PUT', `groups/${group.id}`, { personId: Number(select.value) }), `${group.label} is now ${person?.name}.`);
  });
  return form;
}

function forgetGroupButton(group, text = 'Forget this face') {
  const button = el('button', { type: 'button', className: 'danger', textContent: text });
  button.addEventListener('click', () => {
    if (!confirm(`Forget ${group.name ? `this face of ${group.name}` : group.label}? Its pictures are deleted for good.`)) return;
    act(() => call('DELETE', `groups/${group.id}`), `${group.label} forgotten.`);
  });
  return button;
}

function timelineButton(text, filter) {
  const button = el('button', { type: 'button', textContent: text });
  button.addEventListener('click', () => {
    $('person').value = filter.person ?? '';
    $('group').value = filter.group ?? '';
    loadTimeline();
    $('timeline-title').scrollIntoView({ behavior: 'smooth' });
  });
  return button;
}

function faceCard(group) {
  const meta = `${plural(group.samples, 'picture')} · ${cameraNames(group.cameras) || 'no camera'} · last seen ${ago(group.lastSeenAt)}`;
  const [pic, open] = opener(group.bestThumb, `Profile picture of ${group.label}`, { kind: 'group', id: group.id }, group.label);
  return el('article', { className: 'card' },
    pic,
    el('h3', { textContent: group.label }),
    el('p', { className: 'meta', textContent: meta }),
    el('div', { className: 'actions' }, open),
    nameForm('', `Who is ${group.label}?`, (name) => act(() => call('PUT', `groups/${group.id}`, { name }), `${group.label} is now ${name}.`)),
    joinForm(group),
    el('div', { className: 'actions' }, timelineButton('Show on timeline', { group: group.id }), forgetGroupButton(group)));
}

function personFace(group) {
  const detach = el('button', { type: 'button', textContent: 'Not this person' });
  detach.addEventListener('click', () => act(() => call('PUT', `groups/${group.id}`, { personId: null }), `${group.label} no longer has a name.`));
  return el('li', {},
    group.bestThumb ? el('img', { src: group.bestThumb, alt: '', loading: 'lazy' }) : el('span', { className: 'face-dot' }),
    el('span', { textContent: `${group.label} · ${plural(group.samples, 'picture')} · ${ago(group.lastSeenAt)}` }),
    el('div', { className: 'actions' }, detach, forgetGroupButton(group, 'Forget')));
}

function personCard(person) {
  const mine = groups.filter((g) => g.personId === person.id);
  const pictures = mine.reduce((n, g) => n + g.samples, 0);
  const lastSeen = Math.max(...mine.map((g) => g.lastSeenAt));
  const meta = `${plural(mine.length, 'face')} · ${plural(pictures, 'picture')} · ${cameraNames(mine.flatMap((g) => g.cameras)) || 'no camera'}`
    + (mine.length ? ` · last seen ${ago(lastSeen)}` : '');
  const forget = el('button', { type: 'button', className: 'danger', textContent: 'Forget this person' });
  forget.addEventListener('click', () => {
    if (!confirm(`Forget ${person.name} completely? Their faces, pictures and timeline rows are deleted for good.`)) return;
    act(() => call('DELETE', `people/${person.id}`), `${person.name} forgotten.`);
  });
  const [pic, open] = opener(person.coverThumb, `Profile picture of ${person.name}`, { kind: 'person', id: person.id }, person.name);
  return el('article', { className: 'card named' },
    pic,
    el('h3', { textContent: person.name }),
    el('p', { className: 'meta', textContent: meta }),
    el('div', { className: 'actions' }, open),
    nameForm(person.name, `Change the name of ${person.name}`, (name) => act(() => call('PUT', `people/${person.id}`, { name }), `Renamed to ${name}.`)),
    el('ul', { className: 'faces', ariaLabel: `Faces of ${person.name}` }, ...mine.map(personFace)),
    el('div', { className: 'actions' }, timelineButton('Show on timeline', { person: String(person.id) }), forget));
}

function renderCards() {
  const unnamed = groups.filter((g) => g.personId === null);
  $('people').replaceChildren(...people.map(personCard), ...unnamed.map(faceCard));
  $('no-people').hidden = groups.length > 0 || people.length > 0;
}

function fillSelect(select, first, options) {
  const keep = select.value;
  select.replaceChildren(el('option', { value: '', textContent: first }), ...options.map(([value, text]) => el('option', { value, textContent: text })));
  select.value = options.some(([value]) => value === keep) ? keep : '';
}

function renderFilters(cameras) {
  fillSelect($('camera'), 'All cameras', cameras.map((c) => [c.key, c.name || c.key]));
  fillSelect($('person'), 'Everyone', people.map((p) => [String(p.id), p.name]));
  fillSelect($('group'), 'All faces', groups.map((g) => [g.id, g.name ? `${g.label} (${g.name})` : g.label]));
}

function renderStats(s) {
  const oldest = s.oldest ? `, oldest from ${when(s.oldest)}` : '';
  const kept = s.keptForever ? 'kept with no time limit' : `kept for ${plural(s.retentionDays, 'day')}`;
  $('stats').textContent = `${plural(s.people, 'person', 'people')}, ${plural(s.groups, 'face')}, ${plural(s.faces, 'face picture')}, `
    + `${plural(s.sightings, 'sighting')} · ${diskSize(s.bytes)} on disk · ${kept}${oldest}.`;
  $('disk-note').hidden = !s.large;
  $('disk-note').textContent = s.large
    ? `The findings now use ${diskSize(s.bytes)} (more than ${diskSize(s.largeBytes)}). Nothing is deleted on its own; `
      + 'if the disk gets full, forget people or faces you no longer need. Recorded video is separate and still rolls over.' : '';
}

function timelineQuery(offset) {
  const q = new URLSearchParams({ limit: String(PAGE), offset: String(offset) });
  for (const key of ['camera', 'person', 'group']) if ($(key).value) q.set(key, $(key).value);
  if ($('day').value) {
    const start = new Date(`${$('day').value}T00:00:00`).getTime();
    q.set('from', String(start));
    q.set('to', String(start + 24 * 60 * 60 * 1000 - 1));
  }
  return q;
}

function timelineRow(item) {
  const span = item.kind === 'sighting' && item.lastAt - item.firstAt >= 1000
    ? `${when(item.firstAt)} – ${new Date(item.lastAt).toLocaleTimeString()}` : when(item.at);
  const what = item.kind === 'face' ? 'Face' : item.label;
  const who = item.personName ?? item.groupLabel ?? '—';
  const pic = item.thumb
    ? el('a', { href: item.thumb, target: '_blank', rel: 'noopener' }, el('img', { src: item.thumb, alt: `${what} on ${item.cameraName ?? item.camera}`, loading: 'lazy' }))
    : el('span', { className: 'note', textContent: 'none' });
  return el('tr', {},
    el('td', { className: 'mono', textContent: span }),
    el('td', { textContent: item.cameraName ?? item.camera }),
    el('td', { textContent: what }),
    el('td', {}, pic, item.kind === 'sighting' ? pictureStrip(item.pictures, what) : null),
    el('td', { textContent: who }));
}

async function loadTimeline(append = false) {
  try {
    const page = await call('GET', `timeline?${timelineQuery(append ? nextOffset : 0)}`);
    const rows = page.items.map(timelineRow);
    if (append) $('rows').append(...rows);
    else $('rows').replaceChildren(...rows);
    nextOffset = page.nextOffset;
    $('more').hidden = nextOffset === null;
    $('timeline-note').textContent = $('rows').children.length ? 'Newest first.' : 'Nothing seen for this choice.';
  } catch (err) {
    $('timeline-note').textContent = `Could not load the timeline: ${err.message}`;
  }
}

async function load() {
  try {
    const [g, p, s] = await Promise.all([call('GET', 'groups?embeddings=0'), call('GET', 'people'), call('GET', 'stats')]);
    groups = g;
    people = p;
    renderStats(s);
    renderCards();
    renderFilters(s.cameras);
    await loadTimeline();
  } catch (err) {
    say(`Could not reach the findings on the lab server: ${err.message}`);
  }
}

for (const id of ['day', 'camera', 'person', 'group']) $(id).addEventListener('change', () => loadTimeline());
$('filters').addEventListener('submit', (e) => e.preventDefault());
$('clear').addEventListener('click', () => {
  $('filters').reset();
  loadTimeline();
});
$('more').addEventListener('click', () => loadTimeline(true));
$('reload').addEventListener('click', () => load());
load();
initWatchPanel();
