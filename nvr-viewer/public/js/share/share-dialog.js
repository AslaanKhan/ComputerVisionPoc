/**
 * "Share 'Front gate'" (spec §13, T6.5): who has access already — the resource's own grants, then the
 * ones it inherits, marked "from site Main" — and a form to share it with someone more. Own grants can
 * be changed or taken away here; inherited ones are changed where they were given.
 */
import { el } from '../dom.js';
import { uniqueId } from '../dialog-helpers.js';
import { confirmDialog } from '../ui-kit.js';
import { messageLine } from '../auth/form-kit.js';
import { formDialog, linkDialog } from '../org/org-dialog.js';
import { grantFields, withoutEmpty } from './grant-fields.js';
import { accessFor, conditionsText, resourceWords, subjectWords } from './share-model.js';

/** Whether this person may share outside the organisation (spec §6.2: sharing.crossOrg, grants.crossOrg). */
const mayShareOutside = (caps) => caps.feature('sharing.crossOrg') && caps.can('grants.crossOrg');

/**
 * The other organisations a share may go to: the person's own (GET /api/me) and, for an integrator,
 * its customers. Never a directory of every organisation. A failed read leaves the choice out.
 */
async function otherOrgs(api, caps, orgId) {
  if (!mayShareOutside(caps)) return [];
  const customers = caps.feature('integrator.customers') && caps.can('customers.manage');
  const [mine, children] = await Promise.all([
    api.me().then((me) => me?.orgs ?? [], () => []),
    customers ? api.children(orgId).catch(() => []) : Promise.resolve([]),
  ]);
  const all = [...mine, ...children.map((c) => c.org).filter(Boolean)].filter((o) => o.id && o.id !== orgId);
  return all.filter((o, i) => all.findIndex((x) => x.id === o.id) === i).map((o) => ({ id: o.id, name: o.name ?? 'An organisation' }));
}

/** What the dialog needs, read together; groups only where the person may list them. */
async function loadData(api, caps, orgId) {
  const canGroups = caps.feature('members.groups') && caps.can('groups.manage');
  const [grants, roles, members, groups, orgs] = await Promise.all([
    api.grants(orgId), api.roles(orgId), api.members(orgId).catch(() => []),
    canGroups ? api.groups(orgId).catch(() => []) : Promise.resolve([]),
    otherOrgs(api, caps, orgId),
  ]);
  return { grants, roles, members: members.filter((m) => m.status !== 'suspended'), groups, orgs };
}

/** For a recorder: share it whole or one of its cameras (those the server gave an id for grants). */
function whatPicker(resource, cameras, onPick) {
  if (!cameras.length) return null;
  const id = uniqueId('share-what');
  const input = el('select', { attrs: { id } }, [
    el('option', { text: 'The whole recorder, every camera', attrs: { value: '' } }),
    ...cameras.map((c) => el('option', { text: `Camera ${c.cameraNo}${c.name ? `: ${c.name}` : ''}`, attrs: { value: c.uuid } })),
  ]);
  input.addEventListener('change', () => {
    const cam = cameras.find((c) => c.uuid === input.value);
    onPick(cam ? { type: 'camera', id: cam.uuid, name: cam.name || `Camera ${cam.cameraNo}`, recorderId: resource.id, recorderName: resource.name,
      siteId: resource.siteId, siteName: resource.siteName } : resource);
  });
  return el('div', { className: 'field' }, [el('label', { text: 'What to share', attrs: { for: id } }), input]);
}

/** One person's line in "People with access". */
function accessRow({ grant, from }, actions) {
  const limits = conditionsText(grant);
  return el('li', { className: 'share-access-row' }, [
    el('div', { className: 'share-access-text' }, [
      el('strong', { text: subjectWords(grant.subject) }),
      el('span', { className: 'muted', text: [grant.role?.name, ...limits].filter(Boolean).join(' · ') }),
      from ? el('span', { className: 'share-from', text: from }) : null,
    ]),
    from ? el('span') : el('div', { className: 'share-access-actions' }, actions(grant)),
  ]);
}

/** "Change…" on a grant: its fields, filled in; true when saved. Who and what stay as they are. */
export async function editGrant({ api, caps, orgId, roles, grant, timezone }) {
  const fields = grantFields({ caps, roles, grant, timezone });
  const saved = await formDialog({
    title: `Change ${subjectWords(grant.subject)}'s access`, intro: `To ${resourceWords(grant.resource ?? {})}.`,
    fields: fields.nodes, submitLabel: 'Save', busyText: 'Saving…',
    submit: async () => {
      const read = fields.read();
      if (read.error) throw new Error(read.error);
      return api.updateGrant(orgId, grant.id, read.value);
    },
  });
  return Boolean(saved);
}

/** "Remove" on a grant, after a confirm; true when removed (a refusal throws). */
export async function removeGrant({ api, orgId, grant }) {
  const yes = await confirmDialog({ title: 'Remove access', text: `${subjectWords(grant.subject)} loses this access at once.`, confirmLabel: 'Remove', danger: true });
  if (!yes) return false;
  await api.revokeGrant(orgId, grant.id);
  return true;
}

/**
 * @param {{ api: object, caps: object, orgId: string, resource: import('./share-model.js').ShareResource,
 *   timezone?: string }} opts
 * @returns {Promise<boolean>} whether anything changed
 */
export async function openShareDialog({ api, caps, orgId, resource, timezone }) {
  const data = await loadData(api, caps, orgId);
  const cameras = resource.type === 'recorder' && resource.nvrId
    ? (await api.cameras(resource.nvrId).catch(() => [])).filter((c) => c.uuid) : [];
  let current = resource;
  let changed = false;
  const listMessage = messageLine();
  const list = el('ul', { className: 'share-access' });

  const actions = (grant) => [
    el('button', { className: 'btn btn-sm', text: 'Change…', attrs: { type: 'button', 'aria-label': `Change the access of ${subjectWords(grant.subject)}` }, on: { click: () => edit(grant) } }),
    el('button', { className: 'btn btn-sm btn-quiet', text: 'Remove', attrs: { type: 'button', 'aria-label': `Remove the access of ${subjectWords(grant.subject)}` }, on: { click: () => remove(grant) } }),
  ];
  const renderList = () => {
    const rows = accessFor({ ...current, orgId }, data.grants);
    list.replaceChildren(...(rows.length ? rows.map((row) => accessRow(row, actions))
      : [el('li', { className: 'muted', text: 'Nobody has been given access here yet. Members still see it through their organisation role.' })]));
  };
  const refresh = async (note) => {
    data.grants = await api.grants(orgId);
    renderList();
    listMessage.info(note);
  };

  async function edit(grant) {
    if (!await editGrant({ api, caps, orgId, roles: data.roles, grant, timezone })) return;
    changed = true;
    await refresh('Saved.').catch((err) => listMessage.error(err.message));
  }

  async function remove(grant) {
    try {
      if (!await removeGrant({ api, orgId, grant })) return;
      changed = true;
      await refresh('Access removed.');
    } catch (err) {
      listMessage.error(err.message);
    }
  }

  renderList();
  const fields = grantFields({ caps, roles: data.roles, members: data.members, groups: data.groups, orgs: data.orgs, canEmail: mayShareOutside(caps), timezone });
  const answer = await formDialog({
    title: `Share ${resource.type === 'org' ? 'the whole organisation' : `"${resource.name}"`}`,
    fields: [
      whatPicker(resource, cameras, (picked) => { current = picked; renderList(); }),
      el('section', { className: 'share-section', attrs: { 'aria-label': 'People with access' } }, [el('h3', { className: 'share-sub', text: 'People with access' }), listMessage.node, list]),
      el('h3', { className: 'share-sub', text: 'Share with someone more' }),
      ...fields.nodes,
    ],
    submitLabel: 'Share', busyText: 'Sharing…',
    submit: () => send(fields),
  });
  if (answer?.invitation) {
    await linkDialog({ title: 'Invitation made', text: `${answer.invitation.email} has no account yet. Send them this link to make one; the share starts when they do.`, link: answer.invitation.link, linkLabel: 'Invitation link' });
  }
  return changed || Boolean(answer);

  async function send(form) {
    const read = form.read();
    if (read.error) throw new Error(read.error);
    const target = { type: current.type, id: current.type === 'org' ? orgId : current.id };
    const body = withoutEmpty(read.value);
    if (read.email) return api.shareEmail(orgId, { email: read.email, resource: target, ...body });
    return api.createGrant(orgId, { subject: read.subject, resource: target, ...body });
  }
}

/** "Share…" for a place, in words for its button's label. */
export const shareLabel = (resource) => `Share ${resourceWords(resource)}`;
