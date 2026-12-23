// Drawing helpers for the Add-recorder dialog (dialog.js): the status box, the "Found …" card and
// the "Set this on the recorder" steps.
import { el } from './dom.js';
import { icon } from './icons.js';
import { describeFound } from './add-copy.js';
import { readRemoteAccess } from './add-api.js';
import { isLoopbackHost } from './loopback.js';
import { serverHost } from './app-info.js';

/** Renders the status box under the form: pending, success or error with tips. */
export function renderResult(box, kind, title, lines = []) {
  const mark = kind === 'pending'
    ? el('span', { className: 'add-spinner', attrs: { 'aria-hidden': 'true' } })
    : icon(kind === 'success' ? 'check-circle' : 'warning');
  const children = [el('div', { className: 'test-result-head' }, [mark, el('span', { text: title })])];
  if (lines.length) children.push(el('ul', {}, lines.map((line) => el('li', { text: line }))));
  box.hidden = false;
  box.className = `test-result add-result ${kind}`;
  box.replaceChildren(...children);
}

/** The "Found CP Plus recorder … · 4 cameras" card on step 2. */
export function renderFound(box, info, address) {
  const { title, detail } = describeFound(info);
  const sub = [detail, address].filter(Boolean).join(' · ');
  box.replaceChildren(
    icon('check-circle', { size: 18 }),
    el('div', { className: 'add-found-text' }, [el('strong', { text: title }), sub && el('span', { text: sub })]),
  );
}

/**
 * Fills the "Set this on the recorder" steps with this app's address and ports.
 * @returns {Promise<boolean>} true when this app takes Hikvision (ISUP) connections
 */
export async function renderSetup(ui) {
  const host = await serverHost();
  const isLoopback = isLoopbackHost(host);
  ui.setupHosts.forEach((node) => {
    node.textContent = isLoopback ? "this app's internet address (ask your installer)" : host;
    node.classList.toggle('is-missing', isLoopback);
  });
  [ui.setupPort, ui.setupIsupPort].forEach((node) => {
    node.textContent = 'checking…';
    node.classList.add('is-missing');
  });
  const access = await readRemoteAccess();
  const info = access?.autoConnect ?? null;
  const known = Boolean(info?.enabled && info.port);
  ui.setupPort.textContent = known ? String(info.port)
    : info && !info.enabled ? 'connections from other sites are turned off in this app; ask your installer'
      : 'ask your installer for the port';
  ui.setupPort.classList.toggle('is-missing', !known);
  const isup = access?.isup ?? null;
  const isupOn = Boolean(isup?.enabled && isup.port);
  ui.setupIsupPort.textContent = isupOn ? String(isup.port)
    : 'Hikvision connections are turned off in this app; ask your installer';
  ui.setupIsupPort.classList.toggle('is-missing', !isupOn);
  return isupOn;
}
