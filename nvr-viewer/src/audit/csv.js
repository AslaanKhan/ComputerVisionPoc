// CSV for the audit export (RFC 4180, CRLF line ends). A cell a spreadsheet would run as a formula
// (starting with = + - @, a tab or a carriage return) is prefixed with an apostrophe. Pure.

export const CSV_HEADER = Object.freeze(['at', 'actor_kind', 'actor_label', 'action', 'outcome', 'resource_type',
  'resource_id', 'ip', 'request_id', 'details']);

const FORMULA = /^[=+\-@\t\r]/;
const NEEDS_QUOTES = /[",\r\n']/;

/** @param {unknown} value @returns {string} */
export function csvCell(value) {
  if (value === null || value === undefined) return '';
  let s = value instanceof Date ? value.toISOString() : typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (FORMULA.test(s)) s = `'${s}`;
  return NEEDS_QUOTES.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

/** @param {readonly unknown[]} cells @returns {string} */
export const csvLine = (cells) => `${cells.map(csvCell).join(',')}\r\n`;

/** An audit row (query.js columns) as CSV cells, in CSV_HEADER order. */
export function csvRow(row) {
  const details = row.details && Object.keys(row.details).length > 0 ? row.details : null;
  return [row.at, row.actor_kind, row.actor_label, row.action, row.outcome, row.resource_type, row.resource_id,
    row.ip, row.request_id, details];
}
