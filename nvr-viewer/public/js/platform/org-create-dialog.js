/**
 * Platform console › New organisation (spec §12.4 POST /api/platform/orgs): name, short name (slug),
 * kind, plan, an optional integrator it belongs to, and the email of its first Owner. The server makes
 * the org and an invitation; there is no email service yet, so the invitation link is shown to copy.
 * Only staff who cover every org may make a top-level org; the server says so if not.
 */
import { el } from '../dom.js';
import { uniqueId } from '../dialog-helpers.js';
import { field } from '../auth/form-kit.js';
import { formDialog, linkDialog } from '../org/org-dialog.js';
import { ORG_KINDS, canHaveParent, createIssues, issuesError, orgAdminError, slugFrom } from './org-admin-model.js';

/** A labelled select. @param {string} label @param {string} name @param {[string, string][]} options */
function selectField(label, name, options) {
  const id = uniqueId(`plat-${name}`);
  const select = el('select', { attrs: { id, name } }, options.map(([value, text]) => el('option', { text, attrs: { value } })));
  select.value = options[0]?.[0] ?? '';
  return { node: el('div', { className: 'field' }, [el('label', { text: label, attrs: { for: id } }), select]), input: select };
}

/** The form's fields; the short name follows the name until the person changes it. */
function createFields(plans, integrators) {
  const name = field({ label: 'Name', name: 'name', autocomplete: 'off', attrs: { required: '', maxlength: '100' } });
  const slug = field({ label: 'Short name', name: 'slug', autocomplete: 'off', hint: 'Lower-case letters, digits and dashes. Used to confirm a deletion; it can\'t be changed later.', attrs: { required: '', maxlength: '40' } });
  let slugTouched = false;
  name.input.addEventListener('input', () => { if (!slugTouched) slug.input.value = slugFrom(name.input.value); });
  slug.input.addEventListener('input', () => { slugTouched = true; });
  const kind = selectField('Kind', 'kind', ORG_KINDS.map(([v, t]) => [v, t]));
  const plan = selectField('Plan', 'plan', plans.map((p) => [p.key, p.name]));
  const parent = selectField('Customer of', 'parentId', [['', 'No integrator (top level)'], ...integrators.map((i) => [i.id, i.name])]);
  const owner = field({ label: 'Owner\'s email', name: 'ownerEmail', type: 'email', autocomplete: 'off', hint: 'They get an invitation to become the Owner.', attrs: { required: '', maxlength: '254' } });
  const syncParent = () => {
    const allowed = canHaveParent(kind.input.value);
    parent.node.hidden = !allowed || integrators.length === 0;
    if (!allowed) parent.input.value = '';
  };
  kind.input.addEventListener('change', syncParent);
  syncParent();
  return {
    nodes: [name.node, slug.node, kind.node, plan.node, parent.node, owner.node],
    values: () => ({
      name: String(name.input.value ?? '').trim(), slug: String(slug.input.value ?? '').trim(), kind: kind.input.value,
      plan: plan.input.value, parentId: canHaveParent(kind.input.value) ? parent.input.value : '', ownerEmail: String(owner.input.value ?? '').trim(),
    }),
  };
}

/** The request body: the parent only when one is chosen. */
const bodyOf = ({ parentId, ...rest }) => ({ ...rest, ...(parentId ? { parentId } : {}) });

/**
 * @param {{ api: ReturnType<typeof import('./platform-api.js').createPlatformApi> }} deps
 * @returns {Promise<{ org: object, invitation: object }|null>} the new org, or null when cancelled
 */
export async function createOrgDialog({ api }) {
  const [catalogue, integrators] = await Promise.all([api.features(), api.allOrgs({ kind: 'integrator' })]);
  const plans = (catalogue?.plans ?? []).filter((p) => p.key !== 'internal');
  const live = integrators.filter((i) => i.status !== 'pending_deletion').sort((a, b) => a.name.localeCompare(b.name));
  const fields = createFields(plans, live);
  const made = await formDialog({
    title: 'New organisation',
    intro: 'The organisation starts empty. Its Owner adds recorders and people once they accept the invitation.',
    fields: fields.nodes, submitLabel: 'Create organisation', busyText: 'Creating…',
    submit: async () => {
      const values = fields.values();
      const issues = createIssues(values);
      if (issues.length) throw issuesError(issues);
      try {
        return await api.createOrg(bodyOf(values));
      } catch (err) {
        const parentName = live.find((i) => i.id === values.parentId)?.name ?? null;
        const slugIssue = err?.code === 'NAME_TAKEN' ? { details: { issues: [{ path: 'slug', message: orgAdminError(err) }] } } : {};
        throw Object.assign(new Error(orgAdminError(err, { parentName }), { cause: err }), slugIssue);
      }
    },
  });
  if (!made) return null;
  const email = made.invitation?.email ?? '';
  await linkDialog({
    title: `${made.org?.name ?? 'The organisation'} is ready`,
    text: made.invitation?.link
      ? `Send this link to ${email} so they can become its Owner. It works for 7 days and is shown only now.`
      : `An invitation for ${email} was made, but no link could be shown. Ask them to check their email.`,
    link: made.invitation?.link ?? undefined, linkLabel: 'Invitation link',
  });
  return made;
}
