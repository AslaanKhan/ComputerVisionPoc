import { el } from './dom.js';
import { icon } from './icons.js';
import { api } from './api.js';
import { isAdmin, setAdmin, onAdminChange } from './admin.js';
import { createSummary } from './diag-summary.js';
import { createTools } from './diag-tools.js';
import { refreshStates } from './diag-health.js';
import { FEATURE, featureOn } from './features.js';

const REFRESH_MS = 4000;
const PROBLEM_LOG_LIMIT = 300;
const TITLE_ID = 'diag-title';
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

/**
 * The "Status & help" drawer. Everyday view: how the recorders are doing, recent problems in
 * plain words and what the lights mean. With "Show technical tools" on (admin mode) it adds
 * logs, reconnect and the command console. Builds its own DOM and appends it to the body.
 * @returns {{ toggle: () => void, close: () => void }}
 */
export function createDiagnostics() {
  let open = false;
  let timer = null;
  let opener = null;
  let healthRunning = false;

  const summary = createSummary();
  const tools = createTools();
  const adminSwitch = createAdminSwitch();
  // The Motion lab is internal: its switch exists only where the server turns the AI lab on.
  const labSlot = el('div', { className: 'diag-lab-slot', attrs: { hidden: '' } });

  const closeBtn = el('button', {
    className: 'icon-btn', attrs: { type: 'button', title: 'Close', 'aria-label': 'Close status and help' },
    on: { click: () => hide() },
  }, [icon('x', { size: 16 })]);

  const title = el('h2', { className: 'diag-title', text: 'Status & help', attrs: { id: TITLE_ID, tabindex: '-1' } });
  const drawer = el('aside', {
    className: 'diagnostics diag-drawer',
    attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': TITLE_ID, 'aria-hidden': 'true', inert: '' },
    on: { keydown: trapFocus },
  }, [
    el('header', { className: 'diag-head' }, [title, closeBtn]),
    el('div', { className: 'diag-body' }, [summary.node, labSlot, tools.node]),
    adminSwitch.node,
  ]);
  const backdrop = el('div', { className: 'diag-backdrop', on: { click: () => hide() } });
  document.body.append(backdrop, drawer);

  function applyMode() {
    const on = isAdmin();
    tools.node.hidden = !on;
    labSlot.hidden = !on || !labSlot.firstChild;
    adminSwitch.sync(on);
  }

  async function refreshTools() {
    try {
      tools.setRecorders(await api.listNvrs());
    } catch { /* the select keeps its last list */ }
    await tools.refresh();
  }

  async function refreshProblems() {
    try {
      const { entries } = await api.logs({ limit: PROBLEM_LOG_LIMIT });
      if (open) summary.setProblems(entries ?? []);
    } catch (err) {
      if (open) summary.setError(err.message);
    }
  }

  async function refreshRecorders() {
    if (healthRunning) return;
    healthRunning = true;
    try {
      const nvrs = await api.listNvrs();
      if (isAdmin()) tools.setRecorders(nvrs);
      await refreshStates(nvrs, (states) => { if (open) summary.setRecorders(states); }, () => !open);
    } catch (err) {
      if (open) summary.setError(err.message);
    } finally {
      healthRunning = false;
    }
  }

  function tick() {
    if (!open) return;
    refreshRecorders();
    refreshProblems();
    if (isAdmin()) tools.refresh();
  }

  function show() {
    open = true;
    opener = document.activeElement;
    drawer.removeAttribute('inert');
    drawer.setAttribute('aria-hidden', 'false');
    drawer.classList.add('on');
    backdrop.classList.add('on');
    applyMode();
    title.focus();
    tick();
    timer = setInterval(tick, REFRESH_MS);
  }

  function hide() {
    if (!open) return;
    open = false;
    drawer.classList.remove('on');
    backdrop.classList.remove('on');
    drawer.setAttribute('aria-hidden', 'true');
    drawer.setAttribute('inert', '');
    if (timer) { clearInterval(timer); timer = null; }
    if (opener && typeof opener.focus === 'function' && opener.isConnected) opener.focus();
    opener = null;
  }

  /** Keeps Tab inside the open drawer. @param {KeyboardEvent} e */
  function trapFocus(e) {
    if (e.key !== 'Tab') return;
    const items = [...drawer.querySelectorAll(FOCUSABLE)].filter((n) => n.offsetParent !== null);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && (document.activeElement === first || document.activeElement === title)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  onAdminChange((on) => {
    applyMode();
    if (on && open) refreshTools();
  });
  applyMode();
  addLabSwitch(labSlot, () => hide()).then(applyMode);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && open) hide(); });

  return { toggle: () => (open ? hide() : show()), close: hide };
}

/**
 * Puts the Motion lab switch in its slot when the server has the AI lab on; otherwise the lab's code
 * is never loaded and the slot stays empty.
 * @param {HTMLElement} slot @param {() => void} onTurnedOn
 */
async function addLabSwitch(slot, onTurnedOn) {
  if (!(await featureOn(FEATURE.AI_LAB))) return;
  try {
    slot.replaceChildren(createLabSwitch(await import('./lab/lab-toggle.js'), onTurnedOn).node);
  } catch { /* no lab switch: the rest of the drawer works without it */ }
}

/**
 * The Motion lab switch (with the technical tools): shows, live on the selected camera, how movement
 * is spotted, identified and followed. Turning it on closes the drawer so the camera is visible.
 * @param {{ isLabOn: () => boolean, onLabChange: (fn: (on: boolean) => void) => void, setLabOn: (on: boolean) => void }} toggle
 * @param {() => void} onTurnedOn
 */
function createLabSwitch({ isLabOn, onLabChange, setLabOn }, onTurnedOn) {
  const input = el('input', {
    className: 'diag-switch-input',
    attrs: { type: 'checkbox', role: 'switch', id: 'diag-lab-switch', 'aria-describedby': 'diag-lab-help' },
    on: { change: (e) => { setLabOn(e.target.checked); if (e.target.checked) onTurnedOn(); } },
  });
  onLabChange((on) => { input.checked = on; });
  input.checked = isLabOn();
  const node = el('section', { className: 'diag-section', attrs: { 'aria-labelledby': 'diag-lab-title' } }, [
    el('h3', { className: 'diag-subhead', text: 'Motion lab (try-out)', attrs: { id: 'diag-lab-title' } }),
    el('label', { className: 'diag-switch', attrs: { for: 'diag-lab-switch' } }, [
      input,
      el('span', { className: 'diag-switch-track', attrs: { 'aria-hidden': 'true' } }),
      el('span', { className: 'diag-switch-label', text: 'Motion lab on the selected camera' }),
    ]),
    el('p', {
      className: 'diag-switch-help', attrs: { id: 'diag-lab-help' },
      text: 'Shows step by step how movement is spotted, identified and followed: change, foreground, movement arrows, '
        + 'objects and tracking. Runs in this browser only; nothing is sent or saved.',
    }),
  ]);
  return { node };
}

/** The "Show technical tools" switch at the bottom of the drawer. */
function createAdminSwitch() {
  const input = el('input', {
    className: 'diag-switch-input',
    attrs: { type: 'checkbox', role: 'switch', id: 'diag-admin-switch', 'aria-describedby': 'diag-admin-help' },
    on: { change: (e) => setAdmin(e.target.checked) },
  });
  const node = el('footer', { className: 'diag-foot' }, [
    el('label', { className: 'diag-switch', attrs: { for: 'diag-admin-switch' } }, [
      input,
      el('span', { className: 'diag-switch-track', attrs: { 'aria-hidden': 'true' } }),
      el('span', { className: 'diag-switch-label', text: 'Show technical tools' }),
    ]),
    el('p', { className: 'diag-switch-help', text: 'For installers: logs, reconnect and the command console.', attrs: { id: 'diag-admin-help' } }),
  ]);
  return { node, sync: (on) => { input.checked = on; } };
}
