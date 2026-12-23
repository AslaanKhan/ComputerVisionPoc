/**
 * One role in the roles editor (spec §13): its name, description and a switch per permission,
 * grouped by area. A permission the plan lacks shows "Not in your plan"; one the editor doesn't
 * hold shows "You don't have this yourself"; both are disabled. A role that can't be changed here
 * (built-in, or no right to edit) shows a tick or a dash per permission: nothing that looks pressable.
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { uniqueId } from '../dialog-helpers.js';
import { field, messageLine, setBusy } from '../auth/form-kit.js';
import { clearIssues, showIssues } from '../form-issues.js';
import { groupPermissions, switchState } from './permission-groups.js';

const NAME_MAX = 60;
/** The longest description (src/tenancy/roles.js). */
const ABOUT_MAX = 300;

function permissionSwitch(perm, checked, state) {
  const id = uniqueId('org-perm');
  const reasonId = `${id}-why`;
  const input = el('input', {
    className: 'diag-switch-input',
    attrs: { type: 'checkbox', role: 'switch', id, value: perm.key, 'aria-describedby': state.reason ? reasonId : undefined },
  });
  input.value = perm.key;
  input.checked = checked;
  input.disabled = state.disabled;
  return el('div', { className: `org-perm${state.disabled ? ' is-off' : ''}` }, [
    el('label', { className: 'diag-switch', attrs: { for: id } }, [
      input,
      el('span', { className: 'diag-switch-track', attrs: { 'aria-hidden': 'true' } }),
      el('span', { className: 'diag-switch-label', text: perm.description || perm.key }),
    ]),
    el('span', { className: 'org-perm-meta' }, [
      el('code', { className: 'org-perm-key', text: perm.key }),
      state.reason ? el('span', { className: 'org-perm-why', text: state.reason, attrs: { id: reasonId } }) : null,
    ]),
  ]);
}

/** One permission of a role that can only be read: whether the role allows it. */
function permissionLine(perm, held) {
  return el('div', { className: `org-perm org-perm-line${held ? ' is-held' : ''}` }, [
    held ? icon('check', { size: 14 }) : el('span', { className: 'org-perm-none', text: '–', attrs: { 'aria-hidden': 'true' } }),
    el('span', { className: 'org-perm-text' }, [
      el('span', { text: perm.description || perm.key }),
      el('span', { className: 'visually-hidden', text: held ? ': allowed' : ': not allowed' }),
    ]),
    el('code', { className: 'org-perm-key', text: perm.key }),
  ]);
}

/**
 * @param {{ role: { name?: string, description?: string, permissions?: string[], builtin?: boolean }|null,
 *   catalogue: object[], mine: Set<string>|null, readOnly: boolean, heading: string,
 *   onSave: (input: { name: string, description: string, permissions: string[] }) => Promise<void>,
 *   onBack: () => void, onCopy?: () => void }} opts
 * @returns {HTMLElement}
 */
export function createRoleEditor({ role, catalogue, mine, readOnly, heading, onSave, onBack, onCopy }) {
  const held = new Set(role?.permissions ?? []);
  const message = messageLine();
  const name = field({ label: 'Name', name: 'role-name', autocomplete: 'off', attrs: { maxlength: String(NAME_MAX), required: '' } });
  // data-field: the server's name for it, so its refusals (§12.9 details.issues) go under it.
  const about = field({ label: 'Description (optional)', name: 'role-about', autocomplete: 'off', attrs: { maxlength: String(ABOUT_MAX), 'data-field': 'description' } });
  name.input.value = role?.name ?? '';
  about.input.value = role?.description ?? '';
  [name.input, about.input].forEach((i) => { i.disabled = readOnly; });

  const groups = groupPermissions(catalogue).map((g) => el('fieldset', { className: 'org-perm-group' }, [
    el('legend', { text: g.name }),
    ...g.items.map((p) => (readOnly ? permissionLine(p, held.has(p.key))
      : permissionSwitch(p, held.has(p.key), switchState(p, { readOnly, mine })))),
  ]));
  const save = el('button', { className: 'btn btn-primary', text: 'Save role', attrs: { type: 'submit' } });
  const note = readOnly
    ? el('p', { className: 'muted', text: role?.builtin ? 'Built-in roles can\'t be changed. Copy one to make your own.' : 'You can see this role but not change it.' })
    : null;

  const form = el('form', { className: 'org-role-form', attrs: { novalidate: '', 'aria-label': heading } }, [
    el('div', { className: 'home-block-head' }, [
      el('h2', { text: heading }),
      el('button', { className: 'btn btn-quiet btn-sm org-roles-back', attrs: { type: 'button' }, on: { click: onBack } }, [icon('caret-left', { size: 14 }), el('span', { text: 'All roles' })]),
    ]),
    note,
    el('div', { className: 'org-role-fields' }, [name.node, about.node]),
    // The groups flow into as many columns as fit, so a role reads on one screen instead of a long scroll.
    el('div', { className: 'org-perm-groups' }, groups),
    message.node,
    el('div', { className: 'dialog-actions org-role-actions' }, [
      readOnly ? null : save,
      onCopy ? el('button', { className: 'btn', text: 'Copy to a new role', attrs: { type: 'button', 'data-perm': 'roles.manage', 'data-cap': 'roles.custom' }, on: { click: onCopy } }) : null,
    ]),
  ]);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (readOnly || save.disabled) return;
    const value = name.input.value.trim();
    if (!value) { message.error('Give the role a name.'); name.input.focus(); return; }
    const permissions = [...form.querySelectorAll('.diag-switch-input')].filter((i) => i.checked).map((i) => i.value);
    setBusy(save, true, 'Saving…');
    message.clear();
    clearIssues(form);
    try {
      await onSave({ name: value, description: about.input.value.trim(), permissions });
    } catch (err) {
      showIssues(form, err);
      message.error(err.message);
    } finally {
      setBusy(save, false);
    }
  });
  return el('section', { className: 'home-block org-role' }, [form]);
}
