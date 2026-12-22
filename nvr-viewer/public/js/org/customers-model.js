/**
 * Words and rows for an integrator's Customers page (spec §6.4, §12.9 "An integrator's customers"):
 * the customer list (GET /api/orgs/:org/children, with usage) joined with the fleet's health
 * (GET /api/orgs/:org/fleet). Pure, for tests.
 */
import { lastSeenText } from '../account/account-model.js';

/**
 * @typedef {{ recorders: number, online: number|null, offline: number|null, cameras: number, lastSeenAt: string|null }} Health
 * @typedef {{ org: { id: string, name: string, slug?: string, kind?: string, plan?: string, status?: string },
 *   usage: { recorders?: number, cameras?: number, members?: number }|null, health: Health|null, healthKnown: boolean }} CustomerRow
 *   health: null when the customer's plan has no recorder health; healthKnown: false when the fleet wasn't read
 */

/**
 * One row per customer: the list's org and usage, with the fleet's health where it was read.
 * A customer only the fleet knows of (made since the list was read) is kept too.
 * @param {{ org: object, usage?: object }[]} children @param {{ items?: { org: object, recorders: number, health: Health|null }[] }|null} fleet
 * @returns {CustomerRow[]}
 */
export function customerRows(children, fleet) {
  const byId = new Map((fleet?.items ?? []).map((i) => [i.org?.id, i]));
  const rows = children.filter((c) => c?.org?.id).map((c) => {
    const f = byId.get(c.org.id);
    byId.delete(c.org.id);
    return { org: c.org, usage: c.usage ?? null, health: f?.health ?? null, healthKnown: Boolean(fleet) };
  });
  const extra = [...byId.values()].map((f) => ({ org: f.org, usage: { recorders: f.recorders }, health: f.health ?? null, healthKnown: true }));
  return [...rows, ...extra].sort((a, b) => String(a.org.name).localeCompare(String(b.org.name)));
}

/**
 * The health of one customer in words, with the dot's state class.
 * @param {CustomerRow} row
 * @returns {{ text: string, state: 'online'|'offline'|'warn'|'unknown' }}
 */
export function healthWords(row) {
  if (row.org.status && row.org.status !== 'active') return { text: row.org.status === 'suspended' ? 'Suspended' : 'Being deleted', state: 'warn' };
  if (!row.healthKnown) return { text: '—', state: 'unknown' };
  const h = row.health;
  if (!h) return { text: 'Health isn\'t in their plan', state: 'unknown' };
  if (!h.recorders) return { text: 'No recorders yet', state: 'unknown' };
  if (h.online === null || h.offline === null) return { text: 'Not known right now', state: 'unknown' };
  if (h.offline === 0) return { text: h.recorders === 1 ? 'Online' : `All ${h.recorders} online`, state: 'online' };
  if (h.online === 0) return { text: h.recorders === 1 ? 'Offline' : `All ${h.recorders} offline`, state: 'offline' };
  return { text: `${h.offline} of ${h.recorders} offline`, state: 'offline' };
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** "2 recorders · 9 cameras · 3 members" from what is known. @param {CustomerRow} row */
export function usageWords(row) {
  const recorders = row.health?.recorders ?? row.usage?.recorders;
  const cameras = row.health?.cameras ?? row.usage?.cameras;
  const members = row.usage?.members;
  return [
    Number.isFinite(recorders) ? plural(recorders, 'recorder', 'recorders') : null,
    Number.isFinite(cameras) ? plural(cameras, 'camera', 'cameras') : null,
    Number.isFinite(members) ? plural(members, 'member', 'members') : null,
  ].filter(Boolean).join(' · ');
}

/** "Cameras last seen 5 minutes ago", or '' when unknown. @param {CustomerRow} row @param {number} [now] */
export function lastSeenWords(row, now = Date.now()) {
  const when = row.health?.lastSeenAt ? lastSeenText(row.health.lastSeenAt, now) : '';
  return when ? `Cameras last seen ${when.toLowerCase()}` : '';
}

/**
 * The fleet's totals as label/value pairs; a total the server couldn't count (null) reads "—".
 * @param {{ orgs: number, recorders: number, online: number|null, offline: number|null, cameras: number|null }} totals
 * @returns {{ label: string, value: string, state?: string }[]}
 */
export function totalsWords(totals) {
  const n = (v) => (Number.isFinite(v) ? String(v) : '—');
  return [
    { label: 'Customers', value: n(totals?.orgs) },
    { label: 'Recorders', value: n(totals?.recorders) },
    { label: 'Online', value: n(totals?.online), state: 'online' },
    { label: 'Offline', value: n(totals?.offline), state: totals?.offline ? 'offline' : undefined },
    { label: 'Cameras', value: n(totals?.cameras) },
  ];
}

/**
 * Whether one more customer fits the plan: limit.customerOrgs from the capability document, counted
 * against the list (the document has no count of customers).
 * @param {object|null} doc @param {number} count
 * @returns {{ full: boolean, max: number|null }}
 */
export function customerRoom(doc, count) {
  const max = doc?.limits?.['limit.customerOrgs']?.max;
  if (max === undefined || max === null) return { full: false, max: null };
  return { full: count >= max, max };
}

/** Plain words for a failed read of the list or the fleet. @param {{ code?: string, message?: string }} err */
export function customersError(err) {
  if (err?.code === 'NOT_AN_INTEGRATOR') return 'Only an integrator has customer organisations.';
  if (err?.code === 'NOT_IN_PLAN') return 'Customer organisations are not in your plan.';
  return err?.message || 'The customers couldn\'t be read. Try again.';
}

const amount = (v) => (v === null || v === undefined ? 'no limit' : String(v));

/**
 * A plan the integrator may not give, in words (POST …/children 409 ABOVE_PARENT, details.limits
 * [{key, name, plan, yours}]): each limit the plan has above the integrator's own. Pure, for tests.
 * @param {{ code?: string, details?: { limits?: { name: string, plan: number|null, yours: number|null }[] } }} err
 * @returns {string|null} null for any other refusal
 */
export function abovePlanWords(err) {
  if (err?.code !== 'ABOVE_PARENT') return null;
  const limits = Array.isArray(err.details?.limits) ? err.details.limits : [];
  if (!limits.length) return 'That plan gives more than your own plan has. Choose a smaller plan.';
  const lines = limits.map((l) => `${l.name}: ${amount(l.plan)} in that plan, ${amount(l.yours)} in yours`);
  return `That plan gives more than your own plan has (${lines.join('; ')}). Choose a smaller plan, or ask us to raise your limits.`;
}
