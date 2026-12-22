/**
 * The audit viewer's rules and words, pure for tests (spec §12.3, §13).
 */

const DAY_MS = 86_400_000;
export const EXPORT_MAX_DAYS = 31;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const partsOf = (day) => day.split('-').map(Number);

/** Local midnight of a "YYYY-MM-DD" day, as ms, or NaN. @param {string} day */
const dayStart = (day) => (DATE.test(day ?? '') ? new Date(`${day}T00:00:00`).getTime() : NaN);

/** Local midnight after a "YYYY-MM-DD" day, as ms, or NaN: the day may have 23 or 25 hours. @param {string} day */
const dayEnd = (day) => {
  if (!DATE.test(day ?? '')) return NaN;
  const [y, m, d] = partsOf(day);
  return new Date(y, m - 1, d + 1).getTime();
};

/** The calendar day number of a "YYYY-MM-DD" day (whole days, whatever the clock changes did), or NaN. */
const dayNumber = (day) => {
  if (!DATE.test(day ?? '')) return NaN;
  const [y, m, d] = partsOf(day);
  return Date.UTC(y, m - 1, d) / DAY_MS;
};

/**
 * The filters as query parameters: the days become a from–to range of times (the "to" day is
 * included); empty filters are left out.
 * @param {{ from?: string, to?: string, actor?: string, action?: string, resource?: string }} f
 * @returns {Record<string, string>}
 */
export function auditQuery(f) {
  const from = dayStart(f.from);
  const to = dayEnd(f.to);
  return Object.fromEntries(Object.entries({
    from: Number.isFinite(from) ? new Date(from).toISOString() : '',
    to: Number.isFinite(to) ? new Date(to).toISOString() : '',
    actor: (f.actor ?? '').trim(),
    action: (f.action ?? '').trim(),
    resource: (f.resource ?? '').trim(),
  }).filter(([, v]) => v));
}

/**
 * The range a CSV export asks for: both days are needed, in order, at most 31 days.
 * @param {{ from?: string, to?: string }} f
 * @returns {{ from: string, to: string } | { error: string }}
 */
export function exportRange(f) {
  const from = dayNumber(f.from);
  const to = dayNumber(f.to);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return { error: 'Pick a From and a To day to download.' };
  if (to < from) return { error: 'The To day is before the From day.' };
  // Calendar days: a range across a clock change is not an hour longer or shorter here.
  if (to - from + 1 > EXPORT_MAX_DAYS) return { error: `A download covers at most ${EXPORT_MAX_DAYS} days. Pick a shorter range.` };
  const q = auditQuery(f);
  return { from: q.from, to: q.to };
}

/** Whether a row was done by platform staff (support or impersonation). @param {{ kind?: string }} actor */
export const isSupportActor = (actor) => actor?.kind === 'staff' || actor?.kind === 'impersonation';

/** @param {{ kind?: string, label?: string }} actor */
export function actorText(actor) {
  if (actor?.label) return actor.label;
  return { system: 'The system', guest: 'A guest link', apiKey: 'An API key', api_key: 'An API key' }[actor?.kind] ?? 'Someone';
}

/** @param {{ type?: string, id?: string, name?: string }|string|null} resource */
export function resourceText(resource) {
  if (!resource) return '—';
  if (typeof resource === 'string') return resource;
  return resource.name || [resource.type, resource.id].filter(Boolean).join(' ') || '—';
}

/** "22 Dec, 10:00:05". @param {string} iso */
export function auditTime(iso) {
  const at = Date.parse(iso ?? '');
  if (!Number.isFinite(at)) return '';
  return new Date(at).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/**
 * A row's details as label/value pairs for the expanded view; nested values are shown as JSON.
 * @param {{ ip?: string, details?: Record<string, unknown>|null, resource?: unknown, outcome?: string }} item
 * @returns {[string, string][]}
 */
export function detailRows(item) {
  const extra = item.details && typeof item.details === 'object' ? Object.entries(item.details) : [];
  return [
    ['Result', item.outcome === 'failure' ? 'Refused or failed' : 'Done'],
    ['From address', item.ip ?? ''],
    ['On', resourceText(item.resource)],
    ...extra.map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]),
  ].filter(([, v]) => v !== '' && v !== undefined);
}
