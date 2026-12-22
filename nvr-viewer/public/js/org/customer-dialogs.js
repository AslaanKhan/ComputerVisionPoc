/**
 * An integrator's dialogs for its customers (spec §6.4, §12.9 "An integrator's customers"):
 * - New customer: POST /api/orgs/:org/children {name, slug, kind, plan, ownerEmail}; the Owner's
 *   invitation link is shown to copy (no email service yet).
 * - A customer's features: PUT …/children/:child/overrides/:key {on | limit, reason, expiresAt?, confirm?}
 *   within the integrator's own plan, or DELETE it to give the customer its plan's value again.
 * The server can't tell an integrator what a customer has today, so the dialog sets a value rather
 * than showing one; the integrator's own plan (the capability document) bounds what is offered.
 */
import { el } from '../dom.js';
import { uniqueId } from '../dialog-helpers.js';
import { confirmDialog } from '../ui-kit.js';
import { field } from '../auth/form-kit.js';
import { formDialog, linkDialog } from './org-dialog.js';
import { planName } from './org-switcher.js';
import { createIssues, issuesError, orgAdminError, slugFrom } from '../platform/org-admin-model.js';
import { CATEGORY_NAMES, featureErrorMessage, limitText } from '../platform/feature-effects.js';
import { limitFields, reasonField, readReason, untilField } from '../platform/feature-fields.js';
import { saveWithConfirm } from '../platform/confirm-changes.js';
import { abovePlanWords } from './customers-model.js';

/** Plans an integrator may give a customer (the server refuses the platform's own). */
export const CUSTOMER_PLANS = Object.freeze(['free', 'pro', 'business', 'enterprise']);

function selectField(label, name, options, value = options[0]?.[0]) {
  const id = uniqueId(`cust-${name}`);
  const select = el('select', { attrs: { id, name } }, options.map(([v, t]) => el('option', { text: t, attrs: { value: v } })));
  select.value = value ?? '';
  return { node: el('div', { className: 'field' }, [el('label', { text: label, attrs: { for: id } }), select]), input: select };
}

/**
 * @param {{ api: ReturnType<typeof import('./org-api.js').createOrgApi>, orgId: string, orgName?: string }} deps
 * @returns {Promise<object|null>} {org, invitation}, or null when cancelled
 */
export async function newCustomerDialog({ api, orgId, orgName = 'Your organisation' }) {
  const name = field({ label: 'Name', name: 'name', autocomplete: 'off', attrs: { required: '', maxlength: '100' } });
  const slug = field({ label: 'Short name', name: 'slug', autocomplete: 'off', hint: 'Lower-case letters, digits and dashes. It can\'t be changed later.', attrs: { required: '', maxlength: '40' } });
  let slugTouched = false;
  name.input.addEventListener('input', () => { if (!slugTouched) slug.input.value = slugFrom(name.input.value); });
  slug.input.addEventListener('input', () => { slugTouched = true; });
  const kind = selectField('Kind', 'kind', [['business', 'Business'], ['personal', 'Personal']]);
  const plan = selectField('Plan', 'plan', CUSTOMER_PLANS.map((p) => [p, planName(p)]), 'pro');
  const owner = field({ label: 'Owner\'s email', name: 'ownerEmail', type: 'email', autocomplete: 'off', hint: 'They get an invitation to become the Owner.', attrs: { required: '', maxlength: '254' } });
  const made = await formDialog({
    title: 'New customer',
    intro: `The customer gets its own organisation. ${orgName} can open it and set its features within your own plan.`,
    fields: [name.node, slug.node, kind.node, plan.node, owner.node], submitLabel: 'Create customer', busyText: 'Creating…',
    submit: async () => {
      const body = { name: String(name.input.value ?? '').trim(), slug: String(slug.input.value ?? '').trim(), kind: kind.input.value,
        plan: plan.input.value, ownerEmail: String(owner.input.value ?? '').trim() };
      const issues = createIssues(body);
      if (issues.length) throw issuesError(issues);
      try {
        return await api.createChild(orgId, body);
      } catch (err) {
        // A taken short name goes under Short name; a plan above the integrator's own under Plan, with each limit.
        const above = abovePlanWords(err);
        if (above) throw Object.assign(new Error(above, { cause: err }), { details: { issues: [{ path: 'plan', message: 'More than your own plan has.' }] } });
        const slugIssue = err?.code === 'NAME_TAKEN' ? { details: { issues: [{ path: 'slug', message: orgAdminError(err) }] } } : {};
        throw Object.assign(new Error(orgAdminError(err, { parentName: orgName }), { cause: err }), slugIssue);
      }
    },
  });
  if (!made) return null;
  await linkDialog({
    title: `${made.org?.name ?? 'The customer'} is ready`,
    text: made.invitation?.link
      ? `Send this link to ${made.invitation.email} so they can become its Owner. It works for 7 days and is shown only now.`
      : `An invitation for ${made.invitation?.email ?? 'the Owner'} was made. Ask them to check their email.`,
    link: made.invitation?.link ?? undefined, linkLabel: 'Invitation link',
  });
  return made;
}

/**
 * What the integrator may give: a switch it has itself, a limit up to its own. Pure, for tests.
 * @param {object} doc the integrator's capability document @param {{ key: string, kind: string }} feature
 * @returns {{ allowed: boolean, max: number|null }} max: the highest limit (null: no limit of its own)
 */
export function ceilingOf(doc, feature) {
  if (feature.kind === 'limit') {
    const own = doc?.limits?.[feature.key];
    if (own === undefined) return { allowed: doc?.features?.[feature.key] !== false, max: null };
    return { allowed: own.max !== 0, max: own.max ?? null };
  }
  return { allowed: doc?.features?.[feature.key] === true, max: null };
}

/** Plain words for a refused change, from the integrator's side ("your own plan"). */
export function overrideErrorMessage(byKey, key, err) {
  if (err?.code === 'ABOVE_PARENT') return 'That is more than your own plan has.';
  if (err?.code === 'NOT_FOUND') return 'There was no change of yours on this feature to undo.';
  if (err?.code === 'SET_BY_PLATFORM') return 'Platform support set this feature for them. Ask platform support to change it.';
  const blocked = err?.code === 'FEATURE_BLOCKED' || err?.code === 'REQUIRED_FEATURE_BLOCKED';
  if (blocked && err.details?.blockedBy === 'parent') {
    const blocker = err.details?.blocker ?? key;
    const name = byKey.get(blocker)?.name ?? blocker;
    return blocker === key ? `Your own plan doesn't include ${name}, so you can't give it.`
      : `${byKey.get(key)?.name ?? key} needs ${name}, which your own plan doesn't include.`;
  }
  return featureErrorMessage(byKey, key, err);
}

/** Features that mean nothing for a customer org (a customer is never an integrator itself). */
const NOT_FOR_CUSTOMERS = (f) => f.key.startsWith('integrator.') || f.key === 'limit.customerOrgs' || f.platformOnly;

/** The features an integrator may set for a customer. Pure, for tests. @param {object[]} catalogue */
export const customerFeatures = (catalogue) => catalogue.filter((f) => !NOT_FOR_CUSTOMERS(f));

/** What the integrator's own plan allows for this feature, in words. Pure, for tests. */
export function ceilingWords(doc, feature) {
  const c = ceilingOf(doc, feature);
  if (feature.kind === 'limit') {
    if (!c.allowed) return 'Your own plan doesn\'t include this: you can only set it to 0.';
    return c.max === null ? 'Your own plan has no limit here.' : `Your own plan's limit: ${limitText(c.max, feature.unit)}.`;
  }
  return c.allowed ? 'Your own plan includes this.' : 'Your own plan doesn\'t include this: you can only turn it off.';
}

function onOff() {
  const make = (value, label) => {
    const id = uniqueId('cust-onoff');
    const input = el('input', { attrs: { type: 'radio', name: 'cust-onoff', id, value } });
    input.value = value;
    input.checked = value === 'on';
    return { input, node: el('label', { className: 'check', attrs: { for: id } }, [input, el('span', { text: label })]) };
  };
  const on = make('on', 'On');
  const off = make('off', 'Off');
  return { node: el('fieldset', { className: 'org-checkset' }, [el('legend', { text: 'For this customer' }), on.node, off.node]), value: () => on.input.checked };
}

/** The feature picker: every feature by category, those beyond the integrator's own plan marked. */
function featurePicker(catalogue, doc) {
  const id = uniqueId('cust-feature');
  const groups = [...new Set(catalogue.map((f) => f.category))].map((c) => el('optgroup', { attrs: { label: CATEGORY_NAMES[c] ?? c } },
    catalogue.filter((f) => f.category === c).map((f) => el('option', {
      text: ceilingOf(doc, f).allowed ? f.name : `${f.name} (not in your plan)`, attrs: { value: f.key },
    }))));
  const select = el('select', { attrs: { id, name: 'feature' } }, groups);
  select.value = catalogue[0]?.key ?? '';
  return { node: el('div', { className: 'field' }, [el('label', { text: 'Feature', attrs: { for: id } }), select]), input: select };
}

/** The body for the chosen feature, checked against the integrator's own plan. */
function readValue(feature, doc, { choice, limit }) {
  const ceiling = ceilingOf(doc, feature);
  if (feature.kind === 'limit') {
    const value = limit.value();
    if (ceiling.max !== null && (value === null || value > ceiling.max)) throw new Error(`At most ${limitText(ceiling.max, feature.unit)}, your own plan's limit.`);
    return { limit: value };
  }
  if (choice.value() && !ceiling.allowed) throw new Error(`Your own plan doesn't include ${feature.name}, so you can't give it.`);
  return { on: choice.value() };
}

/**
 * @param {{ api: ReturnType<typeof import('./org-api.js').createOrgApi>, orgId: string, child: { id: string, name: string },
 *   catalogue: object[], doc: object }} deps  doc: the integrator's capability document
 * @returns {Promise<string|null>} what changed, in words, or null
 */
export async function customerFeatureDialog({ api, orgId, child, catalogue, doc }) {
  const byKey = new Map(catalogue.map((f) => [f.key, f]));
  const offered = customerFeatures(catalogue);
  const picker = featurePicker(offered, doc);
  const choice = onOff();
  const limitHost = el('div');
  const ceiling = el('p', { className: 'muted org-hint', attrs: { 'aria-live': 'polite' } });
  const undoError = el('span', { className: 'auth-message error', attrs: { role: 'alert' } });
  let limit = null;
  const current = () => byKey.get(picker.input.value);
  const sync = () => {
    const f = current();
    choice.node.hidden = f?.kind === 'limit';
    const own = f ? ceilingOf(doc, f) : null;
    limit = f?.kind === 'limit' ? limitFields(f, own.allowed ? own.max : 0) : null;
    limitHost.replaceChildren(...(limit?.nodes ?? []));
    ceiling.textContent = [f?.description, f ? ceilingWords(doc, f) : ''].filter(Boolean).join(' ');
    undoError.textContent = '';
  };
  const reason = reasonField();
  const until = untilField();
  const undo = el('button', { className: 'btn btn-sm btn-quiet', text: 'Give back their plan\'s value', attrs: { type: 'button' } });
  picker.input.addEventListener('change', sync);
  sync();
  let undone = null;
  undo.addEventListener('click', async () => {
    const f = current();
    const yes = await confirmDialog({ title: 'Give back their plan\'s value', text: `${child.name} gets ${f.name} as its plan has it, unless platform support set it.`, confirmLabel: 'Undo my change' });
    if (!yes) return;
    try {
      await api.clearChildOverride(orgId, child.id, f.key);
      undone = `${f.name} for ${child.name} follows their plan again.`;
      undo.closest?.('dialog')?.close('');
    } catch (err) {
      undoError.textContent = overrideErrorMessage(byKey, f.key, err);
    }
  });
  const saved = await formDialog({
    title: `Features of ${child.name}`,
    intro: 'A change here replaces their plan\'s value for this customer only. You can give at most what your own plan has.',
    fields: [picker.node, ceiling, choice.node, limitHost, reason.node, until.node, el('div', { className: 'org-role-actions' }, [undo, undoError])],
    submitLabel: 'Save', busyText: 'Saving…',
    submit: async () => {
      const f = current();
      const input = { ...readValue(f, doc, { choice, limit }), reason: readReason(reason), ...(until.value() ? { expiresAt: until.value() } : {}) };
      const send = (confirm) => api.setChildOverride(orgId, child.id, f.key, { ...input, ...(confirm ? { confirm } : {}) });
      try {
        await saveWithConfirm({ byKey, shown: [], send });
        return `${f.name} is changed for ${child.name}.`;
      } catch (err) {
        throw new Error(err.code ? overrideErrorMessage(byKey, f.key, err) : err.message, { cause: err });
      }
    },
  });
  return saved ?? undone;
}
