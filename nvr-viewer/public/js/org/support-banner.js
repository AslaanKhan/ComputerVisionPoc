/**
 * The support banner (spec §11.2, §13): fixed at the top of every page while platform staff are in
 * this org (an "enter" session) or viewing as someone (impersonation). It says whose org, whether
 * changes are allowed, and the time left, with "Request write access" and "Leave". It can't be
 * dismissed. With sign-in off, or in a person's own session, it never appears.
 *
 * Assumption (§8.5 gives no id): the capability document's `support.id` names the session for
 * POST /api/platform/support-sessions/:id/elevate and …/end. Without it, both buttons stay hidden.
 *
 * Break-glass (§11.6) turns it red: for the staff member in a break-glass session (`support.breakGlass`),
 * and, for the organisation's own people, after one (`breakGlass: {at, staffName, endedAt}` in the
 * capability document, for 30 days; assumed, "Needs server" in §12.9). The org's notice has no buttons
 * but a link to Settings › Support access.
 *
 * Outside the org's approved networks (`blocked: 'IP_NOT_ALLOWED'` in the capability document), the same
 * place says so in plain words, without buttons: otherwise the app would just look empty.
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';

const MINUTE_MS = 60_000;
const TICK_MS = 15_000;

/**
 * What the banner says. Pure, for tests.
 * @param {object|null} doc  the capability document
 * @param {number} nowMs
 * @returns {null|{ who: string, access: string, left: string, canAskWrite: boolean, canLeave: boolean, ended: boolean }}
 */
export function bannerView(doc, nowMs) {
  const support = doc?.support;
  if (!support) return blockedView(doc) ?? noticeView(doc);
  const org = doc.org?.name || 'this organisation';
  const who = support.mode === 'impersonate'
    ? `Viewing ${org} as ${doc.user?.name || doc.user?.email || 'a member'}`
    : `Support session in ${org}`;
  const msLeft = Date.parse(support.expiresAt ?? '') - nowMs;
  const ended = Number.isFinite(msLeft) && msLeft <= 0;
  let left = '';
  if (ended) left = 'Ended';
  else if (Number.isFinite(msLeft)) {
    const minutes = Math.ceil(msLeft / MINUTE_MS);
    left = minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min left` : `${minutes} min left`;
  }
  return {
    who: support.breakGlass ? `Break-glass: ${who}` : who,
    alarm: support.breakGlass === true,
    notice: false,
    access: support.writeAllowed ? 'Changes allowed' : 'Read-only',
    left,
    canAskWrite: !support.writeAllowed && Boolean(support.id) && !ended,
    canLeave: Boolean(support.id),
    ended,
  };
}

const day = (iso) => new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });

/** Why the capability document allows nothing here (`blocked`), in words a person can act on. */
const BLOCKED_WORDS = Object.freeze({
  IP_NOT_ALLOWED: 'Your organisation only allows access from approved networks. You\'re on a different network right now.',
});

/** The notice when the org refuses this request outright (its IP list), or null. @param {object|null} doc */
function blockedView(doc) {
  const words = BLOCKED_WORDS[doc?.blocked];
  if (!words) return null;
  return { who: words, alarm: false, notice: false, blocked: true, access: '', left: '', canAskWrite: false, canLeave: false, ended: false };
}

/** The organisation's red notice after a break-glass entry, or null. @param {object|null} doc */
function noticeView(doc) {
  const glass = doc?.breakGlass;
  if (!glass?.at || doc?.mode === 'guest') return null;
  const who = glass.staffName || 'Platform support';
  return {
    who: `${who} entered ${doc.org?.name || 'this organisation'} on ${day(glass.at)} without your approval (break-glass)`,
    alarm: true, notice: true, access: '', left: '', canAskWrite: false, canLeave: false, ended: false,
  };
}

/**
 * @param {{ caps: { current: () => object|null, onChange: (fn: Function) => Function, reload: () => Promise<void> },
 *   request: (method: string, url: string, body?: unknown) => Promise<any>,
 *   onSupportReadOnly: (fn: () => void) => Function,
 *   ask: (opts: object) => Promise<string|null>, onLeft: () => void, now?: () => number }} deps
 */
export function startSupportBanner({ caps, request, onSupportReadOnly, ask, onLeft, now = Date.now }) {
  const text = el('span', { className: 'support-banner-text' });
  const note = el('span', { className: 'support-banner-note', attrs: { role: 'status', 'aria-live': 'polite' } });
  const askButton = el('button', { className: 'btn btn-sm', text: 'Request write access', attrs: { type: 'button' }, on: { click: () => askWrite() } });
  const leaveButton = el('button', { className: 'btn btn-sm', text: 'Leave', attrs: { type: 'button' }, on: { click: () => leave() } });
  const details = el('a', { className: 'btn btn-sm', text: 'Details', attrs: { href: '#/settings/security' } });
  const banner = el('div', { className: 'support-banner', attrs: { role: 'region', 'aria-label': 'Support session', hidden: '' } }, [
    icon('lifebuoy', { size: 16 }), text, note, el('span', { className: 'support-banner-actions' }, [askButton, leaveButton, details]),
  ]);
  document.body.prepend(banner);

  const sessionPath = () => `api/platform/support-sessions/${encodeURIComponent(caps.current()?.support?.id ?? '')}`;

  function render() {
    const view = bannerView(caps.current(), now());
    banner.hidden = !view;
    document.body.toggleAttribute('data-support', Boolean(view));
    if (!view) return;
    banner.classList.toggle('support-banner-alarm', view.alarm);
    banner.setAttribute('aria-label', view.blocked ? 'Network notice' : view.notice ? 'Break-glass notice' : 'Support session');
    const rest = [view.access, view.left].filter(Boolean).join(' · ');
    text.replaceChildren(el('strong', { text: view.who }), rest ? el('span', { text: ` · ${rest}` }) : '');
    askButton.hidden = !view.canAskWrite;
    leaveButton.hidden = !view.canLeave;
    details.hidden = !view.notice;
  }

  // Where the org approves support access, write needs its own approval: the first request answers 202
  // {approvalRequestId}; asking again once an approver said yes sends that id, which switches write on.
  let waiting = null; // { sessionId, id }

  const elevate = (reason) => {
    const sessionId = caps.current()?.support?.id;
    const kept = waiting?.sessionId === sessionId ? waiting.id : null;
    return request('POST', `${sessionPath()}/elevate`, kept ? { reason, approvalRequestId: kept } : { reason })
      .catch((err) => {
        if (!kept || err?.code !== 'APPROVAL_INVALID') throw err;
        waiting = null; // denied, expired or used: ask afresh
        return request('POST', `${sessionPath()}/elevate`, { reason });
      });
  };

  async function askWrite() {
    const reason = await ask({
      title: 'Request write access', label: 'Why do you need to make changes?', confirmLabel: 'Request',
      hint: 'This is recorded in the organisation\'s audit log.', maxLength: 500,
    });
    if (!reason) return;
    try {
      const answer = await elevate(reason);
      if (answer?.approvalRequestId) {
        waiting = { sessionId: caps.current()?.support?.id, id: answer.approvalRequestId };
        note.textContent = 'This organisation approves changes first. Its owners have been asked; '
          + 'request write access again once they have said yes.';
        return;
      }
      waiting = null;
      note.textContent = 'Write access is on.';
      await caps.reload();
    } catch (err) {
      note.textContent = err.message;
    }
  }

  async function leave() {
    try {
      await request('POST', `${sessionPath()}/end`, {});
      onLeft();
    } catch (err) {
      note.textContent = err.message;
    }
  }

  caps.onChange(render);
  onSupportReadOnly(() => {
    note.textContent = 'This session is read-only, so that change wasn\'t made.';
    banner.classList.remove('support-banner-pulse');
    banner.getBoundingClientRect?.();
    banner.classList.add('support-banner-pulse');
  });
  const timer = setInterval(() => {
    render();
    if (bannerView(caps.current(), now())?.ended) caps.reload();
  }, TICK_MS);
  render();
  return Object.freeze({ element: banner, render, stop: () => clearInterval(timer) });
}
