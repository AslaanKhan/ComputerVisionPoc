/**
 * "See what they see": a read-only list of what one member may do, place by place, and where each right comes
 * from. Rights only: it opens no video and never acts as them (src/tenancy/effective-access.js).
 */
import { el } from '../dom.js';
import { readDialog } from '../org/org-dialog.js';
import { actionWords, actionsOf, andList, extraWords } from './access-actions.js';
import { placeWords } from './access-model.js';
import { conditionsText } from './share-model.js';

const STATE_WORDS = Object.freeze({ outside_hours: 'Not at this hour', ended: 'Ended', not_started: 'Not started yet' });
const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/** "Their role: Viewer", "Shared with them as Guard, on site Main", "Through the group Managers as Viewer". Pure. */
export function sourceWords(from, resource) {
  const on = from.on && (from.on.type !== resource.type || from.on.id !== resource.id) ? `, on ${placeWords(from.on)}` : '';
  if (from.kind === 'role') return `Their role: ${from.role.name}`;
  return `${from.kind === 'group' ? `Through the group ${from.name}` : 'Shared with them'} as ${from.role.name}${on}`;
}

/** "Watch live. Also: manage members and share access." Pure. */
export function whatIn(permissions, type) {
  const watch = capital(actionWords(actionsOf(permissions, type)));
  const extra = andList(extraWords(permissions, type));
  if (!watch) return capital(extra) || 'Nothing to watch';
  return extra ? `${watch}. Also: ${extra}.` : watch;
}

function placeBlock({ resource, permissions, from }, labels) {
  const now = permissions.length ? whatIn(permissions, resource.type) : 'Nothing at this moment';
  return el('li', { className: 'access-view-place' }, [
    el('strong', { text: resource.type === 'org' ? 'Everything' : capital(placeWords(resource)) }),
    el('span', { text: now }),
    el('ul', { className: 'access-view-from' }, from.map((f) => el('li', { className: 'muted' }, [
      el('span', { text: [sourceWords(f, resource), ...conditionsText(f)].join(' · ') }),
      STATE_WORDS[f.state] ? el('span', { className: 'org-chip', text: STATE_WORDS[f.state] }) : null]))),
    permissions.length ? el('details', {}, [el('summary', { text: `All ${permissions.length} permissions` }),
      el('p', { className: 'muted', text: permissions.map((p) => labels.get(p) ?? p).join(', ') })]) : null,
  ]);
}

/** @param {{ api: object, orgId: string, member: { user: { id: string } } }} opts @returns {Promise<void>} */
export async function openAccessView({ api, orgId, member }) {
  const [view, catalogue] = await Promise.all([api.memberAccess(orgId, member.user.id), api.permissions().catch(() => [])]);
  const labels = new Map(catalogue.map((p) => [p.key, p.label ?? p.description ?? p.key]));
  const name = view.member.name || view.member.email;
  const notes = [
    view.member.status === 'active' ? null : `${name} is suspended, so none of this works until they are let back in.`,
    view.orgNetworks ? 'Your organisation can be opened only from its own networks. That counts for them too.' : null,
    view.otherOrgShares ? 'Things shared with another organisation they belong to are not listed here.' : null,
  ].filter(Boolean);
  await readDialog({
    title: `What ${name} can see`, className: 'access-view',
    body: [
      el('p', { className: 'confirm-text', text: 'What you see here is their access only; nothing is opened. Access on a place also counts for everything inside it.' }),
      ...notes.map((text) => el('p', { className: 'muted', text })),
      view.places.length ? el('ul', { className: 'access-view-list' }, view.places.map((p) => placeBlock(p, labels)))
        : el('p', { text: `${name} can see nothing here yet.` }),
    ],
  });
}
