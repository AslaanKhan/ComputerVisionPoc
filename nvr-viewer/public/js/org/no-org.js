/**
 * Someone signed in but in no organisation yet: they accepted a share by email, or left their last
 * org (spec §12.9). They have no org rights (caps NO_ORG_DOC), so Live, Recordings and the org's
 * Settings stay hidden; Home says so plainly and lists what is shared with them (GET /api/me/shared).
 * The Home page itself is hidden by CSS while this view stands in for it (body[data-no-org]).
 */
import { el } from '../dom.js';

/** "Front door, Shop floor (2 cameras)". Pure, for tests. @param {{ name?: string, cameras?: unknown[] }[]} recorders */
export function sharedRecordersText(recorders = []) {
  return recorders.map((r) => {
    const count = Array.isArray(r.cameras) ? r.cameras.length : 0;
    return `${r.name ?? 'A recorder'}${count ? ` (${count} ${count === 1 ? 'camera' : 'cameras'})` : ''}`;
  }).join(', ');
}

/**
 * What to say: in no organisation, or the one they have is closed to them. Pure, for tests.
 * @param {{ name: string, why: string }|null} [closed] @returns {{ title: string, text: string }}
 */
export function noOrgWords(closed) {
  if (closed?.why === 'suspended') return { title: `${closed.name} is suspended`, text: 'Nobody in it can use it for now. Its cameras and settings are kept, and it opens again here once it is active. Ask its owner about it.' };
  if (closed?.why === 'pending_deletion') return { title: `${closed.name} has been deleted`, text: 'It can still be restored for a short time. If this is a mistake, ask its owner or your provider soon.' };
  if (closed?.why === 'member_suspended') return { title: `Your access to ${closed.name} is paused`, text: 'Someone who manages its members paused it. Ask them to turn it on again; you keep this account and password.' };
  return { title: 'You\'re not in an organisation yet', text: 'You don\'t belong to an organisation, so there is nothing of your own to watch here. When an organisation adds you, it shows here.' };
}

/** The view, given the shares (or null while loading, or an Error). Pure DOM, for tests. */
export function noOrgView(shared, closed = null) {
  const words = noOrgWords(closed);
  const intro = el('p', { className: 'muted', text: words.text });
  let list;
  if (shared instanceof Error) list = el('p', { className: 'auth-message error', text: `Couldn't load what is shared with you. ${shared.message}` });
  else if (!shared) list = el('p', { className: 'muted', text: 'Loading what is shared with you…' });
  else if (!shared.length) list = el('p', { className: 'muted', text: 'Nothing is shared with you right now.' });
  else {
    list = el('ul', { className: 'no-org-shared', attrs: { 'aria-label': 'Shared with me' } }, shared.map((s) => el('li', {}, [
      el('strong', { text: s.org?.name ?? 'An organisation' }),
      el('span', { className: 'muted', text: s.recorders?.length ? ` · ${sharedRecordersText(s.recorders)}` : '' }),
    ])));
  }
  return el('div', { className: 'page home no-org-page' }, [
    el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'no-org-title' } }, [
      el('div', { className: 'home-block-head' }, [el('h2', { text: words.title, attrs: { id: 'no-org-title' } })]),
      intro,
      el('h3', { className: 'share-sub', text: 'Shared with me' }),
      list,
    ]),
  ]);
}

/**
 * @param {{ caps: { current: () => object|null }, api: { shared: () => Promise<object[]> },
 *   closed?: { name: string, why: string }|null, doc?: Document }} deps  closed: their org, closed to them now (/api/me)
 * @returns {{ element: HTMLElement }|null} null when the person is in an organisation
 */
export function startNoOrg({ caps, api, closed = null, doc = document }) {
  if (!caps.current()?.noOrg) return null;
  const home = doc.getElementById('section-home');
  if (!home) return null;
  doc.body.setAttribute('data-no-org', '');
  const holder = el('section', { className: 'section no-org-view', attrs: { 'aria-label': 'Home' } }, [noOrgView(null, closed)]);
  home.after(holder);
  api.shared()
    .then((shared) => holder.replaceChildren(noOrgView(shared, closed)))
    .catch((err) => holder.replaceChildren(noOrgView(err instanceof Error ? err : new Error(String(err)), closed)));
  return { element: holder };
}
