import { el } from './dom.js';
import { icon } from './icons.js';
import { HEALTH_INTERVAL_MS, healthNotice } from './health.js';
import { countCameras } from './sidebar.js';
import { layoutFigure } from './layout-menu.js';
import { choiceLabel } from './shapes.js';

const $ = (id) => document.getElementById(id);
const DOWN = new Set(['offline', 'auth']);
const SNAPSHOT_TIP = 'Live video is not running on this server, so each camera shows a fresh picture every 2 seconds.';

/**
 * Top bar: how many recorders and cameras are up, and whether pictures are live.
 * @param {{ nvrs: object[], nvrsLoaded: boolean, cameras: Record<string, object[]>, health: Record<string, object>,
 *   media: { running: boolean, reason: string }, admin: boolean }} s
 */
export function renderTopbar(s) {
  const summary = $('context');
  if (!s.nvrsLoaded || !s.nvrs.length) {
    summary.replaceChildren(el('span', { className: 'context-empty', text: s.nvrsLoaded ? 'No recorders yet' : 'Loading…' }));
  } else {
    const down = s.nvrs.filter((n) => DOWN.has(s.health[n.id]?.status)).length;
    const counts = countCameras(Object.values(s.cameras).flat());
    // Single cameras added on their own make "recorders" wrong; call the mix "devices".
    const noun = s.nvrs.some((n) => n.deviceKind === 'camera') ? 'device' : 'recorder';
    const recorders = `${s.nvrs.length} ${noun}${s.nvrs.length === 1 ? '' : 's'}`;
    const cams = counts.total ? `${counts.total - counts.offline}/${counts.total} cameras working` : '';
    const tone = down ? 'offline' : counts.offline ? 'warn' : 'online';
    const title = [down ? `${down} ${noun}${down === 1 ? ' is' : 's are'} not responding.` : `Every ${noun} answers.`,
      counts.offline ? `${counts.offline} camera${counts.offline === 1 ? ' is' : 's are'} offline.` : ''].filter(Boolean).join(' ');
    summary.replaceChildren(el('span', { className: `state ${tone}`, attrs: { title } }, [[recorders, cams].filter(Boolean).join(' · ')]));
  }
  const chip = $('media-status');
  const live = s.media.running;
  chip.className = `chip ${live ? 'live' : 'quiet'}`;
  chip.replaceChildren(icon(live ? 'broadcast' : 'image', { size: 14 }), live ? 'Live video' : 'Pictures every 2 s');
  chip.title = live ? 'Cameras play live video where the recorder allows it; the others show a picture every 2 s.' : `${SNAPSHOT_TIP}${s.admin && s.media.reason ? `\n${s.media.reason}` : ''}`;
}

/**
 * Wall toolbar: view name, layout, quality, pause/play and pages.
 * @param {{ label: string, shape: import('./shapes.js').LayoutChoice, quality: string, page: number, pages: number,
 *   enlarged: boolean, paused: { paused: number, playing: number } }} t
 *   paused: how many of the known cameras are paused and how many play.
 */
export function renderToolbar(t) {
  $('view-btn-label').textContent = t.label;
  const layoutName = choiceLabel(t.shape);
  if ($('layout-btn').dataset.shape !== JSON.stringify(t.shape)) {
    $('layout-btn').dataset.shape = JSON.stringify(t.shape);
    $('layout-btn-figure').replaceChildren(layoutFigure(t.shape, { height: 14 }));
    $('layout-btn-label').textContent = layoutName;
    $('layout-btn').title = `Layout: ${layoutName}. Pick another, or draw your own`;
  }
  document.querySelectorAll('[data-quality]').forEach((b) => {
    const on = b.dataset.quality === t.quality;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
    b.disabled = t.enlarged; // an enlarged camera always shows high quality
  });
  const { paused = 0, playing = 0 } = t.paused ?? {};
  $('pause-all-btn').disabled = playing === 0;
  $('play-all-btn').disabled = paused === 0;
  const count = $('paused-count');
  count.hidden = paused === 0;
  count.textContent = String(paused);
  $('play-all-btn').title = paused
    ? `Play the ${paused} paused camera${paused === 1 ? '' : 's'} again`
    : 'No camera is paused';
  $('pager').hidden = t.pages < 2;
  $('page-label').textContent = `${t.page + 1} / ${t.pages}`;
  $('page-prev').disabled = t.page === 0;
  $('page-next').disabled = t.page >= t.pages - 1;
  $('back-btn').hidden = !t.enlarged;
}

/**
 * The one notice above the wall: recorders on the wall that do not answer come first,
 * because they explain every other symptom; otherwise the latest message.
 * @param {{ nvrs: object[], health: Record<string, object>, lastSeen: Record<string, number>,
 *   message: { kind: string, text: string }|null }} s
 * @param {Set<string>} wallIds  recorders with a camera on the wall
 * @param {{ onCheck: (id?: string) => void, onDismiss: () => void }} handlers
 */
export function renderNotice(s, wallIds, { onCheck, onDismiss }) {
  const box = $('message');
  const down = s.nvrs.filter((n) => wallIds.has(n.id) && ['offline', 'auth', 'error'].includes(s.health[n.id]?.status));
  let notice = null;
  if (down.length === 1) {
    const [nvr] = down;
    const health = healthNotice(s.health[nvr.id], { name: nvr.name, lastSeenAt: s.lastSeen[nvr.id] ?? null });
    notice = health && { ...health, check: () => onCheck(nvr.id) };
  } else if (down.length > 1) {
    const names = down.map((n) => n.name).join(', ');
    notice = { kind: 'error', text: `${down.length} recorders are not responding: ${names}. Checking again every ${HEALTH_INTERVAL_MS / 1000} seconds.`, check: () => onCheck() };
  }
  notice = notice ?? s.message;
  box.hidden = !notice;
  if (!notice) return;
  box.className = `notice ${notice.kind}`;
  const action = notice.check
    ? el('button', { className: 'btn btn-quiet btn-sm', attrs: { type: 'button' }, on: { click: notice.check } },
      [icon('arrows-clockwise', { size: 14 }), 'Check now'])
    : el('button', { className: 'icon-btn', attrs: { type: 'button', title: 'Dismiss', 'aria-label': 'Dismiss' }, on: { click: onDismiss } }, [icon('x', { size: 14 })]);
  box.replaceChildren(
    icon(notice.kind === 'error' ? (notice.check ? 'wifi-slash' : 'warning') : 'info'),
    el('span', { className: 'notice-text', text: notice.text }),
    action,
  );
}
