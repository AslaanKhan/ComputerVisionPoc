/**
 * A time-zone picker: a select of the zones the browser knows, or a text field where it can't list
 * them. Used by the account page (one's own zone) and the sites page (a site's zone).
 */
import { el } from './dom.js';
import { field } from './auth/form-kit.js';

const zones = () => {
  try { return Intl.supportedValuesOf('timeZone'); } catch { return []; }
};

/** The browser's own zone, for a new form. @returns {string} */
export const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * @param {string} current the zone to show selected
 * @param {string} id the select's id (unique on the page)
 * @returns {{ node: HTMLElement, input: HTMLSelectElement|HTMLInputElement }}
 */
export function timeZoneField(current, id) {
  const known = zones();
  if (!known.length) {
    const text = field({ label: 'Time zone', name: 'timezone', autocomplete: 'off', attrs: { maxlength: '64' } });
    text.input.value = current ?? '';
    return text;
  }
  // Browsers list some zones by an older name (Asia/Calcutta for Asia/Kolkata): keep the saved one choosable.
  const list = current && !known.includes(current) ? [current, ...known] : known;
  const input = el('select', { attrs: { id, name: 'timezone' } }, list.map((z) => el('option', { text: z.replace(/_/g, ' '), attrs: { value: z } })));
  input.value = current;
  return { node: el('div', { className: 'field' }, [el('label', { text: 'Time zone', attrs: { for: id } }), input]), input };
}
