/**
 * Sharing (#/settings/sharing, spec §13 "Grants and sharing", T6.5): every share in the organisation,
 * grouped by what is shared, with Change… and Remove; and "Share the whole organisation…". Sites and
 * recorders are shared from the Sites page, where each has its own Share….
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { messageLine } from '../auth/form-kit.js';
import { uniqueId } from '../dialog-helpers.js';
import { editGrant, openShareDialog, removeGrant } from './share-dialog.js';
import { conditionsText, resourceWords, subjectWords } from './share-model.js';

const ORDER = Object.freeze({ org: 0, site: 1, recorder: 2, camera: 3 });

/** Grants grouped by what they share: the whole org first, then sites, recorders, cameras, by name. */
export function groupByResource(grants) {
  const groups = new Map();
  for (const g of grants) {
    const k = `${g.resource?.type}:${g.resource?.id}`;
    groups.set(k, { resource: g.resource, grants: [...(groups.get(k)?.grants ?? []), g] });
  }
  return [...groups.values()].sort((a, b) => (ORDER[a.resource?.type] ?? 9) - (ORDER[b.resource?.type] ?? 9)
    || String(a.resource?.name ?? '').localeCompare(String(b.resource?.name ?? '')));
}

/**
 * @param {HTMLElement} root
 * @param {{ api: ReturnType<typeof import('../org/org-api.js').createOrgApi>, caps: object }} deps
 */
export function createSharingPage(root, { api, caps }) {
  const message = messageLine();
  let grants = [];
  let roles = [];
  const org = () => caps.current()?.org ?? {};
  const page = (children) => root.replaceChildren(el('div', { className: 'page org-page org-cards' }, children));

  async function load() {
    [grants, roles] = await Promise.all([api.grants(org().id), api.roles(org().id)]);
  }

  async function enter() {
    page([el('p', { className: 'muted', text: 'Loading shares…' })]);
    try { await load(); render(); } catch (err) { page([el('p', { className: 'auth-message error', text: err.message })]); }
  }

  async function refresh(note) {
    try { await load(); render(); if (note) message.info(note); } catch (err) { message.error(err.message); }
  }

  const act = (fn, note) => async () => {
    message.clear();
    try { if (await fn()) await refresh(note); } catch (err) { message.error(err.message); }
  };

  function grantRow(g) {
    const who = subjectWords(g.subject);
    return el('li', { className: 'settings-item org-request' }, [
      el('div', { className: 'settings-item-text' }, [
        el('strong', { text: who }),
        el('span', { className: 'muted', text: [g.role?.name, ...conditionsText(g)].filter(Boolean).join(' · ') }),
        g.note ? el('span', { className: 'muted', text: g.note }) : null,
      ]),
      el('div', { className: 'org-request-actions' }, [
        el('button', { className: 'btn btn-sm', text: 'Change…', attrs: { type: 'button', 'aria-label': `Change the access of ${who} to ${resourceWords(g.resource ?? {})}` },
          on: { click: act(() => editGrant({ api, caps, orgId: org().id, roles, grant: g }), 'Saved.') } }),
        el('button', { className: 'btn btn-sm btn-quiet', text: 'Remove', attrs: { type: 'button', 'aria-label': `Remove the access of ${who} to ${resourceWords(g.resource ?? {})}` },
          on: { click: act(() => removeGrant({ api, orgId: org().id, grant: g }), 'Access removed.') } }),
      ]),
    ]);
  }

  function resourceBlock({ resource, grants: list }) {
    const titleId = uniqueId('share-res');
    const words = resourceWords(resource ?? {});
    return el('section', { className: 'home-block org-card', attrs: { 'aria-labelledby': titleId } }, [
      el('div', { className: 'home-block-head' }, [el('h2', { text: words.charAt(0).toUpperCase() + words.slice(1), attrs: { id: titleId } })]),
      el('ul', { className: 'settings-list' }, list.map(grantRow)),
    ]);
  }

  function render() {
    const shareOrg = el('button', { className: 'btn btn-primary btn-sm', attrs: { type: 'button' },
      on: { click: act(() => openShareDialog({ api, caps, orgId: org().id, resource: { type: 'org', id: org().id, name: org().name } }), 'Sharing saved.') },
    }, [icon('share-network', { size: 14 }), el('span', { text: 'Share the whole organisation…' })]);
    page([
      el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'share-title' } }, [
        el('div', { className: 'home-block-head' }, [el('h2', { text: 'Sharing', attrs: { id: 'share-title' } }), shareOrg]),
        el('p', { className: 'muted', text: 'Shares give someone a role on one place: a site, a recorder, a camera or everything. Share a site or a recorder from its Share… on the Sites page.' }),
        message.node,
        grants.length ? null : el('p', { className: 'muted', text: 'Nothing is shared yet.' }),
      ]),
      ...groupByResource(grants).map(resourceBlock),
    ]);
  }

  return Object.freeze({ enter });
}
