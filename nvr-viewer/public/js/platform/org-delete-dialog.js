/**
 * Deleting an organisation and restoring one being deleted (spec §7.2 platform.orgs.delete, §3.10).
 * Delete starts a 30-day grace: its people are blocked at once, staff can still restore it, and after
 * the grace every row is removed and its keys shredded. The dialog asks for the org's slug typed out
 * and a reason; a protected org (our own, e.g. "moreyeahs") also needs a second, explicit tick, which
 * the server asks for with CONFIRMATION_REQUIRED {protected: true}.
 */
import { el } from '../dom.js';
import { field } from '../auth/form-kit.js';
import { uniqueId } from '../dialog-helpers.js';
import { formDialog } from '../org/org-dialog.js';
import { reasonField, readReason } from './feature-fields.js';

/** Slugs the server protects (org-deletion.js DEFAULT_PROTECTED); the server's answer adds any other. */
export const PROTECTED_SLUGS = Object.freeze(['moreyeahs']);

/** Plain words for a refused delete or restore. @param {Error & { code?: string, details?: object }} err */
export function deletionErrorMessage(err) {
  if (err?.code === 'HAS_CUSTOMERS') return `It still has ${err.details?.customerOrgs ?? 'some'} customer organisations. Move or delete them first.`;
  if (err?.code === 'PROTECTED_ORG') return 'The platform organisation can\'t be deleted.';
  if (err?.code === 'ALREADY_PENDING') return 'This organisation is already being deleted.';
  if (err?.code === 'NOT_PENDING') return 'This organisation is not being deleted, so there is nothing to restore.';
  return err?.message || 'That didn\'t work. Try again.';
}

function protectedBox(orgName, shown) {
  const id = uniqueId('plat-protected');
  const box = el('input', { attrs: { type: 'checkbox', id } });
  const node = el('label', { className: 'check plat-protected', attrs: { for: id } }, [box,
    el('span', { text: `${orgName} is a protected organisation. I am sure it must be deleted.` })]);
  node.hidden = !shown;
  return { box, node, show: () => { node.hidden = false; } };
}

/**
 * @param {{ api: object, org: { id: string, name: string, slug: string } }} deps
 * @returns {Promise<object|null>} the org as the server answered, or null when cancelled
 */
export async function deleteOrgDialog({ api, org }) {
  const slug = field({ label: `Type ${org.slug} to confirm`, name: 'confirm-slug', autocomplete: 'off', attrs: { required: '', spellcheck: 'false', maxlength: '40' } });
  const reason = reasonField();
  const guard = protectedBox(org.name, PROTECTED_SLUGS.includes(org.slug));
  return formDialog({
    title: `Delete ${org.name}`,
    intro: `Its people lose access at once. For 30 days staff can still restore it; after that everything in it is deleted for good, and backups can no longer be read.`,
    fields: [slug.node, reason.node, guard.node], danger: true,
    submitLabel: 'Delete', busyText: 'Deleting…',
    submit: async () => {
      if (String(slug.input.value ?? '').trim() !== org.slug) throw new Error(`Type ${org.slug} exactly, to confirm.`);
      const body = { confirmSlug: org.slug, reason: readReason(reason), ...(guard.box.checked ? { confirmProtected: true } : {}) };
      if (!guard.node.hidden && !guard.box.checked) throw new Error('Tick the box to confirm deleting a protected organisation.');
      try {
        return await api.deleteOrg(org.id, body);
      } catch (err) {
        if (err?.code === 'CONFIRMATION_REQUIRED' && err.details?.protected) {
          guard.show();
          throw new Error('This organisation is protected. Tick the box to confirm, then Delete again.');
        }
        throw new Error(deletionErrorMessage(err), { cause: err });
      }
    },
  });
}

/**
 * @param {{ api: object, org: { id: string, name: string } }} deps
 * @returns {Promise<object|null>}
 */
export async function restoreOrgDialog({ api, org }) {
  const reason = reasonField();
  return formDialog({
    title: `Restore ${org.name}`,
    intro: 'It stops being deleted and its people can use it again.',
    fields: [reason.node], submitLabel: 'Restore', busyText: 'Restoring…',
    submit: async () => {
      try {
        return await api.restoreOrg(org.id, { reason: readReason(reason) });
      } catch (err) {
        throw new Error(deletionErrorMessage(err), { cause: err });
      }
    },
  });
}
