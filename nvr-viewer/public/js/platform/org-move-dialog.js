/**
 * Platform console › an organisation › Move… (spec §6.4, §12.4 PATCH /api/platform/orgs/:id {parentId,
 * reason}): put a business or personal org under an integrator, or back at the top level. The dialog
 * says what the move changes before it is sent; the server checks the rest (a top-level integrator
 * with room for one more customer, staff scope over where it lands) and its refusals show in the dialog.
 */
import { el } from '../dom.js';
import { uniqueId } from '../dialog-helpers.js';
import { noticeDialog } from '../ui-kit.js';
import { formDialog } from '../org/org-dialog.js';
import { reasonField, readReason } from './feature-fields.js';
import { moveSentence, moveTargets, orgAdminError } from './org-admin-model.js';

/**
 * @param {{ api: ReturnType<typeof import('./platform-api.js').createPlatformApi>,
 *   org: { id: string, name: string, parentOrgId?: string|null } }} deps
 * @returns {Promise<{ org: object, parentName: string|null }|null>} the moved org, or null when nothing changed
 */
export async function moveOrgDialog({ api, org }) {
  const integrators = await api.allOrgs({ kind: 'integrator' });
  const targets = moveTargets(org, integrators);
  if (!targets.length) {
    await noticeDialog({ title: `Move ${org.name}`, text: 'There is no integrator to move it to. Make an integrator organisation first.' });
    return null;
  }
  const id = uniqueId('plat-move');
  const select = el('select', { attrs: { id, name: 'parentId' } }, targets.map((t) => el('option', { text: t.label, attrs: { value: t.value } })));
  select.value = targets[0].value;
  const nameOf = (value) => targets.find((t) => t.value === value && value)?.label ?? null;
  const effect = el('p', { className: 'plat-effect', attrs: { role: 'status', 'aria-live': 'polite' } });
  const explain = () => { effect.textContent = moveSentence(org.name, nameOf(select.value)); };
  select.addEventListener('change', explain);
  explain();
  const reason = reasonField();
  const moved = await formDialog({
    title: `Move ${org.name}`,
    fields: [el('div', { className: 'field' }, [el('label', { text: 'Move to', attrs: { for: id } }), select]), effect, reason.node],
    submitLabel: 'Move', busyText: 'Moving…',
    submit: async () => {
      const body = { parentId: select.value || null, reason: readReason(reason) };
      try {
        return await api.updateOrg(org.id, body);
      } catch (err) {
        throw new Error(orgAdminError(err, { parentName: nameOf(select.value) }), { cause: err });
      }
    },
  });
  return moved ? { org: moved, parentName: nameOf(moved.parentOrgId ?? '') } : null;
}
