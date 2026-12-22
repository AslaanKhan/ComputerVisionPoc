/**
 * Break-glass (spec §11.6): in an emergency, a Super Admin (platform.breakGlass) enters an organisation
 * that requires approval, or views it as one of its people, without waiting for an owner. The server
 * asks for a passkey step-up (TOTP while passkeys are off), a reason of at least 30 characters and at
 * most 60 minutes; it emails every Owner and every other Super Admin at once, and the organisation
 * sees a red banner for 30 days. The dialog says all of that before anything is sent.
 */
import { el } from '../dom.js';
import { field } from '../auth/form-kit.js';
import { formDialog } from '../org/org-dialog.js';
import { minutesText, reloadHome, selectField, supportErrorMessage } from './support-dialogs.js';

export const BREAK_GLASS = Object.freeze({ reasonMin: 30, reasonMax: 500, minutes: Object.freeze([15, 30, 60]), initial: 30 });

/** The warning, in the org's name. @param {string} orgName */
export const breakGlassWarning = (orgName) => `This is for emergencies only. Every owner of ${orgName} and every other Super Admin `
  + `is emailed now, ${orgName} sees a red banner about it for 30 days, and everything you do is in its audit log.`;

/**
 * The form's fields and the body they make (or an error in words).
 * @param {{ id: string }} org @param {{ user: { id: string, name?: string, email?: string } }[]} members
 */
export function breakGlassFields(org, members) {
  const people = members.map((m) => [m.user.id, m.user.name ? `${m.user.name} (${m.user.email ?? ''})` : m.user.email ?? m.user.id]);
  const mode = selectField('What to do', [['enter', 'Enter the organisation'], ...(people.length ? [['impersonate', 'View it as one of its people']] : [])], 'enter');
  const person = people.length ? selectField('Person', people, people[0][0]) : null;
  if (person) person.node.hidden = true;
  mode.input.addEventListener('change', () => { if (person) person.node.hidden = mode.input.value !== 'impersonate'; });
  const reason = field({ label: 'What is the emergency? (at least 30 characters; the owners see it)', name: 'breakglass-reason', autocomplete: 'off',
    attrs: { required: '', minlength: String(BREAK_GLASS.reasonMin), maxlength: String(BREAK_GLASS.reasonMax) } });
  const ticket = field({ label: 'Ticket (optional)', name: 'breakglass-ticket', autocomplete: 'off', attrs: { maxlength: '80' } });
  const time = selectField('Time limit', BREAK_GLASS.minutes.map((m) => [String(m), minutesText(m)]), String(BREAK_GLASS.initial));

  const read = () => {
    const text = String(reason.input.value ?? '').trim();
    if (text.length < BREAK_GLASS.reasonMin) return { error: `Say what the emergency is, in at least ${BREAK_GLASS.reasonMin} characters.` };
    const viewAs = mode.input.value === 'impersonate' && person;
    const ticketRef = String(ticket.input.value ?? '').trim();
    return { body: { orgId: org.id, mode: viewAs ? 'impersonate' : 'enter', ...(viewAs ? { targetUserId: person.input.value } : {}),
      reason: text, minutes: Number(time.input.value), ...(ticketRef ? { ticketRef } : {}), breakGlass: true } };
  };
  return { nodes: [mode.node, person?.node ?? null, reason.node, ticket.node, time.node], read };
}

/**
 * @param {{ api: object, org: { id: string, name: string }, members?: object[], onStarted?: () => void }} deps
 * @returns {Promise<boolean>} true when the session started
 */
export async function breakGlassDialog({ api, org, members = [], onStarted = reloadHome }) {
  const fields = breakGlassFields(org, members);
  const started = await formDialog({
    title: `Break glass: ${org.name}`,
    intro: 'Start a support session without the organisation\'s approval.',
    fields: [el('p', { className: 'plat-breakglass-warning', text: breakGlassWarning(org.name), attrs: { role: 'note' } }), ...fields.nodes],
    submitLabel: 'Break glass and start', busyText: 'Starting…', danger: true,
    submit: async () => {
      const read = fields.read();
      if (read.error) throw new Error(read.error);
      try {
        return await api.startSupport(read.body);
      } catch (err) {
        throw new Error(supportErrorMessage(err), { cause: err });
      }
    },
  });
  if (!started) return false;
  onStarted();
  return true;
}
