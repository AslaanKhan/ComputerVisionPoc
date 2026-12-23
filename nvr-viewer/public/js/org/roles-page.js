/**
 * Roles (#/settings/roles, spec §13): the built-in roles (read-only, "Copy") and the org's own,
 * and the editor for one role. On a wide screen the list stays on the left and the open role fills the
 * rest (the first one opens by itself); on a narrow one the role replaces the list, with "All roles" back. Changes keep to §7.3: a role never holds what the plan lacks or
 * what the editor doesn't hold (the server checks again). A save made while someone else changed
 * the role is refused (409 STALE) and said so; a role still given can't be deleted (409 ROLE_IN_USE).
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { confirmDialog, toggleMenu } from '../ui-kit.js';
import { messageLine } from '../auth/form-kit.js';
import { createRoleEditor } from './role-editor.js';
import { copyablePermissions } from './permission-groups.js';
import { roleInUseMessage } from './members-model.js';

const STALE = 'Someone else changed this role while you were editing it. Open it again to see their change, then make yours.';

/** Plain words for the role routes' refusals. @param {Error & { code?: string, details?: any }} err */
export function roleErrorMessage(err) {
  if (err?.code === 'STALE') return STALE;
  if (err?.code === 'ROLE_IN_USE') return roleInUseMessage(err.details);
  return err?.message || 'That didn\'t work. Try again.';
}

/**
 * @param {HTMLElement} root
 * @param {{ api: ReturnType<typeof import('./org-api.js').createOrgApi>, caps: object }} deps
 */
export function createRolesPage(root, { api, caps }) {
  const message = messageLine();
  let roles = [];
  let catalogue = null;
  /** The role open beside the list: its id, 'new' while making one, or null. */
  let openId = null;

  const orgId = () => caps.current()?.org?.id;
  const canEdit = () => caps.can('roles.manage') && caps.feature('roles.custom');
  const mine = () => (caps.current()?.orgPerms ? new Set(caps.current().orgPerms) : null);
  const page = (children) => root.replaceChildren(el('div', { className: 'page org-page' }, children));
  const wide = () => Boolean(globalThis.matchMedia?.('(min-width: 1280px)')?.matches);

  async function load() {
    const [list, perms] = await Promise.all([api.roles(orgId()), catalogue ? Promise.resolve(catalogue) : api.permissions()]);
    roles = list;
    catalogue = perms;
  }

  async function enter() {
    page([el('p', { className: 'muted', text: 'Loading roles…' })]);
    try {
      await load();
      showList();
    } catch (err) {
      page([el('p', { className: 'auth-message error', text: err.message })]);
    }
  }

  function roleRow(role) {
    const label = `Options for ${role.name}`;
    const items = [
      { label: 'Copy to a new role', icon: 'copy', perm: 'roles.manage', cap: 'roles.custom', onSelect: () => openCopy(role) },
      ...(role.builtin ? [] : [{ label: 'Delete…', icon: 'trash', danger: true, perm: 'roles.manage', onSelect: () => remove(role) }]),
    ];
    const more = el('button', {
      className: 'icon-btn', attrs: { type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': label, title: 'More', 'data-perm': 'roles.manage' },
    }, [icon('dots-three')]);
    more.addEventListener('click', () => toggleMenu(more, items, { label }));
    const count = (role.permissions ?? []).length;
    return el('li', { className: 'settings-item org-role-row', attrs: openId === role.id ? { 'aria-current': 'true' } : {} }, [
      icon(role.builtin ? 'shield-check' : 'identification-badge', { size: 20 }),
      el('div', { className: 'settings-item-text' }, [
        el('strong', { text: role.name }),
        el('span', { className: 'muted', text: `${role.builtin ? 'Built-in' : 'Your own'} · ${count} ${count === 1 ? 'permission' : 'permissions'}` }),
      ]),
      el('button', { className: 'btn btn-sm', text: role.builtin || !canEdit() ? 'View' : 'Edit', attrs: { type: 'button', 'aria-label': `${role.builtin || !canEdit() ? 'View' : 'Edit'} ${role.name}` }, on: { click: () => openRole(role) } }),
      more,
    ]);
  }

  function listBlock() {
    const add = el('button', {
      className: 'btn btn-primary btn-sm', attrs: { type: 'button', 'data-perm': 'roles.manage', 'data-cap': 'roles.custom' }, on: { click: () => openNew() },
    }, [icon('plus', { size: 14 }), el('span', { text: 'New role' })]);
    const builtin = roles.filter((r) => r.builtin);
    const own = roles.filter((r) => !r.builtin);
    return el('section', { className: 'home-block org-roles-list', attrs: { 'aria-labelledby': 'org-roles-title' } }, [
      el('div', { className: 'home-block-head' }, [el('h2', { text: 'Roles', attrs: { id: 'org-roles-title' } }), add]),
      message.node,
      el('h3', { className: 'home-subhead', text: 'Built-in' }),
      el('ul', { className: 'settings-list' }, builtin.map(roleRow)),
      el('h3', { className: 'home-subhead', text: 'Your own' }),
      own.length ? el('ul', { className: 'settings-list' }, own.map(roleRow))
        : el('p', { className: 'muted', text: 'None yet. Copy a built-in role, or make a new one.' }),
    ]);
  }

  /** The list, and beside it the open role (or, on a wide screen, the first one). */
  function layout(editor) {
    page([el('div', { className: `org-roles${editor ? ' is-open' : ''}` }, [listBlock(), editor ?? el('div', { className: 'org-roles-none' })])]);
  }

  /** @param {string} [note] @param {string|null} [keepId] the role to keep open beside the list on a wide screen */
  function showList(note, keepId = null) {
    const keep = wide() ? roles.find((r) => r.id === keepId) ?? roles[0] : null;
    if (keep) openRole(keep, { focus: false });
    else { openId = null; layout(null); }
    if (note) message.info(note);
  }

  function showEditor({ role, heading, readOnly, onSave, onCopy, focus = true }) {
    layout(createRoleEditor({ role, catalogue, mine: mine(), readOnly, heading, onSave, onBack: () => showList(), onCopy }));
    if (focus) root.querySelector('.org-role input:not([disabled])')?.focus();
  }

  function openRole(role, { focus = true } = {}) {
    openId = role.id;
    const readOnly = role.builtin || !canEdit();
    showEditor({
      role, heading: role.name, readOnly,
      onCopy: canEdit() ? () => openCopy(role) : undefined, focus,
      onSave: async (input) => {
        try {
          await api.updateRole(orgId(), role.id, input, role.updatedAt);
        } catch (err) {
          throw Object.assign(new Error(roleErrorMessage(err), { cause: err }), { code: err.code });
        }
        await load();
        showList(`Saved ${input.name}.`, role.id);
      },
    });
  }

  function openNew(start = { name: '', description: '', permissions: [] }) {
    openId = 'new';
    showEditor({
      role: start, heading: 'New role', readOnly: false,
      onSave: async (input) => {
        try {
          await api.createRole(orgId(), input);
        } catch (err) {
          throw new Error(roleErrorMessage(err), { cause: err });
        }
        await load();
        showList(`Made ${input.name}.`, roles.find((r) => r.name === input.name)?.id ?? null);
      },
    });
  }

  function openCopy(role) {
    openNew({ name: `Copy of ${role.name}`.slice(0, 60), description: role.description ?? '', permissions: copyablePermissions(role.permissions ?? [], catalogue, mine()) });
  }

  async function remove(role) {
    const yes = await confirmDialog({ title: 'Delete role', text: `Delete the role ${role.name}? This can't be undone.`, confirmLabel: 'Delete', danger: true });
    if (!yes) return;
    message.clear();
    try {
      await api.deleteRole(orgId(), role.id);
      await load();
      showList(`Deleted ${role.name}.`);
    } catch (err) {
      message.error(roleErrorMessage(err));
    }
  }

  return Object.freeze({ enter });
}
