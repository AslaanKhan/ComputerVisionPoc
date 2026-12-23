/**
 * Groups (#/settings/groups, spec §12.3 and T6.2): named sets of members, so something can be shared
 * with several people at once. Needs groups.manage and the members.groups feature. A group's members
 * come from the member list (each member names their groups); putting someone in a group gives them
 * what is shared with it, so the server may refuse a member the editor couldn't share with directly.
 * With grants.manage and sharing.grants each group also lists what is shared with it, with Change…,
 * Remove and "Give access…" (share/group-access.js).
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { confirmDialog, toggleMenu } from '../ui-kit.js';
import { field, messageLine } from '../auth/form-kit.js';
import { uniqueId } from '../dialog-helpers.js';
import { checklist } from './checklist.js';
import { formDialog } from './org-dialog.js';
import { accessLine, giveGroupAccess, grantsOfGroup, mayGrant } from '../share/group-access.js';
import { openAccessDialog } from '../share/access-dialog.js';
import { editGrant, removeGrant } from '../share/share-dialog.js';

const MEMBERS_SHOWN = 4;

/** Members of a group, from the member list's `groups`. */
export const membersOf = (members, groupId) => members.filter((m) => (m.groups ?? []).some((g) => (g?.id ?? g) === groupId));

/** "Ana Khan, Ravi Mehta and 3 more", or "No members yet". @param {object[]} members */
export function memberNames(members) {
  if (!members.length) return 'No members yet';
  const names = members.map((m) => m.user?.name || m.user?.email || 'Someone');
  if (names.length <= MEMBERS_SHOWN) return names.join(', ');
  return `${names.slice(0, MEMBERS_SHOWN - 1).join(', ')} and ${names.length - MEMBERS_SHOWN + 1} more`;
}

/** Plain words for the group routes' refusals. @param {Error & { code?: string }} err */
export function groupErrorMessage(err) {
  if (err?.code === 'NAME_TAKEN') return 'Another group already has that name.';
  if (err?.code === 'ESCALATION') return 'Something is shared with this group that you can\'t share yourself, so you can\'t add people to it. Ask an owner.';
  return err?.message || 'That didn\'t work. Try again.';
}

const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

/**
 * @param {HTMLElement} root
 * @param {{ api: ReturnType<typeof import('./org-api.js').createOrgApi>, caps: object, meId?: string }} deps
 */
export function createGroupsPage(root, { api, caps, meId }) {
  const message = messageLine();
  let groups = [];
  let members = [];
  let grants = [];
  let roles = [];

  const orgId = () => caps.current()?.org?.id;
  const page = (children) => root.replaceChildren(el('div', { className: 'page org-page' }, children));

  async function load() {
    const sharing = mayGrant(caps);
    [groups, members, grants, roles] = await Promise.all([
      api.groups(orgId()), api.members(orgId()),
      sharing ? api.grants(orgId()) : Promise.resolve([]),
      sharing ? api.roles(orgId()) : Promise.resolve([]),
    ]);
  }

  /** Runs a share action from a group's row; refreshes and says `note` when it changed something. */
  const shareAct = (fn, note) => async () => {
    message.clear();
    try { if (await fn()) await refresh(note); } catch (err) { message.error(err.message); }
  };

  /** What is shared with the group, each with Change… and Remove; then Give access…. */
  function accessBlock(group) {
    if (!mayGrant(caps)) return null;
    const list = grantsOfGroup(grants, group.id);
    const row = (g) => {
      const line = accessLine(g);
      return el('li', { className: 'share-access-row' }, [
        el('span', { className: 'share-access-text', text: line }),
        el('div', { className: 'share-access-actions' }, [
          el('button', { className: 'btn btn-sm', text: 'Change…', attrs: { type: 'button', 'aria-label': `Change: ${group.name}, ${line}` },
            on: { click: shareAct(() => editGrant({ api, caps, orgId: orgId(), roles, grant: g }), 'Saved.') } }),
          el('button', { className: 'btn btn-sm btn-quiet', text: 'Remove', attrs: { type: 'button', 'aria-label': `Remove: ${group.name}, ${line}` },
            on: { click: shareAct(() => removeGrant({ api, orgId: orgId(), grant: g }), 'Access removed.') } }),
        ]),
      ]);
    };
    return el('div', { className: 'org-group-access' }, [
      list.length ? el('ul', { className: 'share-access', attrs: { 'aria-label': `Shared with ${group.name}` } }, list.map(row))
        : el('span', { className: 'muted', text: 'Nothing is shared with this group yet.' }),
      el('button', { className: 'btn btn-sm', attrs: { type: 'button', 'aria-label': `Give ${group.name} access` },
        on: { click: shareAct(() => giveGroupAccess({ api, caps, orgId: orgId(), group }), `${group.name} has the new access.`) } },
      [icon('share-network', { size: 14 }), el('span', { text: 'Give access…' })]),
    ]);
  }

  async function enter() {
    page([el('p', { className: 'muted', text: 'Loading groups…' })]);
    try {
      await load();
      render();
    } catch (err) {
      page([el('p', { className: 'auth-message error', text: err.message })]);
    }
  }

  async function refresh(note) {
    try {
      await load();
      render();
      if (note) message.info(note);
    } catch (err) {
      message.error(err.message);
    }
  }

  function groupRow(group) {
    const inGroup = membersOf(members, group.id);
    const label = `Options for ${group.name}`;
    const more = el('button', {
      className: 'icon-btn', attrs: { type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': label, title: 'More' },
    }, [icon('dots-three')]);
    more.addEventListener('click', () => toggleMenu(more, [
      ...(mayGrant(caps) ? [{ label: 'Set all access…', icon: 'share-network', onSelect: shareAct(() => openAccessDialog({ api, caps, meId, who: { type: 'group', id: group.id } }), `${group.name}: access saved.`) }] : []),
      { label: 'Delete…', icon: 'trash', danger: true, onSelect: () => remove(group) }], { label }));
    const count = group.memberCount ?? inGroup.length;
    return el('li', { className: 'settings-item org-group-row' }, [
      icon('users', { size: 20 }),
      el('div', { className: 'settings-item-text' }, [
        el('strong', { text: group.name }),
        group.description ? el('span', { className: 'muted', text: group.description }) : null,
        el('span', { className: 'muted', text: `${count} ${count === 1 ? 'member' : 'members'}${count ? `: ${memberNames(inGroup)}` : ''}` }),
        accessBlock(group),
      ]),
      el('button', { className: 'btn btn-sm', text: 'Edit', attrs: { type: 'button', 'aria-label': `Edit ${group.name}` }, on: { click: () => openGroup(group) } }),
      more,
    ]);
  }

  function render() {
    const add = el('button', {
      className: 'btn btn-primary btn-sm', attrs: { type: 'button' }, on: { click: () => openGroup(null) },
    }, [icon('plus', { size: 14 }), el('span', { text: 'New group' })]);
    page([el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'org-groups-title' } }, [
      el('div', { className: 'home-block-head' }, [
        el('h2', { attrs: { id: 'org-groups-title' } }, [el('span', { text: 'Groups ' }), el('span', { className: 'muted', text: String(groups.length) })]),
        add,
      ]),
      el('p', { className: 'muted', text: 'A group lets you share cameras with several people at once. Whoever joins the group later gets the same access.' }),
      message.node,
      groups.length
        ? el('ul', { className: 'settings-list' }, groups.map(groupRow))
        : el('p', { className: 'muted', text: 'No groups yet.' }),
    ])]);
  }

  function groupForm(group) {
    const name = field({ label: 'Name', name: 'group-name', autocomplete: 'off', attrs: { required: '', maxlength: '60' } });
    name.input.value = group?.name ?? '';
    const descId = uniqueId('org-group-desc');
    const description = el('textarea', { attrs: { id: descId, name: 'group-description', maxlength: '300', rows: '2' } });
    description.value = group?.description ?? '';
    const before = group ? membersOf(members, group.id).map((m) => m.user.id) : [];
    const picker = checklist({
      legend: 'Members',
      items: members.map((m) => ({ value: m.user.id, label: m.user.name || m.user.email, hint: m.user.name ? m.user.email : '' })),
      selected: before,
      empty: 'There are no members to add yet.',
    });
    return {
      nodes: [name.node, el('div', { className: 'field' }, [el('label', { text: 'Description (optional)', attrs: { for: descId } }), description]), picker.node],
      values: () => ({ name: name.input.value.trim(), description: description.value.trim(), userIds: picker.values() }),
      before,
    };
  }

  /** Saves name and description, then the members; a retry after a failed member save doesn't create twice. */
  function saver(group, form) {
    let saved = group;
    return async () => {
      const v = form.values();
      if (!v.name) throw new Error('Give the group a name.');
      try {
        if (!saved) saved = await api.createGroup(orgId(), { name: v.name, ...(v.description ? { description: v.description } : {}) });
        else if (v.name !== saved.name || v.description !== (saved.description ?? '')) saved = await api.updateGroup(orgId(), saved.id, { name: v.name, description: v.description });
        const before = group ? form.before : [];
        if (!sameSet(before, v.userIds)) await api.setGroupMembers(orgId(), saved.id, v.userIds);
        return saved;
      } catch (err) {
        throw new Error(groupErrorMessage(err), { cause: err });
      }
    };
  }

  async function openGroup(group) {
    const form = groupForm(group);
    const answer = await formDialog({
      title: group ? `Edit ${group.name}` : 'New group',
      fields: form.nodes,
      submitLabel: group ? 'Save' : 'Create group', busyText: 'Saving…',
      submit: saver(group, form),
    });
    if (answer) await refresh(group ? `${answer.name} is saved.` : `${answer.name} is created.`);
  }

  async function remove(group) {
    const yes = await confirmDialog({ title: 'Delete group', text: `${group.name} will be deleted. Its members lose what was shared with the group, but stay in the organisation.`, confirmLabel: 'Delete', danger: true });
    if (!yes) return;
    message.clear();
    try {
      await api.deleteGroup(orgId(), group.id);
      await refresh(`${group.name} is deleted.`);
    } catch (err) {
      message.error(groupErrorMessage(err));
    }
  }

  return Object.freeze({ enter });
}
