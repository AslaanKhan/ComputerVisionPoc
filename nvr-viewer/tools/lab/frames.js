// Every frame page: the "keep every frame of each person" test sessions. For a session: how sharp the
// frames the lab picked were compared with every frame it had of that person (per kind of pick, and
// the old way of picking next to the new one), its people, and one person's frames sharpest first
// with the picks marked. A session can be deleted (its pictures go with it).
import { callJson, clockTime, diskSize, el } from './page-kit.js';

const API = '/lab-findings/frames/';
const KINDS = Object.freeze([
  ['face', 'Face reads (sharpest recent frame)', 'new'],
  ['face-now', 'Face reads, old way (the frame at that moment)', 'old'],
  ['picture', 'Sighting pictures (best 3–5)', 'new'],
  ['picture-old', 'Sighting picture, old way (best look)', 'old'],
  ['look', 'Frames a look used', 'old'],
]);
const LABEL = Object.fromEntries(KINDS.map(([k, label]) => [k, label]));
const SHORT = Object.freeze({ face: 'face', 'face-now': 'face (old)', picture: 'picture', 'picture-old': 'picture (old)', look: 'look' });

const $ = (id) => document.getElementById(id);
const percent = (share) => (share === null || share === undefined ? '–' : `${Math.round(share * 100)}%`);
const dateTime = (ms) => `${new Date(ms).toLocaleDateString()} ${clockTime(ms)}`;
let current = null;

function minutesOf(s) {
  const end = s.stoppedAt ?? Math.min(Date.now(), s.endsAt);
  return Math.max(1 / 60, (end - s.startedAt) / 60000);
}

const sessionState = (s) => (s.stoppedAt ? (s.stopReason === 'time' ? 'ended after its time' : 'stopped') : 'running');

async function loadSessions() {
  try {
    const list = await callJson('GET', `${API}sessions`);
    const bytes = list.reduce((n, s) => n + s.bytes, 0);
    $('sessions-note').textContent = list.length ? `${list.length} session${list.length === 1 ? '' : 's'}, ${diskSize(bytes)} on disk` : 'No test sessions yet.';
    $('sessions').replaceChildren(...list.map((s) => el('li', {}, el('button', {
      type: 'button', ariaCurrent: String(s.id === current), onclick: () => openSession(s.id),
    }, `${s.cameraName || s.camera} · ${dateTime(s.startedAt)}`,
    el('small', { textContent: `${s.source}, ${sessionState(s)} · ${s.people ?? 0} people, ${s.crops} frames, ${diskSize(s.bytes)} (${diskSize(s.bytes / minutesOf(s))} a minute)` })))));
  } catch (err) {
    $('sessions-note').textContent = `Could not load the sessions: ${err.message}`;
  }
}

/** The average "sharper than" of some kinds of pick together (weighted by how many picks). */
function sharperThan(summary, kinds) {
  const parts = kinds.map((k) => summary[k]).filter(Boolean);
  const picks = parts.reduce((n, p) => n + p.picks, 0);
  return picks ? parts.reduce((n, p) => n + p.avgSharperThan * p.picks, 0) / picks : null;
}

function summaryTable(summary) {
  const rows = KINDS.filter(([k]) => summary[k]).map(([k]) => {
    const s = summary[k];
    return el('tr', {}, el('td', { textContent: LABEL[k] }), el('td', { textContent: String(s.picks) }), el('td', { textContent: s.avgRank.toFixed(1) }),
      el('td', { textContent: percent(s.avgSharperThan) }), el('td', { textContent: percent(s.topShare) }));
  });
  if (!rows.length) return el('p', { className: 'note', textContent: 'No picks were saved in this session (the lab picks while it looks at people and faces).' });
  return el('table', {},
    el('thead', {}, el('tr', {}, ...['Pick', 'Picks', 'Average rank', 'Sharper than', 'In the sharpest 10%'].map((t) => el('th', { scope: 'col', textContent: t })))),
    el('tbody', {}, ...rows));
}

/** One line per comparison of the new way of picking with the old one. */
function headline(summary) {
  const line = (what, kind, oldKind, extra = '') => {
    const now = sharperThan(summary, [kind]);
    if (now === null) return null;
    const old = sharperThan(summary, [oldKind]);
    return el('p', { className: 'headline', textContent: `${what} were sharper than ${percent(now)} of that person's frames`
      + `${old === null ? '' : ` (the old way: ${percent(old)})`}.${extra}` });
  };
  const lines = [
    line('Face reads', 'face', 'face-now'),
    line('Sighting pictures', 'picture', 'picture-old', ' The old way kept one picture per sighting, the new one keeps 3–5 spread over time, so its average includes the 2nd–5th best.'),
  ].filter(Boolean);
  return lines.length ? el('div', {}, ...lines) : el('p', { className: 'note', textContent: 'Nothing picked yet.' });
}

async function openSession(id) {
  current = id;
  loadSessions();
  const box = $('session');
  box.replaceChildren(el('p', { className: 'note', textContent: 'Loading…' }));
  try {
    const s = await callJson('GET', `${API}sessions/${id}`);
    const people = el('ul', { className: 'people' }, ...s.people.map((p) => el('li', {}, el('button', {
      type: 'button', onclick: (e) => openPerson(s.id, p.trackId, e.currentTarget),
    }, el('img', { src: p.best, alt: `Person ${p.trackId}, sharpest frame`, loading: 'lazy' }),
    el('span', { textContent: `#${p.trackId} · ${p.frames} frames` })))));
    box.replaceChildren(
      el('div', { className: 'row' },
        el('strong', { textContent: `${s.cameraName || s.camera} · ${dateTime(s.startedAt)}` }),
        el('span', { className: 'note', textContent: `${sessionState(s)} · ${s.crops} frames, ${diskSize(s.bytes)}, ${s.dropped} dropped` }),
        el('button', { type: 'button', className: 'danger', textContent: 'Delete this test session', onclick: () => removeSession(s) })),
      headline(s.summary),
      summaryTable(s.summary),
      el('h2', { textContent: 'People' }),
      s.people.length ? people : el('p', { className: 'note', textContent: 'No frames saved.' }),
      el('div', { id: 'person' }),
    );
  } catch (err) {
    box.replaceChildren(el('p', { className: 'note', textContent: `Could not load the session: ${err.message}` }));
  }
}

function frameItem(f) {
  const tags = f.picked.map((k) => el('span', { className: `tag${k.endsWith('-old') || k === 'face-now' || k === 'look' ? ' old' : ''}`, textContent: SHORT[k] ?? k }));
  const standing = f.standing ? ` · sharper than ${percent(f.standing.sharperThan)}` : '';
  return el('li', { className: f.picked.length ? 'picked' : '' },
    el('img', { src: f.url, alt: `${f.picked.length ? 'Picked frame' : 'Frame'}, sharpness ${f.sharpness.toFixed(1)}`, loading: 'lazy' }),
    el('span', { textContent: `${f.sharpness.toFixed(1)} · ${clockTime(f.at)}${standing}` }),
    tags.length ? el('span', { className: 'tags' }, ...tags) : null);
}

async function openPerson(sessionId, trackId, button) {
  for (const b of document.querySelectorAll('.people button')) b.ariaCurrent = String(b === button);
  const box = $('person');
  box.replaceChildren(el('p', { className: 'note', textContent: 'Loading…' }));
  try {
    const t = await callJson('GET', `${API}sessions/${sessionId}/tracks/${trackId}`);
    box.replaceChildren(
      el('h2', { textContent: `Person #${trackId}: ${t.frames.length} frames, sharpest first` }),
      summaryTable(t.summary),
      el('ul', { className: 'strip' }, ...t.frames.map(frameItem)),
    );
  } catch (err) {
    box.replaceChildren(el('p', { className: 'note', textContent: `Could not load this person: ${err.message}` }));
  }
}

async function removeSession(s) {
  const what = `${s.crops} frames (${diskSize(s.bytes)}) of ${s.cameraName || s.camera}`;
  if (!window.confirm(`Delete this test session and its ${what}? This cannot be undone.`)) return;
  try {
    await callJson('DELETE', `${API}sessions/${s.id}`);
    current = null;
    $('session').replaceChildren(el('p', { className: 'note', textContent: 'Deleted.' }));
    loadSessions();
  } catch (err) {
    window.alert(`Could not delete it: ${err.message}`);
  }
}

loadSessions();
const asked = Number(new URLSearchParams(location.search).get('session'));
if (asked > 0) openSession(asked);
