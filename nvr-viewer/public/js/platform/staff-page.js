/**
 * Platform console › Staff (spec §11.6, §11.7): who is platform staff, their platform role, which orgs
 * they cover, and their second factor; add, change and remove (each with a passkey step-up, or the
 * TOTP stand-in until there is a domain). The console warns while there are fewer than two Super
 * Admins with a second factor, because break-glass and staff changes need two.
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { toggleMenu } from '../ui-kit.js';
import { field, messageLine } from '../auth/form-kit.js';
import { uniqueId } from '../dialog-helpers.js';
import { formDialog } from '../org/org-dialog.js';
import { checklist } from '../org/checklist.js';
import { reasonField, readReason } from './feature-fields.js';

/** The platform roles (src/policy/roles.js PLATFORM_ROLES), in the order offered. */
export const PLATFORM_ROLES = Object.freeze([
  ['support', 'Support'], ['billing', 'Billing'], ['auditor', 'Read-only auditor'],
  ['platform_admin', 'Platform Admin'], ['super_admin', 'Super Admin'],
]);
const SUPER = 'super_admin';

/** The health warnings in plain words (PASSKEYS_UNAVAILABLE is a note, not a problem). */
export function healthWords(health) {
  return (health?.warnings ?? []).map((w) => {
    if (w.code === 'TOO_FEW_SUPER_ADMINS') return { warn: true, text: `There ${w.have === 1 ? 'is' : 'are'} ${w.have} Super ${w.have === 1 ? 'Admin' : 'Admins'}. Add another: emergency access and staff changes need two.` };
    if (w.code === 'SUPER_ADMIN_WITHOUT_PASSKEY') return { warn: true, text: 'A Super Admin has no passkey yet.' };
    if (w.code === 'SUPER_ADMIN_WITHOUT_TOTP') return { warn: true, text: 'A Super Admin has no two-step sign-in yet.' };
    if (w.code === 'PASSKEYS_UNAVAILABLE') return { warn: false, text: 'Passkeys need the domain; until then, two-step codes stand in for them.' };
    return { warn: true, text: w.code };
  });
}

/** "Every org" or "Acme, SecureCo and its customers". @param {object} s */
export function scopeText(s) {
  if (s.orgScope === 'all') return 'Every org';
  return (s.orgs ?? []).map((o) => (o.includeChildren ? `${o.name} and its customers` : o.name)).join(', ') || 'No orgs';
}

const factorText = (s) => (s.hasPasskey ? 'Passkey' : s.hasTotp ? 'Two-step codes' : 'None');

/**
 * @param {HTMLElement} root
 * @param {{ api: ReturnType<typeof import('./platform-api.js').createPlatformApi>, caps: object }} deps
 */
export function createStaffPage(root, { api }) {
  const message = messageLine();
  let staff = [];
  let health = null;
  const page = (children) => root.replaceChildren(el('div', { className: 'page org-page plat-page' }, children));

  async function load() {
    const answer = await api.staff();
    staff = answer?.items ?? (Array.isArray(answer) ? answer : []);
    health = answer?.health ?? null;
  }

  async function enter() {
    page([el('p', { className: 'muted', text: 'Loading staff…' })]);
    try {
      await load();
      render();
    } catch (err) {
      page([el('p', { className: 'auth-message error', text: err.message })]);
    }
  }

  async function refresh(note) {
    try { await load(); render(); if (note) message.info(note); } catch (err) { message.error(err.message); }
  }

  function staffRow(s) {
    const name = s.displayName || s.email;
    const label = `Options for ${name}`;
    const more = el('button', { className: 'icon-btn', attrs: { type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': label, title: 'More' } }, [icon('dots-three')]);
    more.addEventListener('click', () => toggleMenu(more, [
      { label: 'Change role or orgs…', icon: 'pencil-simple', onSelect: () => openStaff(s) },
      'separator',
      { label: 'Remove from staff…', icon: 'trash', danger: true, onSelect: () => remove(s) },
    ], { label }));
    return el('tr', {}, [
      el('td', { className: 'org-cell-who', attrs: { 'data-label': 'Name' } }, [el('div', { className: 'org-who' }, [
        el('strong', { text: name }), el('span', { className: 'muted org-email', text: s.email }),
      ])]),
      el('td', { attrs: { 'data-label': 'Role' }, text: s.roleName ?? s.roleKey }),
      el('td', { attrs: { 'data-label': 'Orgs' }, text: scopeText(s) }),
      el('td', { attrs: { 'data-label': 'Second factor' } }, [el('span', { className: `state ${s.hasPasskey || s.hasTotp ? 'online' : 'unknown'}`, text: factorText(s) })]),
      el('td', { className: 'org-cell-actions' }, [more]),
    ]);
  }

  function render() {
    const notes = healthWords(health);
    page([el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'plat-staff-title' } }, [
      el('div', { className: 'home-block-head' }, [
        el('h2', { attrs: { id: 'plat-staff-title' } }, [el('span', { text: 'Staff ' }), el('span', { className: 'muted', text: String(staff.length) })]),
        el('button', { className: 'btn btn-primary btn-sm', attrs: { type: 'button' }, on: { click: () => openStaff(null) } }, [icon('user-plus', { size: 14 }), el('span', { text: 'Add staff' })]),
      ]),
      ...notes.map((n) => el('p', { className: n.warn ? 'org-hint' : 'muted', text: n.text })),
      message.node,
      el('div', { className: 'org-table-wrap' }, [el('table', { className: 'org-table' }, [
        el('thead', {}, [el('tr', {}, ['Name', 'Role', 'Orgs', 'Second factor'].map((t) => el('th', { text: t, attrs: { scope: 'col' } }))
          .concat(el('th', { attrs: { scope: 'col' } }, [el('span', { className: 'visually-hidden', text: 'Actions' })])))]),
        el('tbody', {}, staff.map(staffRow)),
      ])]),
    ])]);
  }

  async function staffForm(s) {
    const email = field({ label: 'Email address of their account', name: 'staff-email', type: 'email', autocomplete: 'off', attrs: { required: '', maxlength: '254' } });
    if (s) { email.input.value = s.email; email.input.readOnly = true; }
    const roleId = uniqueId('plat-role');
    const role = el('select', { attrs: { id: roleId } }, PLATFORM_ROLES.map(([k, n]) => el('option', { text: n, attrs: { value: k } })));
    role.value = s?.roleKey ?? 'support';
    const scopeId = uniqueId('plat-scope');
    const scope = el('select', { attrs: { id: scopeId } }, [el('option', { text: 'Every org', attrs: { value: 'all' } }), el('option', { text: 'Only the orgs ticked below', attrs: { value: 'list' } })]);
    scope.value = s?.orgScope ?? 'all';
    const orgs = (await api.orgs({})).items.filter((o) => !o.parentOrgId && o.kind !== 'platform');
    const picks = checklist({ legend: 'Orgs (with their customers)', items: orgs.map((o) => ({ value: o.id, label: o.name })), selected: (s?.orgs ?? []).map((o) => o.orgId) });
    const read = () => {
      const value = String(email.input.value ?? '').trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) throw new Error('Type the email address of their account.');
      const list = picks.values();
      if (role.value === SUPER && scope.value === 'list') throw new Error('A Super Admin covers every org.');
      if (scope.value === 'list' && !list.length) throw new Error('Tick at least one org, or choose Every org.');
      return { email: value, roleKey: role.value, orgScope: scope.value, ...(scope.value === 'list' ? { orgs: list.map((orgId) => ({ orgId, includeChildren: true })) } : {}) };
    };
    return {
      nodes: [email.node, el('div', { className: 'field' }, [el('label', { text: 'Platform role', attrs: { for: roleId } }), role]),
        el('div', { className: 'field' }, [el('label', { text: 'Which orgs', attrs: { for: scopeId } }), scope]), picks.node],
      read,
    };
  }

  async function openStaff(s) {
    message.clear();
    let form;
    try { form = await staffForm(s); } catch (err) { message.error(err.message); return; }
    const answer = await formDialog({
      title: s ? `Change ${s.displayName || s.email}` : 'Add platform staff',
      intro: s ? 'Their rights change at once.' : 'They must already have an account. You\'ll be asked to confirm it\'s you.',
      fields: form.nodes, submitLabel: s ? 'Save' : 'Add', busyText: 'Saving…',
      submit: () => {
        const { email, ...rest } = form.read();
        return s ? api.updateStaff(s.userId, rest) : api.addStaff({ email, ...rest });
      },
    });
    if (answer) await refresh(s ? 'Saved.' : `${answer.displayName || answer.email || 'They'} can now use the console.`);
  }

  async function remove(s) {
    const reason = reasonField();
    const answer = await formDialog({
      title: `Remove ${s.displayName || s.email} from staff`,
      intro: 'They keep their own account and organisations, but lose the console and any support session.',
      fields: [reason.node], danger: true, submitLabel: 'Remove', busyText: 'Removing…',
      submit: () => api.removeStaff(s.userId, { reason: readReason(reason) }).then(() => true),
    });
    if (answer) await refresh(`${s.displayName || s.email} is no longer staff.`);
  }

  return Object.freeze({ enter });
}
