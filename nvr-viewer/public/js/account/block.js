/** One titled block of the account page, in the Settings page's style (.home-block). */
import { el } from '../dom.js';
import { uniqueId } from '../dialog-helpers.js';

/**
 * @param {{ title: string, lead?: string, children: (Node|null)[], head?: (Node|null)[], className?: string }} opts
 *   head: buttons at the right of the title
 * @returns {HTMLElement}
 */
export function accountBlock({ title, lead, children, head = [], className = '' }) {
  const titleId = uniqueId('account-block');
  return el('section', { className: `home-block account-block ${className}`.trim(), attrs: { 'aria-labelledby': titleId } }, [
    el('div', { className: 'home-block-head' }, [el('h2', { text: title, attrs: { id: titleId } }), ...head]),
    lead ? el('p', { className: 'muted account-lead', text: lead }) : null,
    ...children,
  ]);
}

/** A small "label: value" line. @param {string} label @param {string|Node} value */
export const factLine = (label, value) => el('p', { className: 'account-fact' }, [
  el('span', { className: 'muted', text: `${label}: ` }),
  typeof value === 'string' ? el('strong', { text: value }) : value,
]);
