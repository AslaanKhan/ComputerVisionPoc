/**
 * What is shared with a group (spec §3.8, §12.3, T6.2 with T6.5), for the Groups page: the group's
 * grants in words, and "Give access…", a share that starts from the group and asks where.
 */
import { formDialog } from '../org/org-dialog.js';
import { grantFields, withoutEmpty } from './grant-fields.js';
import { placePicker } from './place-picker.js';
import { conditionsText, resourceWords } from './share-model.js';

/** The grants given to one group. @param {object[]} grants @param {string} groupId */
export const grantsOfGroup = (grants, groupId) => grants.filter((g) => g.subject?.type === 'group' && g.subject.id === groupId);

/** "Viewer on site Main · Weekdays 09:00–18:00 (Asia/Kolkata)". @param {object} g @param {number} [now] */
export function accessLine(g, now = Date.now()) {
  return [`${g.role?.name ?? 'A role'} on ${resourceWords(g.resource ?? {})}`, ...conditionsText(g, now)].join(' · ');
}

/** Whether this person may give and change shares here (grants.manage, the plan's sharing.grants). */
export const mayGrant = (caps) => caps.feature('sharing.grants') && caps.can('grants.manage');

/**
 * "Give Managers access": where, what they can do, and the conditions; true when a share was made.
 * @param {{ api: object, caps: object, orgId: string, group: { id: string, name: string }, timezone?: string }} opts
 * @returns {Promise<boolean>}
 */
export async function giveGroupAccess({ api, caps, orgId, group, timezone }) {
  const [sites, recorders, roles] = await Promise.all([api.sites(orgId).catch(() => []), api.recorders(), api.roles(orgId)]);
  const place = placePicker({ orgId, sites, recorders, cameras: api.cameras });
  const fields = grantFields({ caps, roles, whoFixed: true, timezone });
  const made = await formDialog({
    title: `Give ${group.name} access`,
    intro: 'Everyone in the group gets this, and so does whoever joins it later.',
    fields: [...place.nodes, ...fields.nodes],
    submitLabel: 'Give access', busyText: 'Saving…',
    submit: async () => {
      const where = place.read();
      if (where.error) throw new Error(where.error);
      const read = fields.read();
      if (read.error) throw new Error(read.error);
      return api.createGrant(orgId, { subject: { type: 'group', id: group.id }, resource: where.resource, ...withoutEmpty(read.value) });
    },
  });
  return Boolean(made);
}
