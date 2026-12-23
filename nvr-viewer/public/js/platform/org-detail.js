/**
 * Platform console › one organisation (spec §11.7, §13): who it is (kind, plan, status, integrator),
 * usage against its limits, and the entitlements table: for every feature the plan's value, the
 * org's override (with reason and expiry), the effective value and where it comes from. Staff with
 * platform.orgs.manage change the plan or suspend; with platform.features.manage they change an
 * override (override-dialog.js), dependent switches included.
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { messageLine } from '../auth/form-kit.js';
import { uniqueId } from '../dialog-helpers.js';
import { planName } from '../org/org-switcher.js';
import { formDialog } from '../org/org-dialog.js';
import { shortDate } from '../org/members-model.js';
import { CATEGORY_NAMES, catalogueMap, limitText, sourceText, valueText } from './feature-effects.js';
import { STATUS_WORDS } from './orgs-page.js';
import { reasonField, readReason } from './feature-fields.js';
import { editOverride as changeOverride } from './override-dialog.js';
import { enterDialog, viewAsDialog } from './support-dialogs.js';
import { breakGlassDialog } from './break-glass-dialog.js';
import { deleteOrgDialog, restoreOrgDialog } from './org-delete-dialog.js';
import { moveOrgDialog } from './org-move-dialog.js';
import { canHaveParent } from './org-admin-model.js';

const USAGE_NAMES = Object.freeze({ recorders: 'Recorders', cameras: 'Cameras', members: 'Members', views: 'Views',
  guestLinks: 'Guest links', apiKeys: 'API keys', customerOrgs: 'Customer orgs' });

/** "Off until 31 Jan · Trial for December" for the override column. */
export function overrideText(feature, override) {
  if (!override) return '—';
  const until = override.expiresAt ? ` until ${shortDate(override.expiresAt)}` : '';
  return `${valueText(feature, override)}${until}`;
}

/**
 * @param {HTMLElement} root
 * @param {{ api: object, caps: object, orgId: string, parentName?: string|null, onBack: () => void,
 *   editOverride?: (args: object) => Promise<boolean> }} deps
 */
export function createOrgDetail(root, { api, caps, orgId, parentName = null, onBack, editOverride = changeOverride }) {
  const message = messageLine();
  let org = null;
  let rows = [];
  let catalogue = null;
  let byKey = new Map();
  let parent = parentName;
  const page = (children) => root.replaceChildren(el('div', { className: 'page org-page plat-page' }, children));

  async function load() {
    const [o, ents, cat] = await Promise.all([api.org(orgId), api.entitlements(orgId), catalogue ? Promise.resolve(catalogue) : api.features()]);
    org = o;
    rows = ents;
    // Opened from its own address, the list's parent name is not known: ask for the integrator's.
    if (!parent && o.parentOrgId) parent = await api.org(o.parentOrgId).then((p) => p?.name ?? null, () => null);
    catalogue = cat;
    byKey = catalogueMap(cat.features ?? []);
  }

  const back = () => el('button', { className: 'btn btn-sm btn-quiet plat-back', attrs: { type: 'button' }, on: { click: onBack } }, [
    icon('caret-left', { size: 14 }), el('span', { text: 'Organisations' }),
  ]);

  async function enter() {
    page([back(), el('p', { className: 'muted', text: 'Loading…' })]);
    try {
      await load();
      render();
    } catch (err) {
      page([back(), el('p', { className: 'auth-message error', text: err.message })]);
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

  /**
   * Enter, View as and Break glass for a live org; Change plan; then by status: Suspend (active), Restore
   * (suspended: active again; being deleted: the restore route), and Delete (not while being deleted).
   */
  function actions() {
    if (org.kind === 'platform') return null;
    const button = (text, onClick, extra = '') => el('button', { className: `btn btn-sm ${extra}`.trim(), text, attrs: { type: 'button' }, on: { click: onClick } });
    const live = org.status === 'active';
    const pending = org.status === 'pending_deletion';
    const manage = caps.can('platform.orgs.manage');
    const list = [
      live && caps.can('platform.orgs.enter') ? button('Enter…', () => enterDialog({ api, org })) : null,
      live && caps.can('platform.impersonate') ? button('View as…', viewAs) : null,
      live && org.security?.supportApprovalRequired === true && caps.can('platform.breakGlass') ? button('Break glass…', breakGlass, 'btn-danger') : null,
      manage && !pending ? button('Change plan…', changePlan) : null,
      manage && !pending && canHaveParent(org.kind) ? button('Move…', moveOrg) : null,
      manage && live ? button('Suspend…', () => setStatus('suspended'), 'btn-danger') : null,
      manage && org.status === 'suspended' ? button('Restore…', () => setStatus('active')) : null,
      manage && pending ? button('Restore…', restoreDeleted) : null,
      !pending && caps.can('platform.orgs.delete') ? button('Delete…', deleteOrg, 'btn-danger') : null,
    ].filter(Boolean);
    return list.length ? el('div', { className: 'plat-actions' }, list) : null;
  }

  /** The org's people (flat: {userId, name, email, …}), for View as and break-glass; the caller left out. */
  async function membersToView() {
    const me = caps.current()?.user?.id ?? null;
    const answer = await api.orgMembers(org.id);
    return { items: answer.items.filter((m) => m.userId !== me), truncated: answer.truncated, me };
  }

  async function viewAs() {
    message.clear();
    try {
      const { items, truncated, me } = await membersToView();
      await viewAsDialog({ api, org, members: items, truncated, excludeUserId: me });
    } catch (err) {
      message.error(err?.message || 'The list of people didn\'t load. Try again.');
    }
  }

  async function breakGlass() {
    message.clear();
    try {
      const members = caps.can('platform.impersonate') ? (await membersToView().catch(() => ({ items: [] }))).items : [];
      await breakGlassDialog({ api, org, members });
    } catch (err) {
      message.error(err?.message || 'Break glass didn\'t open. Try again.');
    }
  }

  /** Under an integrator, or back to the top level (org-move-dialog.js). */
  async function moveOrg() {
    message.clear();
    try {
      const moved = await moveOrgDialog({ api, org });
      if (!moved) return;
      parent = moved.parentName;
      await refresh(parent ? `${org.name} is now a customer of ${parent}.` : `${org.name} is now a top-level organisation.`);
    } catch (err) {
      message.error(err?.message || 'The list of integrators didn\'t load. Try again.');
    }
  }

  async function deleteOrg() {
    message.clear();
    if (await deleteOrgDialog({ api, org })) await refresh(`${org.name} is deleted: nobody can use it any more. You can still restore it for 30 days, here or under “Deleted” in the list.`);
  }

  async function restoreDeleted() {
    message.clear();
    if (await restoreOrgDialog({ api, org })) await refresh(`${org.name} is no longer being deleted.`);
  }

  function header() {
    const status = org.status === 'pending_deletion' && org.deletionDueAt ? `Being deleted on ${shortDate(org.deletionDueAt)}` : STATUS_WORDS[org.status] ?? org.status;
    const facts = [org.kind[0].toUpperCase() + org.kind.slice(1), `${planName(org.planKey)} plan`, status, parent ? `Customer of ${parent}` : null, org.slug].filter(Boolean);
    return el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'plat-org-title' } }, [
      el('div', { className: 'home-block-head' }, [el('h2', { text: org.name, attrs: { id: 'plat-org-title' } }), actions()]),
      el('p', { className: 'muted', text: facts.join(' · ') }),
      message.node,
    ]);
  }

  function usage() {
    const entries = Object.entries(org.usage ?? {});
    if (!entries.length) return null;
    return el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'plat-usage-title' } }, [
      el('div', { className: 'home-block-head' }, [el('h2', { text: 'Usage', attrs: { id: 'plat-usage-title' } })]),
      el('dl', { className: 'plat-usage' }, entries.flatMap(([name, u]) => [
        el('dt', { text: USAGE_NAMES[name] ?? name }),
        el('dd', { text: u.limit === null ? `${u.used} (no limit)` : `${u.used} of ${limitText(u.limit)}` }),
      ])),
    ]);
  }

  function entitlementRow(row) {
    const f = byKey.get(row.key) ?? { key: row.key, name: row.key, kind: 'switch' };
    const on = row.effective?.enabled;
    const canEdit = editOverride && caps.can('platform.features.manage');
    return el('tr', { className: on ? '' : 'plat-off' }, [
      el('th', { attrs: { scope: 'row', 'data-label': 'Feature' } }, [el('div', { className: 'org-who' }, [
        el('span', { text: f.name }), el('span', { className: 'muted org-perm-key', text: row.key }),
      ])]),
      el('td', { attrs: { 'data-label': 'Plan' }, text: valueText(f, row.plan) }),
      el('td', { attrs: { 'data-label': 'Override', title: row.override?.reason ?? '' }, text: overrideText(f, row.override) }),
      el('td', { attrs: { 'data-label': 'Effective' } }, [el('strong', { text: valueText(f, row.effective) })]),
      el('td', { attrs: { 'data-label': 'Source' }, text: sourceText(byKey, row.effective) }),
      el('td', { className: 'org-cell-actions' }, [canEdit ? el('button', {
        className: 'btn btn-sm btn-quiet', text: 'Change…', attrs: { type: 'button', 'aria-label': `Change ${f.name} for ${org.name}` },
        on: { click: () => openOverride(f, row) },
      }) : null]),
    ]);
  }

  function entitlements() {
    const categories = [...new Set(rows.map((r) => byKey.get(r.key)?.category ?? 'other'))];
    const head = () => el('thead', {}, [el('tr', {}, ['Feature', 'Plan', 'Override', 'Effective', 'Source'].map((t) => el('th', { text: t, attrs: { scope: 'col' } }))
      .concat(el('th', { attrs: { scope: 'col' } }, [el('span', { className: 'visually-hidden', text: 'Actions' })])))]);
    return el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'plat-ent-title' } }, [
      el('div', { className: 'home-block-head' }, [el('h2', { text: 'Features and limits', attrs: { id: 'plat-ent-title' } })]),
      ...categories.map((c) => el('div', { className: 'org-table-wrap' }, [el('table', { className: 'org-table plat-ent-table' }, [
        el('caption', { text: CATEGORY_NAMES[c] ?? c }),
        head(),
        el('tbody', {}, rows.filter((r) => (byKey.get(r.key)?.category ?? 'other') === c).map(entitlementRow)),
      ])])),
    ]);
  }

  function render() {
    page([back(), header(), usage(), entitlements()]);
  }

  async function openOverride(feature, row) {
    const changed = await editOverride({ api, org, feature, row, byKey, rows });
    if (changed) await refresh(`${feature.name} is changed for ${org.name}.`);
  }

  async function changePlan() {
    const id = uniqueId('plat-plan');
    const plans = (catalogue.plans ?? []).filter((p) => p.key !== 'internal');
    const select = el('select', { attrs: { id } }, plans.map((p) => el('option', { text: p.name, attrs: { value: p.key } })));
    select.value = org.planKey;
    const reason = reasonField();
    const answer = await formDialog({
      title: `Change the plan of ${org.name}`,
      intro: 'Features and limits follow the new plan at once. Overrides stay.',
      fields: [el('div', { className: 'field' }, [el('label', { text: 'Plan', attrs: { for: id } }), select]), reason.node],
      submitLabel: 'Change plan', busyText: 'Saving…',
      submit: () => api.updateOrg(org.id, { plan: select.value, reason: readReason(reason) }),
    });
    if (answer) await refresh(`${org.name} is now on the ${planName(select.value)} plan.`);
  }

  async function setStatus(status) {
    const reason = reasonField();
    const suspend = status === 'suspended';
    const answer = await formDialog({
      title: suspend ? `Suspend ${org.name}` : `Restore ${org.name}`,
      intro: suspend ? 'Nobody in this organisation can sign in to it or watch anything until it is restored. Nothing is deleted.' : 'Its members can use it again.',
      fields: [reason.node], danger: suspend,
      submitLabel: suspend ? 'Suspend' : 'Restore', busyText: 'Saving…',
      submit: () => api.updateOrg(org.id, { status, reason: readReason(reason) }),
    });
    if (answer) await refresh(suspend ? `${org.name} is suspended.` : `${org.name} is active again.`);
  }

  return Object.freeze({ enter, orgId });
}
