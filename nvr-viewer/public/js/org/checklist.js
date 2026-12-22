/**
 * A list of checkboxes in a fieldset (group members, the groups of an invitation). Long lists scroll
 * inside the fieldset so the dialog's buttons stay in view.
 */
import { el } from '../dom.js';
import { uniqueId } from '../dialog-helpers.js';

/**
 * @param {{ legend: string, items: { value: string, label: string, hint?: string }[],
 *   selected?: Iterable<string>, empty?: string }} opts
 * @returns {{ node: HTMLElement, values: () => string[], boxOf: (value: string) => HTMLInputElement|null }}
 */
export function checklist({ legend, items, selected = [], empty = 'Nothing to choose from.' }) {
  const chosen = new Set(selected);
  const boxes = items.map((item) => {
    const id = uniqueId('org-check');
    const box = el('input', { attrs: { type: 'checkbox', id, value: item.value } });
    box.value = item.value;
    box.checked = chosen.has(item.value);
    const text = el('span', { className: 'org-check-text' }, [
      el('span', { text: item.label }),
      item.hint ? el('span', { className: 'muted org-check-hint', text: item.hint }) : null,
    ]);
    return { box, row: el('label', { className: 'check org-check', attrs: { for: id } }, [box, text]) };
  });
  const list = boxes.length
    ? el('div', { className: 'org-checklist' }, boxes.map((b) => b.row))
    : el('p', { className: 'muted', text: empty });
  return {
    node: el('fieldset', { className: 'org-checkset' }, [el('legend', { text: legend }), list]),
    values: () => boxes.filter((b) => b.box.checked).map((b) => b.box.value),
    boxOf: (value) => boxes.find((b) => b.box.value === value)?.box ?? null,
  };
}
