/**
 * Support access (#/settings/support, spec §11.2, §11.4, T5.8): the organisation's side of platform
 * support. The setting "Support access needs our approval" (where the plan has it) and the emails to
 * owners; requests waiting for approval (approve or deny, with a note); and every support session,
 * live and past, with End for a live one. Owners and whoever holds support.approve act here; people
 * with audit.read only see the sessions.
 */
import { el } from '../dom.js';
import { confirmDialog } from '../ui-kit.js';
import { field, messageLine } from '../auth/form-kit.js';
import { uniqueId } from '../dialog-helpers.js';
import { formDialog } from './org-dialog.js';

const ENDED = Object.freeze({ ended: 'Ended by support', expired: 'Time ran out', revoked_by_platform: 'Ended by the platform', revoked_by_org: 'Ended by your organisation' });
const time = (iso) => (iso ? new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const DECIDED = Object.freeze({ approved: 'Approved', denied: 'Denied', used: 'Approved and used', expired: 'Not answered in time', cancelled: 'Withdrawn' });
const NOT_IN_PLAN = 'Not in your plan';

/** Who it was: "Platform support" or "Your integrator", with the name when given. */
export const whoText = (s) => [s.staffName, s.via === 'integrator' ? 'Your integrator' : 'Platform support'].filter(Boolean).join(' · ');

/** What they asked for or did: "Enter, read-only, 1 hour" / "View as Ravi, can change things". */
export function requestText(p) {
  const what = p.mode === 'impersonate' ? `View as ${p.targetName ?? 'a member'}` : 'Look around';
  const minutes = Number(p.minutes);
  const length = minutes ? (minutes < 60 ? `${minutes} minutes` : `${minutes / 60} ${minutes === 60 ? 'hour' : 'hours'}`) : null;
  return [what, p.write ? 'can change things' : 'read-only', length].filter(Boolean).join(', ');
}

const lengthOf = (s) => Math.round((Date.parse(s.expiresAt) - Date.parse(s.startedAt)) / 60_000) || null;
const isLive = (s, now) => !s.endedAt && Date.parse(s.expiresAt) > now;

function switchRow({ label, help, checked, disabled, why, onChange }) {
  const id = uniqueId('org-sup');
  const input = el('input', { className: 'diag-switch-input', attrs: { type: 'checkbox', role: 'switch', id } });
  input.checked = checked;
  input.disabled = disabled;
  input.addEventListener('change', () => onChange(input));
  return el('div', { className: `org-perm${disabled ? ' is-off' : ''}` }, [
    el('label', { className: 'diag-switch', attrs: { for: id } }, [input, el('span', { className: 'diag-switch-track', attrs: { 'aria-hidden': 'true' } }), el('span', { className: 'diag-switch-label', text: label })]),
    el('span', { className: 'org-perm-meta' }, [el('span', { className: 'muted', text: help }), why ? el('span', { className: 'org-perm-why', text: why }) : null]),
  ]);
}

/**
 * @param {HTMLElement} root
 * @param {{ api: ReturnType<typeof import('./org-api.js').createOrgApi>, caps: object, now?: () => number }} deps
 */
export function createSupportAccessPage(root, { api, caps, now = Date.now }) {
  const message = messageLine();
  let data = { org: null, sessions: [], requests: [], names: new Map() };
  const orgId = () => caps.current()?.org?.id;
  const canApprove = () => caps.can('support.approve') || caps.can('org.owner');
  // A session comes with the server's names (targetName); a request's payload has only the id: the member list names it.
  const named = (p) => ({ ...p, targetName: p.targetName ?? data.names.get(p.targetUserId) });
  const page = (children) => root.replaceChildren(el('div', { className: 'page org-page' }, children));

  async function load() {
    const id = orgId();
    const [org, sessions, requests, members] = await Promise.all([
      api.org(id), api.supportSessions(id), caps.can('support.approve') ? api.approvalRequests(id) : Promise.resolve([]),
      // Only for the "View as Ravi" names; without members.read the line says "a member".
      caps.can('members.read') ? api.members(id).catch(() => []) : Promise.resolve([]),
    ]);
    const names = new Map(members.map((m) => [m.user?.id, m.user?.name || m.user?.email]));
    data = { org, sessions, requests, names };
  }

  async function enter() {
    page([el('p', { className: 'muted', text: 'Loading…' })]);
    try { await load(); render(); } catch (err) { page([el('p', { className: 'auth-message error', text: err.message })]); }
  }

  async function refresh(note) {
    try { await load(); render(); if (note) message.info(note); } catch (err) { message.error(err.message); }
  }

  async function saveSetting(input, key, words) {
    const value = input.checked;
    message.clear();
    try {
      await api.updateOrg(orgId(), { security: { [key]: value } });
      await refresh(words(value));
    } catch (err) {
      input.checked = !value;
      message.error(err.message);
    }
  }

  function settings() {
    const security = data.org?.security ?? {};
    const canSet = caps.can('org.settings');
    const planHas = caps.feature('support.approvalRequired');
    return el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'org-sup-title' } }, [
      el('div', { className: 'home-block-head' }, [el('h2', { text: 'Support access', attrs: { id: 'org-sup-title' } })]),
      el('p', { className: 'muted', text: 'Platform support can look into your organisation to help you, for a limited time, and everything they do is in your audit log.' }),
      message.node,
      switchRow({
        label: 'Support access needs our approval', checked: security.supportApprovalRequired === true, disabled: !canSet || !planHas,
        help: 'Support asks first; an owner approves or denies here.', why: planHas ? null : NOT_IN_PLAN,
        onChange: (input) => saveSetting(input, 'supportApprovalRequired', (on) => (on ? 'Support now needs your approval first.' : 'Support no longer needs your approval.')),
      }),
      switchRow({
        label: 'Email owners when support starts', checked: security.supportEmails !== false, disabled: !canSet,
        help: 'Owners and admins get an email each time a support session starts.',
        onChange: (input) => saveSetting(input, 'supportEmails', (on) => (on ? 'Owners will be emailed.' : 'Owners won\'t be emailed.')),
      }),
    ]);
  }

  function requestRow(r) {
    const pending = r.status === 'pending';
    return el('li', { className: 'settings-item org-request' }, [
      el('div', { className: 'settings-item-text' }, [
        el('strong', { text: `${r.requesterName ?? 'Platform support'}: ${requestText(named(r.payload ?? {}))}` }),
        el('span', { className: 'muted', text: r.payload?.reason ?? '' }),
        el('span', { className: 'muted', text: pending ? `Asked ${time(r.createdAt)} · answer by ${time(r.expiresAt)}` : `${DECIDED[r.status] ?? r.status} ${time(r.decidedAt ?? r.expiresAt)}${r.decisionNote ? ` · ${r.decisionNote}` : ''}` }),
      ]),
      pending ? el('div', { className: 'org-request-actions' }, [
        el('button', { className: 'btn btn-sm', text: 'Deny…', attrs: { type: 'button', 'aria-label': `Deny ${r.requesterName ?? 'support'}'s request` }, on: { click: () => decide(r, false) } }),
        el('button', { className: 'btn btn-sm btn-primary', text: 'Approve…', attrs: { type: 'button', 'aria-label': `Approve ${r.requesterName ?? 'support'}'s request` }, on: { click: () => decide(r, true) } }),
      ]) : el('span'),
    ]);
  }

  function requests() {
    if (!caps.can('support.approve')) return null;
    return el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'org-req-title' } }, [
      el('div', { className: 'home-block-head' }, [el('h2', { text: 'Requests for access', attrs: { id: 'org-req-title' } })]),
      data.requests.length ? el('ul', { className: 'settings-list' }, data.requests.map(requestRow)) : el('p', { className: 'muted', text: 'No requests.' }),
    ]);
  }

  function sessionRow(s) {
    const live = isLive(s, now());
    return el('li', { className: 'settings-item org-request' }, [
      el('div', { className: 'settings-item-text' }, [
        el('strong', { text: `${whoText(s)}: ${requestText(named({ ...s, write: s.writeAllowed, minutes: lengthOf(s) }))}` }),
        el('span', { className: 'muted', text: s.reason ?? '' }),
        el('span', { className: live ? 'org-live' : 'muted', text: live ? `Live now, until ${time(s.expiresAt)}` : `${time(s.startedAt)} · ${ENDED[s.endedReason] ?? 'Ended'}` }),
      ]),
      live && canApprove() ? el('button', { className: 'btn btn-sm btn-danger', text: 'End now', attrs: { type: 'button', 'aria-label': `End the session of ${whoText(s)}` }, on: { click: () => end(s) } }) : el('span'),
    ]);
  }

  function render() {
    page([
      settings(),
      requests(),
      el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'org-sess-title' } }, [
        el('div', { className: 'home-block-head' }, [el('h2', { text: 'Support sessions', attrs: { id: 'org-sess-title' } })]),
        data.sessions.length ? el('ul', { className: 'settings-list' }, data.sessions.map(sessionRow)) : el('p', { className: 'muted', text: 'Support has not been into your organisation.' }),
      ]),
    ]);
  }

  async function decide(r, approve) {
    const note = field({ label: 'Note (optional)', name: 'note', autocomplete: 'off', attrs: { maxlength: '500' } });
    const answer = await formDialog({
      title: approve ? 'Approve support access' : 'Deny support access',
      intro: approve ? `${r.requesterName ?? 'Support'} can start within the next hour, as asked: ${requestText(named(r.payload ?? {}))}.` : 'Support is told the request was denied.',
      fields: [note.node], danger: !approve,
      submitLabel: approve ? 'Approve' : 'Deny', busyText: 'Saving…',
      submit: () => api.decideApproval(orgId(), r.id, approve, String(note.input.value ?? '').trim()),
    });
    if (answer) await refresh(approve ? 'Approved. It is valid for one hour.' : 'Denied.');
  }

  async function end(s) {
    const yes = await confirmDialog({ title: 'End support session', text: 'Support leaves your organisation at once.', confirmLabel: 'End now', danger: true });
    if (!yes) return;
    message.clear();
    try {
      await api.endSupportSession(orgId(), s.id);
      await refresh('The support session has ended.');
    } catch (err) {
      message.error(err.message);
    }
  }

  return Object.freeze({ enter });
}
