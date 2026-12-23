/**
 * Members (#/settings/members, spec §13): who is in the organisation, their role (changed in place,
 * only to roles no higher than one's own), 2FA and last activity; Invite; invitations waiting to be
 * accepted (send again, cancel). Each row's actions sit in one "…" menu, so nothing overflows on a
 * narrow screen. With grants.manage, Invite is the "Invite and give access" screen (share/access-dialog.js),
 * also reached from a member's menu, next to "See what they see". Invitation and reset links are shown to copy whenever the server gives one.
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { confirmDialog, toggleMenu } from '../ui-kit.js';
import { field, messageLine } from '../auth/form-kit.js';
import { checklist } from './checklist.js';
import { formDialog, linkDialog } from './org-dialog.js';
import { openAccessDialog } from '../share/access-dialog.js';
import { openAccessView } from '../share/access-view.js';
import { accessLine, mayGrant } from '../share/group-access.js';
import {
  assignableRoles, invitationMessage, lastActiveText, resetLinkMessage, shortDate,
} from './members-model.js';

const nameOf = (m) => m.user?.name || m.user?.email || 'This member';

/**
 * @param {HTMLElement} root
 * @param {{ api: ReturnType<typeof import('./org-api.js').createOrgApi>, caps: object, meId: string,
 *   now?: () => number, onLeft?: () => void }} deps
 */
export function createMembersPage(root, { api, caps, meId, now = Date.now, onLeft = () => location.reload() }) {
  const message = messageLine();
  let data = { members: [], invitations: [], roles: [], groups: [], catalogue: null };

  const orgId = () => caps.current()?.org?.id;
  const canManage = () => caps.can('members.manage');
  const giveable = () => assignableRoles(data.roles, caps.current()?.orgPerms ?? null, data.catalogue);
  const canPickGroups = () => canManage() && caps.can('groups.manage') && caps.feature('members.groups');

  async function load() {
    const id = orgId();
    const [members, roles, invitations, groups, catalogue] = await Promise.all([
      api.members(id), api.roles(id), canManage() ? api.invitations(id) : Promise.resolve([]),
      canPickGroups() ? api.groups(id).catch(() => []) : Promise.resolve([]),
      // Which permissions work here; unread, every permission counts (stricter, never wrong).
      canManage() ? api.permissions().catch(() => null) : Promise.resolve(null),
    ]);
    data = { members, roles, invitations, groups, catalogue };
  }

  async function enter() {
    root.replaceChildren(el('div', { className: 'page org-page' }, [el('p', { className: 'muted', text: 'Loading members…' })]));
    try {
      await load();
      render();
    } catch (err) {
      root.replaceChildren(el('div', { className: 'page org-page' }, [el('p', { className: 'auth-message error', text: err.message })]));
    }
  }

  async function act(fn, done) {
    message.clear();
    try {
      const result = await fn();
      await load();
      render();
      if (done) message.info(typeof done === 'function' ? done(result) : done);
    } catch (err) {
      message.error(err.message);
    }
  }

  function roleCell(m) {
    const name = m.role?.name ?? '—';
    const options = giveable();
    if (!canManage() || m.user?.id === meId || !options.some((r) => r.id === m.role?.id)) return el('span', { text: name });
    const select = el('select', { className: 'org-select', attrs: { 'aria-label': `Role of ${nameOf(m)}` } },
      options.map((r) => el('option', { text: r.name, attrs: { value: r.id } })));
    select.value = m.role.id;
    select.addEventListener('change', () => act(() => api.updateMember(orgId(), m.user.id, { roleId: select.value }), `${nameOf(m)} is now ${select.selectedOptions?.[0]?.textContent ?? 'changed'}.`));
    return select;
  }

  function memberItems(m) {
    const self = m.user?.id === meId;
    if (self) return [{ label: 'Leave organisation', icon: 'sign-out', danger: true, onSelect: () => leave(m) }];
    const access = [
      ...(mayGrant(caps) ? [{ label: 'Give or change access…', icon: 'share-network', onSelect: () => giveAccess({ type: 'user', id: m.user.id }) }] : []),
      ...(canManage() || caps.can('grants.manage') ? [{ label: 'See what they see', icon: 'eye', onSelect: () => seeAccess(m) }] : []),
    ];
    if (!canManage()) return access;
    const suspended = m.status === 'suspended';
    return [
      ...access, 'separator',
      { label: 'Make a password reset link', icon: 'key', onSelect: () => resetLink(m) },
      { label: suspended ? 'Let back in' : 'Suspend', icon: suspended ? 'check' : 'pause', onSelect: () => act(() => api.updateMember(orgId(), m.user.id, { status: suspended ? 'active' : 'suspended' }), suspended ? `${nameOf(m)} can sign in here again.` : `${nameOf(m)} is suspended.`) },
      'separator',
      { label: 'Remove from organisation', icon: 'trash', danger: true, onSelect: () => remove(m) },
    ];
  }

  function actionsButton(label, items) {
    if (!items.length) return el('span');
    const button = el('button', {
      className: 'icon-btn', attrs: { type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': label, title: 'More' },
    }, [icon('dots-three')]);
    button.addEventListener('click', () => toggleMenu(button, items, { label }));
    return button;
  }

  function memberRow(m) {
    const status = m.status && m.status !== 'active' ? el('span', { className: 'org-chip', text: m.status === 'suspended' ? 'Suspended' : m.status }) : null;
    return el('tr', {}, [
      el('td', { className: 'org-cell-who', attrs: { 'data-label': 'Name' } }, [el('div', { className: 'org-who' }, [
        el('strong', { text: m.user?.name || '—' }), status, el('span', { className: 'muted org-email', text: m.user?.email ?? '' }),
      ])]),
      el('td', { attrs: { 'data-label': 'Role' } }, [roleCell(m)]),
      el('td', { attrs: { 'data-label': 'Groups' }, text: (m.groups ?? []).map((g) => g.name ?? g).join(', ') || '—' }),
      el('td', { attrs: { 'data-label': '2FA' } }, [el('span', { className: `state ${m.mfa ? 'online' : 'unknown'}`, text: m.mfa ? 'On' : 'Off' })]),
      el('td', { attrs: { 'data-label': 'Last active' }, text: lastActiveText(m.lastActiveAt, now()) }),
      el('td', { className: 'org-cell-actions' }, [actionsButton(`Actions for ${nameOf(m)}`, memberItems(m))]),
    ]);
  }

  function membersTable() {
    const head = ['Name', 'Role', 'Groups', '2FA', 'Last active'].map((t) => el('th', { text: t, attrs: { scope: 'col' } }));
    return el('table', { className: 'org-table' }, [
      el('thead', {}, [el('tr', {}, [...head, el('th', { attrs: { scope: 'col' } }, [el('span', { className: 'visually-hidden', text: 'Actions' })])])]),
      el('tbody', {}, data.members.map(memberRow)),
    ]);
  }

  function invitationRow(inv) {
    const label = `Invitation for ${inv.email}`;
    return el('li', { className: 'settings-item org-invite' }, [
      icon('envelope-simple', { size: 20 }),
      el('div', { className: 'settings-item-text' }, [
        el('strong', { text: inv.email }),
        el('span', { className: 'muted', text: [inv.role?.name, (inv.groups ?? []).map((g) => g.name).join(', '), inv.expiresAt ? `expires ${shortDate(inv.expiresAt)}` : ''].filter(Boolean).join(' · ') }),
        ...(inv.access ?? []).map((a) => el('span', { className: 'muted', text: a.here ? accessLine(a, now()) : `${accessLine({ ...a, resource: { type: a.resource.type, name: '' } }, now())} · no longer here, so this invitation can't be accepted` })),
      ]),
      actionsButton(label, [
        { label: 'Send again', icon: 'envelope-simple', onSelect: () => resend(inv) },
        { label: 'Cancel invitation', icon: 'trash', danger: true, onSelect: () => act(() => api.revokeInvite(orgId(), inv.id), `The invitation for ${inv.email} is cancelled.`) },
      ]),
    ]);
  }

  function render() {
    const limit = caps.current()?.limits?.['limit.members'];
    const count = limit?.max ? `${data.members.length} of ${limit.max}` : String(data.members.length);
    const invite = el('button', {
      className: 'btn btn-primary btn-sm', attrs: { type: 'button', 'data-perm': 'members.manage', 'data-cap': 'members.invite' }, on: { click: () => (mayGrant(caps) ? giveAccess({ type: 'new' }) : openInvite()) },
    }, [icon('user-plus', { size: 14 }), 'Invite']);
    const blocks = [
      el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'org-members-title' } }, [
        el('div', { className: 'home-block-head' }, [
          el('h2', { attrs: { id: 'org-members-title' } }, [el('span', { text: 'Members ' }), el('span', { className: 'muted', text: count })]),
          invite,
        ]),
        message.node,
        el('div', { className: 'org-table-wrap' }, [membersTable()]),
      ]),
      canManage() && data.invitations.length ? el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'org-invites-title' } }, [
        el('div', { className: 'home-block-head' }, [el('h2', { text: 'Waiting to join', attrs: { id: 'org-invites-title' } })]),
        el('ul', { className: 'settings-list' }, data.invitations.map(invitationRow)),
      ]) : null,
    ];
    root.replaceChildren(el('div', { className: 'page org-page' }, blocks));
  }

  /** The screen for who, where and what; an invitation's link is shown to copy, as after the plain invite. */
  async function giveAccess(who) {
    message.clear();
    try {
      const done = await openAccessDialog({ api, caps, meId, who });
      if (!done) return;
      await load();
      render();
      if (done.gave) { message.info(`${done.name}: access saved.`); return; }
      await linkDialog({ title: 'Invitation made', text: invitationMessage(done.invited), link: done.invited.link, linkLabel: 'Invitation link' });
    } catch (err) {
      message.error(err.message);
    }
  }

  async function seeAccess(m) {
    message.clear();
    try {
      await openAccessView({ api, orgId: orgId(), member: m });
    } catch (err) {
      message.error(err.message);
    }
  }

  /** The plain invitation, a role and groups: for someone who may invite but not share. */
  async function openInvite() {
    const email = field({ label: 'Email address', name: 'invite-email', type: 'email', autocomplete: 'off', attrs: { required: '', maxlength: '254' } });
    const roles = giveable();
    const roleId = `org-invite-role-${Date.now().toString(36)}`;
    const role = el('select', { attrs: { id: roleId } }, roles.map((r) => el('option', { text: r.name, attrs: { value: r.id } })));
    const viewer = roles.find((r) => r.key === 'viewer') ?? roles.at(-1);
    if (viewer) role.value = viewer.id;
    const groups = data.groups.length
      ? checklist({ legend: 'Groups (optional)', items: data.groups.map((g) => ({ value: g.id, label: g.name })) })
      : null;
    const answer = await formDialog({
      title: 'Invite someone',
      intro: 'They get a link to join this organisation with the role you choose.',
      fields: [email.node, el('div', { className: 'field' }, [el('label', { text: 'Role', attrs: { for: roleId } }), role]), groups ? groups.node : null],
      submitLabel: 'Send invitation', busyText: 'Sending…',
      submit: () => {
        const value = email.input.value.trim();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) return Promise.reject(new Error('Type the person\'s email address, like name@example.com.'));
        const groupIds = groups?.values() ?? [];
        return api.invite(orgId(), { email: value, roleId: role.value, ...(groupIds.length ? { groupIds } : {}) });
      },
    });
    if (!answer) return;
    await act(async () => answer);
    await linkDialog({ title: 'Invitation made', text: invitationMessage({ email: email.input.value.trim(), ...answer }), link: answer.link, linkLabel: 'Invitation link' });
  }

  async function resend(inv) {
    message.clear();
    try {
      const answer = await api.resendInvite(orgId(), inv.id);
      await linkDialog({ title: 'Invitation sent again', text: invitationMessage({ email: inv.email, ...answer }, true), link: answer.link, linkLabel: 'Invitation link' });
    } catch (err) {
      message.error(err.message);
    }
  }

  async function resetLink(m) {
    message.clear();
    try {
      const answer = await api.resetLink(orgId(), m.user.id);
      await linkDialog({ title: 'Password reset link', text: resetLinkMessage(answer, nameOf(m)), link: answer.link, linkLabel: 'Reset link' });
    } catch (err) {
      message.error(err.message);
    }
  }

  async function remove(m) {
    const yes = await confirmDialog({ title: 'Remove member', text: `${nameOf(m)} will no longer be able to see anything in this organisation. If it is the only one they belong to, their account is closed too: you can invite the same email address again, and they choose a new password.`, confirmLabel: 'Remove', danger: true });
    if (yes) await act(() => api.removeMember(orgId(), m.user.id), `${nameOf(m)} was removed.`);
  }

  async function leave(m) {
    const yes = await confirmDialog({ title: 'Leave organisation', text: 'You will no longer see anything in this organisation unless someone invites you again. If it is the only one you belong to, your account is closed too and you are signed out.', confirmLabel: 'Leave', danger: true });
    if (!yes) return;
    message.clear();
    try {
      await api.removeMember(orgId(), m.user.id);
      onLeft();
    } catch (err) {
      message.error(err.message);
    }
  }

  return Object.freeze({ enter });
}
