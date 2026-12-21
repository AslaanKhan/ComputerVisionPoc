// A recorder's Live alerts setting: off by default; an admin chooses kinds and turns them on.
// Turning them on changes the recorder ("Notify surveillance center" on the chosen kinds), so it
// asks first; turning them off puts the recorder's settings back. Server: src/alerts/live-alerts.js.
import { el } from '../dom.js';
import { confirmDialog, contentDialog } from '../ui-kit.js';

const STATUS_TEXT = Object.freeze({
  added: 'now notifies this app', already: 'already notified (left as it was)', 'not-kept': 'the recorder did not keep the change; put back',
  failed: 'could not be changed', restored: 'put back', differs: 'put back, but reads differently now',
  unchanged: 'already as it was', 'center-removed': 'changed on the recorder since; only the notification to this app was taken out',
  'changed-since': 'changed on the recorder since; left as it is',
});

/** One line per trigger of an answer. @param {{ trigger: string, status: string, message?: string }[]} results */
export const resultLines = (results) => results.map((r) => `${r.trigger}: ${STATUS_TEXT[r.status] ?? r.status}${r.message ? ` (${r.message})` : ''}`);

/**
 * @param {{ id: string, name: string }} nvr
 * @param {{ liveAlerts: Function, setLiveAlerts: Function }} api @param {{ key: string, label: string }[]} kinds
 */
export function openLiveAlerts(nvr, api, kinds) {
  const status = el('p', { className: 'muted', text: 'Reading this recorder\'s setting…' });
  const results = el('ul', { className: 'live-alert-results' });
  const boxes = kinds.map((k) => {
    const box = el('input', { attrs: { type: 'checkbox', value: k.key } });
    return { key: k.key, box, row: el('label', { className: 'check' }, [box, el('span', { text: k.label })]) };
  });
  const on = el('button', { className: 'btn btn-primary', text: 'Turn on', attrs: { type: 'button' } });
  const off = el('button', { className: 'btn btn-quiet', text: 'Turn off', attrs: { type: 'button' } });
  let confirmText = '';
  const show = (s) => {
    status.textContent = s.enabled ? `On for: ${kinds.filter((k) => s.types.includes(k.key)).map((k) => k.label).join(', ')}.` : 'Off.';
    if (s.changed?.length && !s.enabled) status.textContent += ' Some of the recorder\'s settings could not be put back yet; turn off again to retry.';
    boxes.forEach((b) => { b.box.checked = s.types.includes(b.key); });
    off.disabled = !s.enabled && !s.changed?.length;
  };
  const run = async (task) => {
    on.disabled = true; off.disabled = true;
    try {
      const done = await task();
      if (done) results.replaceChildren(...resultLines(done.results ?? []).map((t) => el('li', { text: t })));
      show(await api.liveAlerts(nvr.id));
    } catch (err) {
      status.textContent = err.message;
    } finally {
      on.disabled = false;
    }
  };
  on.addEventListener('click', () => run(async () => {
    const types = boxes.filter((b) => b.box.checked).map((b) => b.key);
    if (!types.length) { status.textContent = 'Choose at least one kind of alert.'; return null; }
    const ok = await confirmDialog({ title: 'Change the recorder?', text: confirmText, confirmLabel: 'Turn on', danger: true });
    return ok ? api.setLiveAlerts(nvr.id, { enabled: true, types, confirm: true }) : null;
  }));
  off.addEventListener('click', () => run(async () => {
    const ok = await confirmDialog({ title: 'Turn Live alerts off?', text: 'The recorder\'s event settings are put back as they were before alerts were turned on.', confirmLabel: 'Turn off' });
    return ok ? api.setLiveAlerts(nvr.id, { enabled: false }) : null;
  }));
  (async () => {
    try {
      const s = await api.liveAlerts(nvr.id);
      confirmText = s.confirmText;
      if (!s.available && !s.enabled) { status.textContent = s.reason; on.disabled = true; }
      else show(s);
    } catch (err) {
      status.textContent = err.message;
    }
  })();
  const body = el('div', { className: 'live-alerts-body' }, [
    el('p', { className: 'muted', text: 'Alerts appear under the bell in the top bar for everyone using this app. Desktop notifications are chosen by each person there.' }),
    status, el('div', { className: 'check-list' }, boxes.map((b) => b.row)), el('div', { className: 'actions' }, [on, off]), results,
  ]);
  return contentDialog({ title: `Live alerts — ${nvr.name}`, body });
}
