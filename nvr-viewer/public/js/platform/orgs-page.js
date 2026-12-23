/**
 * Platform console › Organisations (spec §11.7): search and filter, the integrator tree (customers
 * listed under their integrator), plan, status and light usage; a row opens the organisation's page
 * (org-detail.js) at its own address, #/platform/orgs/<id>, so staff can link to it. Staff see only
 * the orgs their scope covers; the server filters. Deleted organisations leave the list at once: they wait in
 * a folded "Deleted" part for the 30 days in which they can still be restored.
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { messageLine } from '../auth/form-kit.js';
import { shortDate } from '../org/members-model.js';
import { uniqueId } from '../dialog-helpers.js';
import { planName } from '../org/org-switcher.js';
import { platformOrgHash, platformOrgOf } from '../router.js';
import { createOrgDetail } from './org-detail.js';
import { createOrgDialog } from './org-create-dialog.js';

const KINDS = [['', 'Any kind'], ['business', 'Business'], ['personal', 'Personal'], ['integrator', 'Integrator'], ['platform', 'Platform']];
const STATUSES = [['', 'Any status'], ['active', 'Active'], ['suspended', 'Suspended'], ['pending_deletion', 'Being deleted']];
export const STATUS_WORDS = Object.freeze({ active: 'Active', suspended: 'Suspended', pending_deletion: 'Being deleted' });

const isDeleted = (org) => org.status === 'pending_deletion';

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** "2 recorders · 12 cameras · 3 members · 2 customers". @param {object} org */
export function usageLine(org) {
  const u = org.usage ?? {};
  return [
    plural(u.recorders ?? 0, 'recorder', 'recorders'), plural(u.cameras ?? 0, 'camera', 'cameras'), plural(u.members ?? 0, 'member', 'members'),
    org.kind === 'integrator' ? plural(u.customerOrgs ?? 0, 'customer', 'customers') : null,
  ].filter(Boolean).join(' · ');
}

/**
 * The tree: top-level orgs (and orgs whose parent isn't in the list) with their customers under them.
 * @param {object[]} orgs @returns {{ org: object, children: object[] }[]}
 */
export function orgTree(orgs) {
  const ids = new Set(orgs.map((o) => o.id));
  const byName = (a, b) => a.name.localeCompare(b.name);
  return orgs.filter((o) => !o.parentOrgId || !ids.has(o.parentOrgId)).sort(byName)
    .map((o) => ({ org: o, children: orgs.filter((c) => c.parentOrgId === o.id).sort(byName) }));
}

function selectField(label, options, value) {
  const id = uniqueId('plat-filter');
  const select = el('select', { attrs: { id } }, options.map(([v, t]) => el('option', { text: t, attrs: { value: v } })));
  select.value = value;
  return { node: el('div', { className: 'field' }, [el('label', { text: label, attrs: { for: id } }), select]), input: select };
}

/**
 * @param {HTMLElement} root
 * @param {{ api: ReturnType<typeof import('./platform-api.js').createPlatformApi>, caps: object }} deps
 */
export function createOrgsPage(root, { api, caps }) {
  const message = messageLine();
  let filter = { q: '', kind: '', status: '' };
  let orgs = [];
  let nextCursor = null;
  let detail = null;
  let loaded = false;
  const parents = new Map(); // org id → its integrator's name, from the list
  const page = (children) => root.replaceChildren(el('div', { className: 'page org-page plat-page' }, children));

  async function load(more = false) {
    const answer = await api.orgs({ ...filter, cursor: more ? nextCursor : undefined });
    orgs = more ? [...orgs, ...answer.items] : answer.items;
    nextCursor = answer.nextCursor;
  }

  async function enter() {
    const id = platformOrgOf(location.hash);
    if (id) {
      if (detail?.orgId !== id) detail = createOrgDetail(root, { api, caps, orgId: id, parentName: parents.get(id) ?? null, onBack: back });
      return detail.enter();
    }
    detail = null;
    if (loaded) {
      // Back from an organisation: the list as it was, filters kept, then read again (it may be deleted, renamed or restored now).
      render();
      try { await load(); if (!detail) render(); } catch (err) { message.error(err.message); }
      return undefined;
    }
    page([el('p', { className: 'muted', text: 'Loading organisations…' })]);
    try {
      await load();
      loaded = true;
      render();
    } catch (err) {
      page([el('p', { className: 'auth-message error', text: err.message })]);
    }
  }

  function orgRow(org, words = null) {
    const status = org.status !== 'active' ? el('span', { className: `org-chip plat-status-${org.status}`, text: words ?? STATUS_WORDS[org.status] ?? org.status }) : null;
    return el('div', { className: 'plat-org-row' }, [
      icon(org.kind === 'integrator' ? 'tree-structure' : 'buildings', { size: 18 }),
      el('div', { className: 'plat-org-text' }, [
        el('a', { className: 'plat-org-name', text: org.name, attrs: { href: platformOrgHash(org.id) }, on: { click: () => parents.set(org.id, org.parentName ?? null) } }),
        el('span', { className: 'muted', text: `${planName(org.planKey)} · ${usageLine(org)}` }),
      ]),
      status,
    ]);
  }

  /** Those being deleted, folded away, with the day they go for good. Asked for by the Status filter, they are the list. */
  function deletedPart() {
    const gone = filter.status ? [] : orgs.filter(isDeleted);
    if (!gone.length) return null;
    return el('details', { className: 'plat-deleted' }, [
      el('summary', { text: `Deleted (${gone.length})` }),
      el('p', { className: 'muted', text: 'Nobody can use these any more. Until the day shown you can open one and restore it; after that it is erased for good.' }),
      el('ul', { className: 'plat-tree' }, gone.map((org) => el('li', {}, [orgRow(org, org.deletionDueAt ? `Erased on ${shortDate(org.deletionDueAt)}` : null)]))),
    ]);
  }

  const listed = () => (filter.status ? orgs : orgs.filter((o) => !isDeleted(o)));

  function tree() {
    if (!listed().length) return el('p', { className: 'muted', text: 'No organisations match.' });
    return el('ul', { className: 'plat-tree' }, orgTree(listed()).map(({ org, children }) => el('li', {}, [
      orgRow(org),
      children.length ? el('ul', { className: 'plat-tree-children', attrs: { 'aria-label': `Customers of ${org.name}` } },
        children.map((c) => el('li', {}, [orgRow(c)]))) : null,
    ])));
  }

  function filters() {
    const searchId = uniqueId('plat-search');
    const q = el('input', { attrs: { id: searchId, type: 'search', value: filter.q, autocomplete: 'off', maxlength: '100', placeholder: 'Name or slug' } });
    q.value = filter.q;
    const kind = selectField('Kind', KINDS, filter.kind);
    const status = selectField('Status', STATUSES, filter.status);
    const form = el('form', { className: 'plat-filters', attrs: { role: 'search', 'aria-label': 'Find organisations' } }, [
      el('div', { className: 'field' }, [el('label', { text: 'Search', attrs: { for: searchId } }), q]),
      kind.node, status.node,
      el('button', { className: 'btn', attrs: { type: 'submit' } }, [icon('magnifying-glass', { size: 14 }), el('span', { text: 'Find' })]),
    ]);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      filter = { q: q.value.trim(), kind: kind.input.value, status: status.input.value };
      message.clear();
      try { await load(); render(); } catch (err) { message.error(err.message); }
    });
    return form;
  }

  function render() {
    const more = nextCursor ? el('button', { className: 'btn btn-sm btn-quiet', text: 'Show more', attrs: { type: 'button' }, on: {
      click: async () => { try { await load(true); render(); } catch (err) { message.error(err.message); } },
    } }) : null;
    page([el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'plat-orgs-title' } }, [
      el('div', { className: 'home-block-head' }, [el('h2', { attrs: { id: 'plat-orgs-title' } }, [
        el('span', { text: 'Organisations ' }), el('span', { className: 'muted', text: String(listed().length) }),
      ]), newOrgButton()]),
      filters(),
      message.node,
      tree(),
      more,
      deletedPart(),
    ])]);
  }

  /** "New organisation…" (platform.orgs.manage): made, its invitation link shown, then its page opens. */
  function newOrgButton() {
    if (!caps.can('platform.orgs.manage')) return null;
    return el('button', { className: 'btn btn-primary btn-sm', attrs: { type: 'button' }, on: { click: async () => {
      message.clear();
      try {
        const made = await createOrgDialog({ api });
        if (!made?.org?.id) return;
        loaded = false; // the list now has one more
        location.hash = platformOrgHash(made.org.id);
      } catch (err) {
        message.error(err?.message || 'The form didn\'t open. Try again.');
      }
    } } }, [icon('plus', { size: 14 }), el('span', { text: 'New organisation…' })]);
  }

  /** Back to the list: the console's own address (the list shows as it was). */
  function back() { location.hash = '#/platform'; }

  return Object.freeze({ enter });
}
