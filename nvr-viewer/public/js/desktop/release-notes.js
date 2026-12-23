// What changed in the app's versions, as a list: each version with its lines, security fixes first and marked.
import { el } from '../dom.js';
import { icon } from '../icons.js';

export const KIND_WORDS = Object.freeze({ security: 'Security', new: 'New', better: 'Improved', fixed: 'Fixed' });
const ORDER = Object.keys(KIND_WORDS);

const dayText = (date) => (date ? new Date(`${date}T12:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' }) : '');

/** @param {readonly { version: string, date?: string|null, items: readonly { kind: string, text: string }[] }[]} notes */
export function notesList(notes) {
  return el('div', { className: 'app-notes' }, notes.map((n) => el('section', {}, [
    el('h4', {}, [el('span', { text: `Version ${n.version}` }), el('span', { className: 'muted', text: dayText(n.date) })]),
    el('ul', {}, [...n.items].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind)).map((i) => el('li', {}, [
      el('span', { className: `app-note-kind is-${i.kind}`, text: KIND_WORDS[i.kind] ?? '' }), el('span', { text: i.text }),
    ]))),
  ])));
}

/**
 * After an update: a small bar that says so once, with what is new behind a button.
 * @param {{ version: string, notes: any[], hasSecurityFix: boolean }|null} news
 * @param {{ onSeen: () => void, onOpen: (notes: HTMLElement, version: string) => void, doc?: Document }} deps
 */
export function showUpdatedBar(news, { onSeen, onOpen, doc = document }) {
  if (!news || doc.querySelector('.app-updated')) return null;
  const close = () => { bar.remove(); onSeen(); };
  const bar = el('div', { className: 'app-updated', attrs: { role: 'status' } }, [
    icon('check-circle', { size: 18 }),
    el('span', { text: `Updated to version ${news.version}.${news.hasSecurityFix ? ' It includes a security fix.' : ''}` }),
    el('button', { className: 'btn btn-sm', text: 'What\'s new', attrs: { type: 'button' }, on: { click: () => { close(); onOpen(notesList(news.notes), news.version); } } }),
    el('button', { className: 'icon-btn', attrs: { type: 'button', 'aria-label': 'Close', title: 'Close' }, on: { click: close } }, [icon('x')]),
  ]);
  doc.body.append(bar);
  return bar;
}
