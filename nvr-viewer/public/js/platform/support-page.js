/**
 * Platform console › Support sessions (spec §11.2, §11.7): live and past sessions in the staff
 * member's scope: who, which org, enter or "view as" (and whom), read-only or write, when, and how it
 * ended. A live session can be ended here: one's own, or anyone's with platform.orgs.manage.
 */
import { el } from '../dom.js';
import { confirmDialog } from '../ui-kit.js';
import { messageLine } from '../auth/form-kit.js';
import { uniqueId } from '../dialog-helpers.js';

const ENDED = Object.freeze({ ended: 'Ended', expired: 'Time ran out', revoked_by_platform: 'Ended by platform staff', revoked_by_org: 'Ended by the organisation' });

const time = (iso) => (iso ? new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');

/** Is the session still on at `now`? */
export const isLive = (s, now = Date.now()) => !s.endedAt && Date.parse(s.expiresAt) > now;

/** "View as Ravi Kumar" or "Enter". */
export const modeText = (s) => (s.mode === 'impersonate' ? `View as ${s.targetName ?? 'a member'}` : 'Enter');

/** "Live until 14:30", or how and when it ended. */
export function statusText(s, now = Date.now()) {
  if (isLive(s, now)) return `Live until ${time(s.expiresAt)}`;
  return `${ENDED[s.endedReason] ?? 'Ended'} ${time(s.endedAt ?? s.expiresAt)}`;
}

/**
 * @param {HTMLElement} root
 * @param {{ api: ReturnType<typeof import('./platform-api.js').createPlatformApi>, caps: object, now?: () => number }} deps
 */
export function createSupportPage(root, { api, caps, now = Date.now }) {
  const message = messageLine();
  let liveOnly = false;
  let sessions = [];
  let nextCursor = null;
  const page = (children) => root.replaceChildren(el('div', { className: 'page org-page plat-page' }, children));
  const meId = () => caps.current()?.user?.id;

  async function load(more = false) {
    const answer = await api.supportSessions({ ...(liveOnly ? { live: 'true' } : {}), ...(more && nextCursor ? { cursor: nextCursor } : {}) });
    sessions = more ? [...sessions, ...answer.items] : answer.items;
    nextCursor = answer.nextCursor;
  }

  async function enter() {
    page([el('p', { className: 'muted', text: 'Loading support sessions…' })]);
    try { await load(); render(); } catch (err) { page([el('p', { className: 'auth-message error', text: err.message })]); }
  }

  async function refresh(note) {
    try { await load(); render(); if (note) message.info(note); } catch (err) { message.error(err.message); }
  }

  function row(s) {
    const live = isLive(s, now());
    const canEnd = live && (s.staffUserId === meId() || caps.can('platform.orgs.manage'));
    return el('tr', { className: live ? 'plat-live' : '' }, [
      el('td', { className: 'org-cell-who', attrs: { 'data-label': 'Organisation' } }, [el('div', { className: 'org-who' }, [
        el('strong', { text: s.orgName ?? s.orgId }), el('span', { className: 'muted', text: s.staffName ?? '' }),
      ])]),
      el('td', { attrs: { 'data-label': 'What' }, text: [modeText(s), s.breakGlass ? 'Emergency access' : null].filter(Boolean).join(' · ') }),
      el('td', { attrs: { 'data-label': 'Access' }, text: s.writeAllowed ? 'Can change things' : 'Read-only' }),
      el('td', { attrs: { 'data-label': 'Reason', title: s.ticketRef ? `Ticket ${s.ticketRef}` : '' }, text: s.reason }),
      el('td', { attrs: { 'data-label': 'When' }, text: `${time(s.startedAt)} · ${statusText(s, now())}` }),
      el('td', { className: 'org-cell-actions' }, [canEnd ? el('button', {
        className: 'btn btn-sm btn-danger', text: 'End', attrs: { type: 'button', 'aria-label': `End the session in ${s.orgName ?? 'this org'}` }, on: { click: () => end(s) },
      }) : null]),
    ]);
  }

  function render() {
    const id = uniqueId('plat-live');
    const box = el('input', { attrs: { type: 'checkbox', id } });
    box.checked = liveOnly;
    box.addEventListener('change', async () => { liveOnly = box.checked; await refresh(); });
    const more = nextCursor ? el('button', { className: 'btn btn-sm btn-quiet', text: 'Show more', attrs: { type: 'button' }, on: { click: async () => { try { await load(true); render(); } catch (err) { message.error(err.message); } } } }) : null;
    page([el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'plat-support-title' } }, [
      el('div', { className: 'home-block-head' }, [
        el('h2', { text: 'Support sessions', attrs: { id: 'plat-support-title' } }),
        el('label', { className: 'check', attrs: { for: id } }, [box, el('span', { text: 'Live only' })]),
      ]),
      message.node,
      sessions.length ? el('div', { className: 'org-table-wrap' }, [el('table', { className: 'org-table' }, [
        el('thead', {}, [el('tr', {}, ['Organisation', 'What', 'Access', 'Reason', 'When'].map((t) => el('th', { text: t, attrs: { scope: 'col' } }))
          .concat(el('th', { attrs: { scope: 'col' } }, [el('span', { className: 'visually-hidden', text: 'Actions' })])))]),
        el('tbody', {}, sessions.map(row)),
      ])]) : el('p', { className: 'muted', text: liveOnly ? 'No live sessions.' : 'No support sessions yet.' }),
      more,
    ])]);
  }

  async function end(s) {
    const yes = await confirmDialog({ title: 'End support session', text: `${s.staffName ?? 'The staff member'} leaves ${s.orgName ?? 'the organisation'} at once.`, confirmLabel: 'End session', danger: true });
    if (!yes) return;
    message.clear();
    try {
      await api.endSupport(s.id);
      await refresh('The session has ended.');
    } catch (err) {
      message.error(err.message);
    }
  }

  return Object.freeze({ enter });
}
