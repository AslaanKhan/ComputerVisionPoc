/**
 * The support banner (spec §11.2, §13): fixed at the top of every page while platform staff are in
 * this org (an "enter" session) or viewing as someone (impersonation). It says whose org, whether
 * changes are allowed, and the time left, with "Request write access" and "Leave". It can't be
 * dismissed. With sign-in off, or in a person's own session, it never appears.
 *
 * Assumption (§8.5 gives no id): the capability document's `support.id` names the session for
 * POST /api/platform/support-sessions/:id/elevate and …/end. Without it, both buttons stay hidden.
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
  if (!support) return null;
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
    who,
    access: support.writeAllowed ? 'Changes allowed' : 'Read-only',
    left,
    canAskWrite: !support.writeAllowed && Boolean(support.id) && !ended,
    canLeave: Boolean(support.id),
    ended,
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
  const banner = el('div', { className: 'support-banner', attrs: { role: 'region', 'aria-label': 'Support session', hidden: '' } }, [
    icon('lifebuoy', { size: 16 }), text, note, el('span', { className: 'support-banner-actions' }, [askButton, leaveButton]),
  ]);
  document.body.prepend(banner);

  const sessionPath = () => `api/platform/support-sessions/${encodeURIComponent(caps.current()?.support?.id ?? '')}`;

  function render() {
    const view = bannerView(caps.current(), now());
    banner.hidden = !view;
    document.body.toggleAttribute('data-support', Boolean(view));
    if (!view) return;
    text.replaceChildren(el('strong', { text: view.who }), el('span', { text: ` · ${view.access}${view.left ? ` · ${view.left}` : ''}` }));
    askButton.hidden = !view.canAskWrite;
    leaveButton.hidden = !view.canLeave;
  }

  async function askWrite() {
    const reason = await ask({
      title: 'Request write access', label: 'Why do you need to make changes?', confirmLabel: 'Request',
      hint: 'This is recorded in the organisation\'s audit log.', maxLength: 200,
    });
    if (!reason) return;
    try {
      await request('POST', `${sessionPath()}/elevate`, { reason });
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
