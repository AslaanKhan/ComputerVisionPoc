/**
 * Guest links (#/settings/links, spec §9.8, §12.3, T6.7): the organisation's share links, live and
 * ended, with what each opens, until when, how often it was opened, and Withdraw; New link… makes one.
 * Withdrawing ends the guests who are watching within 30 seconds.
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { confirmDialog } from '../ui-kit.js';
import { messageLine } from '../auth/form-kit.js';
import { newLinkDialog } from './link-dialog.js';

const PERM_WORDS = Object.freeze({ 'live.view': 'live', 'playback.view': 'recordings', 'exports.download': 'download', 'evidence.download': 'evidence download' });
const KIND_WORDS = Object.freeze({ camera: 'Camera', view: 'Saved view', clip: 'Saved video', evidence: 'Evidence pack' });
const when = (iso) => new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** "Camera Gate · live and recordings". */
export const linkWhat = (link) => `${KIND_WORDS[link.resource?.type] ?? 'Link'}${link.resource?.name ? ` ${link.resource.name}` : ''} · ${
  (link.permissions ?? []).map((p) => PERM_WORDS[p] ?? p).join(' and ')}`;

/** "Until 24 Dec, 18:00 · opened 3 of 10 times · password" or "Withdrawn 22 Dec, 10:00". */
export function linkState(link, now = Date.now()) {
  if (link.revokedAt) return `Withdrawn ${when(link.revokedAt)}`;
  const opened = link.maxUses ? `opened ${link.useCount} of ${link.maxUses} times` : `opened ${link.useCount} ${link.useCount === 1 ? 'time' : 'times'}`;
  const end = Date.parse(link.validUntil) <= now ? `Ended ${when(link.validUntil)}` : `Until ${when(link.validUntil)}`;
  return [end, opened, link.hasPassword ? 'password' : null, link.ipAllow?.length ? 'some networks only' : null].filter(Boolean).join(' · ');
}

/**
 * @param {HTMLElement} root
 * @param {{ api: ReturnType<typeof import('../org/org-api.js').createOrgApi>, caps: object, now?: () => number }} deps
 */
export function createLinksPage(root, { api, caps, now = Date.now }) {
  const message = messageLine();
  let links = [];
  const orgId = () => caps.current()?.org?.id;
  const page = (children) => root.replaceChildren(el('div', { className: 'page org-page' }, children));

  async function enter() {
    page([el('p', { className: 'muted', text: 'Loading guest links…' })]);
    try { links = await api.links(orgId()); render(); } catch (err) { page([el('p', { className: 'auth-message error', text: err.message })]); }
  }

  async function refresh(note) {
    try { links = await api.links(orgId()); render(); if (note) message.info(note); } catch (err) { message.error(err.message); }
  }

  async function withdraw(link) {
    const yes = await confirmDialog({ title: 'Withdraw guest link', text: 'The link stops working, and anyone watching through it is stopped within half a minute.', confirmLabel: 'Withdraw', danger: true });
    if (!yes) return;
    message.clear();
    try { await api.revokeLink(orgId(), link.id); await refresh('The link is withdrawn.'); } catch (err) { message.error(err.message); }
  }

  async function create() {
    message.clear();
    try { if (await newLinkDialog({ api, caps, orgId: orgId(), now })) await refresh('Guest link made.'); } catch (err) { message.error(err.message); }
  }

  function row(link) {
    const name = link.label || linkWhat(link);
    return el('li', { className: 'settings-item org-request' }, [
      el('div', { className: 'settings-item-text' }, [
        el('strong', { text: name }),
        link.label ? el('span', { className: 'muted', text: linkWhat(link) }) : null,
        el('span', { className: link.active ? 'org-live' : 'muted', text: linkState(link, now()) }),
      ]),
      link.active ? el('button', { className: 'btn btn-sm btn-quiet', text: 'Withdraw', attrs: { type: 'button', 'aria-label': `Withdraw the link ${name}` }, on: { click: () => withdraw(link) } }) : el('span'),
    ]);
  }

  function render() {
    const limit = caps.current()?.limits?.['limit.guestLinks'];
    const live = links.filter((l) => l.active);
    const full = Number.isFinite(limit?.max) && live.length >= limit.max;
    const add = el('button', { className: 'btn btn-primary btn-sm', attrs: { type: 'button' }, on: { click: create } }, [icon('plus', { size: 14 }), el('span', { text: 'New link…' })]);
    add.disabled = full;
    page([el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'links-title' } }, [
      el('div', { className: 'home-block-head' }, [el('h2', { text: 'Guest links', attrs: { id: 'links-title' } }), add]),
      el('p', { className: 'muted', text: `A guest link opens one camera or saved view without an account, for a limited time.${Number.isFinite(limit?.max) ? ` ${live.length} of ${limit.max} links in use.` : ''}` }),
      full ? el('p', { className: 'org-hint', text: 'You have as many live links as your plan allows. Withdraw one to make another.' }) : null,
      message.node,
      links.length ? el('ul', { className: 'settings-list' }, [...live, ...links.filter((l) => !l.active)].map(row)) : el('p', { className: 'muted', text: 'No guest links yet.' }),
    ])]);
  }

  return Object.freeze({ enter });
}
