/**
 * Form fields the console's feature dialogs share: a reason (kept in the audit log), a limit (a
 * number, or unlimited) and an optional end date for an override.
 */
import { el } from '../dom.js';
import { field } from '../auth/form-kit.js';
import { uniqueId } from '../dialog-helpers.js';

const REASON_MIN = 3;
const LIMIT_MAX = 1_000_000_000;

/** The longest reason each route takes: 300 for most, 500 for the kill switch and removing staff (spec §12.4). */
export const REASON_MAX = 300;
export const LONG_REASON_MAX = 500;

/** @param {number} [max] the route's longest reason @returns {{ node: HTMLElement, input: HTMLInputElement }} */
export function reasonField(max = REASON_MAX) {
  return field({ label: 'Reason (kept in the audit log)', name: 'reason', autocomplete: 'off', attrs: { required: '', minlength: String(REASON_MIN), maxlength: String(max) } });
}

/** The reason's text, or an error to show in the dialog. */
export function readReason(reason) {
  const text = String(reason.input.value ?? '').trim();
  if (text.length < REASON_MIN) throw new Error('Give a reason of a few words.');
  return text;
}

const LIMIT_LABELS = Object.freeze({ gb: 'Limit (GB)', days: 'Limit (days)', minutes: 'Limit (minutes)' });

function numberField(feature, current) {
  const number = field({ label: LIMIT_LABELS[feature.unit] ?? 'Limit', name: 'limit', type: 'number', autocomplete: 'off', attrs: { min: '0', step: '1', inputmode: 'numeric' } });
  number.input.value = current === null || current === undefined ? '' : String(current);
  return number;
}

function readNumber(number, otherwise) {
  const n = Number(String(number.input.value ?? '').trim());
  if (!Number.isInteger(n) || n < 0 || n > LIMIT_MAX) throw new Error(`Type a whole number, 0 or more, or ${otherwise}.`);
  return n;
}

/**
 * A plan's limit (review item 15): a whole number, No limit, or Off (none allowed, the switch itself off).
 * `value()` gives the number or null (unlimited), or throws; `isOff()` says Off was chosen.
 * @param {{ name: string, unit?: string|null }} feature
 * @param {{ enabled?: boolean, limit?: number|null }} current  the plan's value: enabled false is Off
 */
export function limitChoice(feature, current) {
  const off = current?.enabled === false;
  const now = off ? 'off' : current?.limit === null || current?.limit === undefined ? 'none' : 'number';
  const number = numberField(feature, off ? null : current?.limit ?? null);
  const group = uniqueId('plat-limit');
  const radio = (value, label) => {
    const id = uniqueId('plat-limit-choice');
    const input = el('input', { attrs: { type: 'radio', name: group, id, value } });
    input.value = value;
    input.checked = value === now;
    input.addEventListener('change', () => { number.input.disabled = !choices[0].input.checked; });
    return { input, node: el('label', { className: 'check', attrs: { for: id } }, [input, el('span', { text: label })]) };
  };
  const choices = [radio('number', 'A number'), radio('none', 'No limit'), radio('off', 'Off (none allowed)')];
  number.input.disabled = now !== 'number';
  const chosen = () => choices.find((c) => c.input.checked)?.input.value ?? 'number';
  return {
    nodes: [el('fieldset', { className: 'org-checkset' }, [el('legend', { text: 'The limit' }), ...choices.map((c) => c.node)]), number.node],
    isOff: () => chosen() === 'off',
    value: () => (chosen() === 'none' ? null : readNumber(number, 'choose No limit or Off')),
  };
}

/**
 * A limit: a whole number, or "No limit". `value()` gives the number or null (unlimited), or throws.
 * @param {{ name: string, unit?: string|null }} feature @param {number|null} current
 */
export function limitFields(feature, current) {
  const number = numberField(feature, current);
  const id = uniqueId('plat-unlimited');
  const unlimited = el('input', { attrs: { type: 'checkbox', id } });
  unlimited.checked = current === null;
  number.input.disabled = unlimited.checked;
  unlimited.addEventListener('change', () => { number.input.disabled = unlimited.checked; });
  return {
    nodes: [number.node, el('label', { className: 'check', attrs: { for: id } }, [unlimited, el('span', { text: 'No limit' })])],
    value: () => (unlimited.checked ? null : readNumber(number, 'tick No limit')),
  };
}

/**
 * An optional last day for an override. `value()` gives an ISO time at the end of that day (UTC), or
 * null; a day in the past is refused.
 */
export function untilField(now = Date.now) {
  // data-field: the server's name for it, so its refusal (§12.9 details.issues) goes under it.
  const until = field({ label: 'Until (optional)', name: 'until', type: 'date', autocomplete: 'off', attrs: { 'data-field': 'expiresAt' } });
  return {
    node: until.node,
    value: () => {
      const text = String(until.input.value ?? '').trim();
      if (!text) return null;
      const end = Date.parse(`${text}T23:59:59Z`);
      if (!Number.isFinite(end)) throw new Error('Pick a date, or leave it empty for no end.');
      if (end <= now()) throw new Error('Pick a date that hasn\'t passed.');
      return new Date(end).toISOString();
    },
  };
}
