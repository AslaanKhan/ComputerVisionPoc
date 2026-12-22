/**
 * Entering a customer organisation from the org switcher (spec §6a, T7.2): an integrator's people
 * open a customer org through POST /api/orgs/:integrator/children/:customer/enter, never by making it
 * their active org (they are not its members). The session starts read-only, with the customer's
 * owners told and the support banner shown; write access is asked for later from that banner.
 */
import { field } from '../auth/form-kit.js';
import { formDialog } from './org-dialog.js';
import { minutesText, selectField } from '../platform/support-dialogs.js';

/** The server's enterSchema (src/platform/integrators.js) and LIMITS.enter. */
export const CUSTOMER_ENTER = Object.freeze({ reasonMin: 10, reasonMax: 500, minutes: Object.freeze([15, 30, 60, 120, 240]), initial: 60 });

/** Plain words for a refused enter. @param {Error & { code?: string }} err */
export function customerEnterMessage(err) {
  if (err?.code === 'SUPPORT_SESSION_ACTIVE') return 'You are already inside another organisation. Leave it first, from the banner at the top.';
  if (err?.code === 'ORG_SUSPENDED') return 'This organisation is suspended, so it can\'t be opened.';
  if (err?.code === 'PERMISSION_DENIED') return 'You can\'t open this customer\'s organisation.';
  return err?.message || 'That didn\'t work. Try again.';
}

/** The request body from the dialog's fields, or an error to show. */
export function readCustomerEnter(reasonText, minutesValue) {
  const reason = String(reasonText ?? '').trim();
  if (reason.length < CUSTOMER_ENTER.reasonMin) throw new Error(`Say why, in a sentence (at least ${CUSTOMER_ENTER.reasonMin} characters).`);
  const minutes = Number(minutesValue);
  return { reason, minutes: CUSTOMER_ENTER.minutes.includes(minutes) ? minutes : CUSTOMER_ENTER.initial };
}

/**
 * @param {{ api: { enterChild: (orgId: string, childId: string, body: object) => Promise<object> },
 *   parent: { id: string, name: string }, child: { id: string, name: string } }} deps
 * @returns {Promise<object|null>} the session, or null when cancelled
 */
export function enterCustomerDialog({ api, parent, child }) {
  const reason = field({ label: `Reason (${child.name} sees it in its audit log)`, name: 'enter-reason', autocomplete: 'off',
    attrs: { required: '', minlength: String(CUSTOMER_ENTER.reasonMin), maxlength: String(CUSTOMER_ENTER.reasonMax) } });
  const time = selectField('Time limit', CUSTOMER_ENTER.minutes.map((m) => [String(m), minutesText(m)]), String(CUSTOMER_ENTER.initial));
  return formDialog({
    title: `Open ${child.name}`,
    intro: `As ${parent.name}, you see ${child.name} read-only. Its owners are told, and a banner shows until you leave.`,
    fields: [reason.node, time.node], submitLabel: 'Open', busyText: 'Opening…',
    submit: async () => {
      const body = readCustomerEnter(reason.input.value, time.input.value);
      try {
        const answer = await api.enterChild(parent.id, child.id, body);
        return answer?.session ?? answer ?? {};
      } catch (err) {
        throw new Error(customerEnterMessage(err), { cause: err });
      }
    },
  });
}
