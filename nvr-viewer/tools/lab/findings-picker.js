// "Move to…" and "Same person as…" on the Findings page: a dialog listing people and faces with their
// profile pictures, one button each, so it works with the keyboard (Tab, Enter, Escape to cancel).
import { el } from './page-kit.js';

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const block = (title, items) => el('section', {}, el('h3', { textContent: title }),
  items.length ? el('div', { className: 'pick-list' }, ...items) : el('p', { className: 'note', textContent: 'None.' }));

function option(thumb, title, detail, onPick) {
  const button = el('button', { type: 'button', className: 'pick' },
    thumb ? el('img', { src: thumb, alt: '', loading: 'lazy' }) : el('span', { className: 'pick-empty', textContent: '?', ariaHidden: 'true' }),
    el('span', {}, el('strong', { textContent: title }), el('small', { textContent: detail })));
  button.addEventListener('click', onPick);
  return button;
}

/**
 * @param {HTMLDialogElement} dialog
 * @returns {{ pick: (options: { title: string, mode: 'group' | 'merge', people: object[], groups: object[],
 *   exclude?: { personId?: number | null, groupId?: string | null }, allowNew?: boolean }) => Promise<object | null> }}
 *   resolves to { kind: 'group', group } | { kind: 'person', person } | { kind: 'new' }, or null when cancelled
 */
export function createPicker(dialog) {
  let settle = null;
  dialog.addEventListener('close', () => { settle?.(null); settle = null; });

  const choose = (value) => () => {
    const done = settle;
    settle = null;
    dialog.close();
    done?.(value);
  };

  const groupOption = (g) => option(g.bestThumb, g.name ? `${g.name} · ${g.label}` : g.label,
    plural(g.samples, 'picture'), choose({ kind: 'group', group: g }));

  /** Group targets: each person's faces under their name, then faces with no name yet. */
  function groupList(people, groups, exclude) {
    const usable = groups.filter((g) => g.id !== exclude.groupId);
    const named = people.map((p) => [p, usable.filter((g) => g.personId === p.id)]).filter(([, list]) => list.length);
    return [
      ...named.map(([p, list]) => block(p.name, list.map(groupOption))),
      block('Faces with no name yet', usable.filter((g) => g.personId === null).map(groupOption)),
    ];
  }

  /** Merge targets: whole people, then faces with no name yet. */
  function mergeList(people, groups, exclude) {
    const others = people.filter((p) => p.id !== exclude.personId);
    const unnamed = groups.filter((g) => g.personId === null && g.id !== exclude.groupId);
    return [
      block('People', others.map((p) => option(p.coverThumb, p.name, plural(p.groups, 'face'), choose({ kind: 'person', person: p })))),
      block('Faces with no name yet', unnamed.map(groupOption)),
    ];
  }

  function pick({ title, mode, people, groups, exclude = {}, allowNew = false }) {
    settle?.(null);
    const cancel = el('button', { type: 'button', textContent: 'Cancel' });
    cancel.addEventListener('click', choose(null));
    const fresh = allowNew ? option(null, 'A new face of its own', 'This picture is someone not listed here', choose({ kind: 'new' })) : null;
    dialog.replaceChildren(
      el('div', { className: 'dialog-head' }, el('h2', { id: 'picker-title', textContent: title }), cancel),
      ...(fresh ? [el('div', { className: 'pick-list' }, fresh)] : []),
      ...(mode === 'merge' ? mergeList(people, groups, exclude) : groupList(people, groups, exclude)),
    );
    dialog.setAttribute('aria-labelledby', 'picker-title');
    return new Promise((resolve) => {
      settle = resolve;
      dialog.showModal();
    });
  }

  return Object.freeze({ pick });
}
