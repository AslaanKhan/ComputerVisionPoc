/**
 * "Enter organisation" and "View as" (spec §11.2, §11.3): a reason, an optional ticket, and a time
 * limit. A session always starts read-only; write access is asked for later from the support banner.
 * When the organisation requires its approval, the request is sent to its owners instead and the
 * dialog says so; this browser keeps the request (approval-memory.js), and once an owner approves, the
 * next Enter or View as spends it by sending its id. On success the page reloads into the
 * organisation, under the support banner. Break-glass (§11.6) is break-glass-dialog.js.
 */
import { el } from '../dom.js';
import { field } from '../auth/form-kit.js';
import { uniqueId } from '../dialog-helpers.js';
import { formDialog, linkDialog } from '../org/org-dialog.js';
import { approvalFor, forgetApproval, rememberApproval, waitingFor } from './approval-memory.js';

/** Time limits offered, in minutes, and the default (the server's LIMITS). */
export const SUPPORT_LIMITS = Object.freeze({
  enter: Object.freeze({ options: [15, 30, 60, 120, 240], initial: 60 }),
  impersonate: Object.freeze({ options: [15, 30, 60, 120], initial: 30 }),
});
const REASON_MIN = 10;

/** "15 minutes", "1 hour", "4 hours". @param {number} minutes */
export function minutesText(minutes) {
  if (minutes < 60) return `${minutes} minutes`;
  const hours = minutes / 60;
  return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
}

/** Plain words for a refused start. @param {Error & { code?: string }} err */
export function supportErrorMessage(err) {
  if (err?.code === 'TARGET_IS_STAFF') return 'Platform staff can\'t be viewed as.';
  return err?.message || 'That didn\'t work. Try again.';
}

/** The start answer as one shape: { started: true } or { pending: { expiresAt } }. */
export function startOutcome(answer) {
  const pending = answer?.pending ?? (answer?.approvalRequestId ? answer : null);
  return pending ? { pending } : { started: true };
}

export function selectField(label, options, value) {
  const id = uniqueId('plat-support');
  const select = el('select', { attrs: { id } }, options.map(([v, t]) => el('option', { text: t, attrs: { value: v } })));
  select.value = value;
  return { node: el('div', { className: 'field' }, [el('label', { text: label, attrs: { for: id } }), select]), input: select };
}

function commonFields(mode) {
  const reason = field({ label: 'Reason (the organisation sees it in its audit log)', name: 'support-reason', autocomplete: 'off', attrs: { required: '', minlength: String(REASON_MIN), maxlength: '500' } });
  const ticket = field({ label: 'Ticket (optional)', name: 'support-ticket', autocomplete: 'off', attrs: { maxlength: '80' } });
  const limits = SUPPORT_LIMITS[mode];
  const time = selectField('Time limit', limits.options.map((m) => [String(m), minutesText(m)]), String(limits.initial));
  const read = () => {
    const text = String(reason.input.value ?? '').trim();
    if (text.length < REASON_MIN) throw new Error('Say why, in a sentence (at least 10 characters).');
    const ticketRef = String(ticket.input.value ?? '').trim();
    return { reason: text, minutes: Number(time.input.value), ...(ticketRef ? { ticketRef } : {}) };
  };
  return { nodes: [reason.node, ticket.node, time.node], read };
}

const wantedOf = (body) => ({ orgId: body.orgId, mode: body.mode, targetUserId: body.targetUserId ?? null, minutes: body.minutes });

/**
 * Starts a session. A kept approval that covers it is sent; one the server no longer takes (used,
 * expired, denied, or still pending) is forgotten and the start is asked again, which finds or makes the
 * pending request. @param {{ storage?: Storage|null, now?: number }} [memory]
 */
export async function startSupport(api, body, memory = {}) {
  const wanted = wantedOf(body);
  const kept = approvalFor(wanted, memory);
  let answer;
  try {
    answer = await api.startSupport(kept ? { ...body, approvalRequestId: kept.id } : body);
  } catch (err) {
    if (!kept || err?.code !== 'APPROVAL_INVALID') throw new Error(supportErrorMessage(err), { cause: err });
    forgetApproval(kept.id, memory);
    return startSupport(api, body, memory);
  }
  const outcome = startOutcome(answer);
  if (outcome.pending?.approvalRequestId) rememberApproval(wanted, outcome.pending, memory);
  else if (kept) forgetApproval(kept.id, memory);
  return outcome;
}

async function afterStart(outcome, orgName, onStarted) {
  if (outcome.pending) {
    const text = outcome.pending.existing
      ? `You have already asked ${orgName} for this, and none of its owners has approved it yet. Try again once one of them does.`
      : `${orgName} requires its approval for support access. We've asked its owners; once one of them approves, open this again to start.`;
    await linkDialog({ title: 'Waiting for approval', text });
    return false;
  }
  onStarted();
  return true;
}

export const reloadHome = () => { location.hash = '#/home'; location.reload(); };

/**
 * @param {{ api: object, org: { id: string, name: string }, onStarted?: () => void, memory?: object }} deps
 *   memory: where approval requests are kept ({storage, now}; tests give their own)
 * @returns {Promise<boolean>} true when the session started
 */
export async function enterDialog({ api, org, onStarted = reloadHome, memory = {} }) {
  const fields = commonFields('enter');
  const waiting = waitingFor(org.id, 'enter', memory) ? ' You asked for its approval earlier: if an owner has approved, this starts now.' : '';
  const outcome = await formDialog({
    title: `Enter ${org.name}`,
    intro: `You see the organisation as its support role, read-only. Its owners are told, and everything you do is in its audit log.${waiting}`,
    fields: fields.nodes, submitLabel: 'Enter', busyText: 'Starting…',
    submit: () => startSupport(api, { orgId: org.id, mode: 'enter', ...fields.read() }, memory),
  });
  return outcome ? afterStart(outcome, org.name, onStarted) : false;
}

/**
 * A member as GET /api/platform/orgs/:id/members lists them ({userId, name, email, …}), as a
 * [value, label] choice: "Priya Shah (priya@acme.test)".
 * @param {{ userId: string, name?: string, email?: string }} m @returns {[string, string]}
 */
export function memberChoice(m) {
  const label = m.name && m.email ? `${m.name} (${m.email})` : m.name || m.email || m.userId;
  return [m.userId, label];
}

/** The note under the person picker when the server cut the list short. @param {boolean} truncated */
export const truncatedNote = (truncated) => (truncated ? 'Only the first people are listed. Search to find someone else.' : '');

/**
 * The person picker of "View as": a search box (sent as `q`), the list, and a note when the list is
 * cut short. `excludeUserId` (the caller) is never offered.
 * @param {{ api: object, orgId: string, members: object[], truncated: boolean, excludeUserId?: string|null }} deps
 */
export function personPicker({ api, orgId, members, truncated, excludeUserId = null }) {
  const searchId = uniqueId('plat-person-search');
  const search = el('input', { attrs: { id: searchId, type: 'search', name: 'person-search', autocomplete: 'off', maxlength: '100' } });
  const select = el('select', { attrs: { id: uniqueId('plat-person'), 'aria-label': 'Person' } });
  const note = el('p', { className: 'muted', attrs: { role: 'status' } });
  const show = (items, cut, q = '') => {
    const people = items.filter((m) => m.userId !== excludeUserId).map(memberChoice);
    select.replaceChildren(...people.map(([v, t]) => el('option', { text: t, attrs: { value: v } })));
    select.value = people[0]?.[0] ?? '';
    note.textContent = !people.length && q ? `Nobody matches "${q}".` : truncatedNote(cut);
  };
  const find = async () => {
    const q = String(search.value ?? '').trim();
    try {
      const answer = await api.orgMembers(orgId, { q });
      show(answer.items, answer.truncated, q);
    } catch (err) {
      note.textContent = err?.message || 'The search didn\'t work. Try again.';
    }
  };
  search.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); find(); } });
  const button = el('button', { className: 'btn btn-sm', text: 'Search', attrs: { type: 'button' }, on: { click: find } });
  show(members, truncated);
  const node = el('div', { className: 'field' }, [
    el('label', { text: 'Find a person by name or email', attrs: { for: searchId } }),
    el('div', { className: 'plat-person-search' }, [search, button]),
    select, note,
  ]);
  return { node, input: select, find };
}

/**
 * @param {{ api: object, org: { id: string, name: string }, members: { userId: string, name?: string, email?: string }[],
 *   truncated?: boolean, excludeUserId?: string|null, onStarted?: () => void, memory?: object }} deps
 *   members: the first page of GET /api/platform/orgs/:id/members; truncated: the server cut it short
 * @returns {Promise<boolean>}
 */
export async function viewAsDialog({ api, org, members, truncated = false, excludeUserId = null, onStarted = reloadHome, memory = {} }) {
  if (!members.some((m) => m.userId !== excludeUserId)) {
    await linkDialog({ title: `View ${org.name} as someone`, text: 'This organisation has no members you can view as.' });
    return false;
  }
  const person = personPicker({ api, orgId: org.id, members, truncated, excludeUserId });
  const fields = commonFields('impersonate');
  const targetOf = () => {
    if (!person.input.value) throw new Error('Pick the person to view as.');
    return person.input.value;
  };
  const outcome = await formDialog({
    title: `View ${org.name} as someone`,
    intro: 'You see exactly what they see, read-only. Their account pages stay closed to you, and nothing you do looks like their own action.',
    fields: [person.node, ...fields.nodes], submitLabel: 'View as', busyText: 'Starting…',
    submit: () => startSupport(api, { orgId: org.id, mode: 'impersonate', targetUserId: targetOf(), ...fields.read() }, memory),
  });
  return outcome ? afterStart(outcome, org.name, onStarted) : false;
}
