// Live alerts in the page: a bell in the top bar with the latest alerts, a short message in the
// corner for each new one, and (only if this person turns it on, on this computer) a desktop
// notification. Shown only when the server has live alerts set up. Server: src/alerts.
import { el } from '../dom.js';
import { icon } from '../icons.js';

const NOTIFY_KEY = 'nvr.alerts.notify';
const TOAST_MS = 8000;
const MAX_LIST = 50;

/** One line for an alert. @param {{ recorder: string, cameraNo: number|null, label: string, state: string }} a */
export function alertText(a) {
  const where = a.cameraNo ? `${a.recorder}, camera ${a.cameraNo}` : a.recorder;
  const ended = a.state === 'stop' ? ' ended' : '';
  return `${a.label}${ended} · ${where}`;
}

/** Whether a new alert gets a message and a notification (not the "ended" half of a pair). */
export const isNews = (a) => a.state !== 'stop';

/** Desktop notifications: chosen per computer, and only with the browser's permission. */
export function notifyPreference(storage = globalThis.localStorage, N = globalThis.Notification) {
  return Object.freeze({
    supported: typeof N === 'function',
    on: () => typeof N === 'function' && N.permission === 'granted' && storage?.getItem(NOTIFY_KEY) === '1',
    async turnOn() {
      if (typeof N !== 'function') return false;
      const permission = N.permission === 'granted' ? 'granted' : await N.requestPermission();
      if (permission !== 'granted') return false;
      storage?.setItem(NOTIFY_KEY, '1');
      return true;
    },
    turnOff: () => storage?.removeItem(NOTIFY_KEY),
  });
}

/**
 * @param {{ api: { alerts: () => Promise<object> }, tools: HTMLElement, before?: Node|null }} opts
 * @returns {Promise<object|null>} the server's alert overview, or null when alerts are off
 */
export async function startAlertCenter({ api, tools, before = null }) {
  const info = await api.alerts().catch(() => null);
  if (!info?.events) return info;
  const prefs = notifyPreference();
  let list = [...(info.recent ?? [])];
  let unseen = 0;
  const count = el('span', { className: 'alert-count', attrs: { hidden: '' } });
  const bell = el('button', { className: 'icon-btn alert-bell', attrs: { type: 'button', title: 'Live alerts', 'aria-label': 'Live alerts', 'aria-expanded': 'false' } }, [icon('bell'), count]);
  const items = el('ul', { className: 'alert-list' });
  const notifyBox = el('input', { attrs: { type: 'checkbox' } });
  notifyBox.checked = prefs.on();
  notifyBox.disabled = !prefs.supported;
  notifyBox.addEventListener('change', async () => {
    if (notifyBox.checked) notifyBox.checked = await prefs.turnOn();
    else prefs.turnOff();
  });
  const panel = el('div', { className: 'alert-panel', attrs: { hidden: '', role: 'dialog', 'aria-label': 'Live alerts' } }, [
    el('h2', { text: 'Live alerts' }), items,
    el('label', { className: 'alert-notify' }, [notifyBox, el('span', { text: 'Also show them as desktop notifications on this computer' })]),
  ]);
  const toasts = el('div', { className: 'alert-toasts', attrs: { 'aria-live': 'polite' } });
  const render = () => {
    items.replaceChildren(...(list.length ? list.map((a) => el('li', {}, [
      el('span', { text: alertText(a) }), el('time', { className: 'muted', text: new Date(a.receivedAt).toLocaleTimeString() }),
    ])) : [el('li', { className: 'muted', text: 'No alerts yet. Alerts come only from recorders whose Live alerts are on.' })]));
    count.textContent = String(unseen);
    count.hidden = unseen === 0;
  };
  bell.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    bell.setAttribute('aria-expanded', String(!panel.hidden));
    if (!panel.hidden) { unseen = 0; render(); }
  });
  const toast = (a) => {
    const node = el('div', { className: 'alert-toast', text: alertText(a) });
    toasts.append(node);
    setTimeout(() => node.remove(), TOAST_MS);
  };
  const source = new EventSource('api/alerts/stream');
  source.addEventListener('alert', (e) => {
    let a;
    try { a = JSON.parse(e.data); } catch { return; }
    list = [a, ...list].slice(0, MAX_LIST);
    if (isNews(a)) {
      if (panel.hidden) unseen += 1;
      toast(a);
      if (prefs.on()) new Notification('Live alert', { body: alertText(a), tag: a.id });
    }
    render();
  });
  tools.insertBefore(bell, before);
  document.body.append(panel, toasts);
  render();
  return info;
}
