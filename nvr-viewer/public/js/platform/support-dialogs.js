/**
 * "Enter organisation" and "View as" (spec §11.2, §11.3): a reason, an optional ticket, and a time
 * limit. A session always starts read-only; write access is asked for later from the support banner.
 * When the organisation requires its approval, the request is sent to its owners instead and the
 * dialog says so. On success the page reloads into the organisation, under the support banner.
 */
import { el } from '../dom.js';
import { field } from '../auth/form-kit.js';
import { uniqueId } from '../dialog-helpers.js';
import { formDialog, linkDialog } from '../org/org-dialog.js';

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
  if (err?.code === 'APPROVAL_REQUIRED') return 'This organisation must approve support access first.';
  return err?.message || 'That didn\'t work. Try again.';
}

/** The start answer as one shape: { started: true } or { pending: { expiresAt } }. */
export function startOutcome(answer) {
  const pending = answer?.pending ?? (answer?.approvalRequestId ? answer : null);
  return pending ? { pending } : { started: true };
}

function selectField(label, options, value) {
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

async function start(api, body) {
  try {
    return startOutcome(await api.startSupport(body));
  } catch (err) {
    throw new Error(supportErrorMessage(err));
  }
}

async function afterStart(outcome, orgName, onStarted) {
  if (outcome.pending) {
    await linkDialog({ title: 'Waiting for approval', text: `${orgName} requires its approval for support access. We've asked its owners; you'll be able to start once one of them approves.` });
    return false;
  }
  onStarted();
  return true;
}

const reloadHome = () => { location.hash = '#/home'; location.reload(); };

/**
 * @param {{ api: object, org: { id: string, name: string }, onStarted?: () => void }} deps
 * @returns {Promise<boolean>} true when the session started
 */
export async function enterDialog({ api, org, onStarted = reloadHome }) {
  const fields = commonFields('enter');
  const outcome = await formDialog({
    title: `Enter ${org.name}`,
    intro: 'You see the organisation as its support role, read-only. Its owners are told, and everything you do is in its audit log.',
    fields: fields.nodes, submitLabel: 'Enter', busyText: 'Starting…',
    submit: () => start(api, { orgId: org.id, mode: 'enter', ...fields.read() }),
  });
  return outcome ? afterStart(outcome, org.name, onStarted) : false;
}

/**
 * @param {{ api: object, org: { id: string, name: string }, members: { user: { id: string, name?: string, email?: string } }[],
 *   onStarted?: () => void }} deps
 * @returns {Promise<boolean>}
 */
export async function viewAsDialog({ api, org, members, onStarted = reloadHome }) {
  const people = members.map((m) => [m.user.id, m.user.name ? `${m.user.name} (${m.user.email ?? ''})` : m.user.email ?? m.user.id]);
  if (!people.length) {
    await linkDialog({ title: `View ${org.name} as someone`, text: 'This organisation has no members you can view as.' });
    return false;
  }
  const person = selectField('Person', people, people[0][0]);
  const fields = commonFields('impersonate');
  const outcome = await formDialog({
    title: `View ${org.name} as someone`,
    intro: 'You see exactly what they see, read-only. Their account pages stay closed to you, and nothing you do looks like their own action.',
    fields: [person.node, ...fields.nodes], submitLabel: 'View as', busyText: 'Starting…',
    submit: () => start(api, { orgId: org.id, mode: 'impersonate', targetUserId: person.input.value, ...fields.read() }),
  });
  return outcome ? afterStart(outcome, org.name, onStarted) : false;
}
