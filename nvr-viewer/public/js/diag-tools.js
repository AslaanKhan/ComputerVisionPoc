import { el } from './dom.js';
import { api } from './api.js';
import { createLiveStarts } from './diag-live.js';

const LEVELS = Object.freeze(['all', 'INFO', 'WARN', 'ERROR']);
const LOG_LIMIT = 300;
const SEARCH_DEBOUNCE_MS = 250;
const RECONNECT_TEXT = Object.freeze({
  direct: 'Connection dropped. The app logs in again on its own within a few seconds.',
  'auto-connect': 'Connection dropped. The recorder connects back on its own, usually within a minute.',
  idle: 'There was no open connection to drop. The app connects again when it is needed.',
  'http-cache': 'Saved login cleared. The app logs in again on its next request.',
});
const COMMON_METHODS = Object.freeze([
  'magicBox.getDeviceType', 'magicBox.getSoftwareVersion', 'magicBox.getSerialNo',
  'LogicDeviceManager.getCameraState', 'configManager.getConfig', 'configManager.getMemberNames', 'global.getCurrentTime',
]);

let fieldSeq = 0;
const nextId = (name) => `diag-${name}-${(fieldSeq += 1)}`;

/** A visible label plus its control. */
function field(labelText, control) {
  const id = control.id || nextId('field');
  control.id = id;
  return el('div', { className: 'diag-field' }, [el('label', { text: labelText, attrs: { for: id } }), control]);
}

const sectionHead = (id, text) => el('h3', { className: 'diag-subhead', text, attrs: { id } });

/**
 * Whether the server offers the command console (/api/status, NVR_APP_RPC_CONSOLE=1).
 * @param {{ rpcConsole?: { enabled?: boolean } }|null|undefined} status @returns {boolean}
 */
export const rpcConsoleEnabled = (status) => status?.rpcConsole?.enabled === true;

/**
 * Technical tools for installers (admin mode only): overview numbers, live start times, filterable logs,
 * reconnect, and the raw command (RPC) console.
 * @returns {{ node: HTMLElement, setRecorders: (nvrs: Array<{ id: string, name: string, vendor: string }>) => void,
 *   refresh: () => Promise<void> }}
 */
export function createTools() {
  const overview = createOverview();
  const logs = createLogs(() => refresh());
  const control = createControl();
  const liveStarts = createLiveStarts();
  const node = el('div', { className: 'diag-tools' }, [overview.node, liveStarts.node, logs.node, control.node, control.consoleNode]);
  control.consoleNode.hidden = true; // shown once the server says the console is on

  async function refresh() {
    const [diag, entries, status] = await Promise.allSettled([api.diagnostics(), logs.fetch(), api.status(), liveStarts.refresh()]);
    control.consoleNode.hidden = !(status.status === 'fulfilled' && rpcConsoleEnabled(status.value));
    if (diag.status === 'fulfilled') overview.render(diag.value);
    if (entries.status === 'fulfilled') logs.render(entries.value);
    else logs.showError(entries.reason?.message || 'Logs could not be loaded.');
  }

  return { node, setRecorders: control.setRecorders, refresh };
}

function createOverview() {
  const grid = el('dl', { className: 'diag-insights' });
  const node = el('section', { className: 'diag-section', attrs: { 'aria-labelledby': 'diag-overview-title' } }, [
    sectionHead('diag-overview-title', 'Overview'), grid,
  ]);
  const stat = (label, value, tone = '') => el('div', { className: `diag-stat ${tone}` }, [
    el('dt', { className: 'diag-stat-label', text: label }),
    el('dd', { className: 'diag-stat-value', text: String(value ?? '–') }),
  ]);
  function render(d) {
    const s = d.sessions || {};
    const live = (s.directSessions || 0) + (s.registeredIds || []).length;
    grid.replaceChildren(
      stat('Recorders', d.recorders),
      stat('Live sessions', live),
      stat('Errors (1 h)', d.errorsLastHour, d.errorsLastHour ? 'bad' : ''),
      stat('Auto Connect logins', d.autoConnects),
      stat('Log lines', d.total),
      stat('Live video', d.media?.running ? 'On' : 'Off', d.media?.running ? 'good' : 'warn'),
    );
  }
  return { node, render };
}

/** @param {() => void} onFilter called when the level or search text changes */
function createLogs(onFilter) {
  let level = 'all';
  let query = '';
  let debounce = null;
  const list = el('div', { className: 'log-list', attrs: { role: 'region', 'aria-label': 'Log lines, newest first', tabindex: '0' } });
  const buttons = LEVELS.map((l) => el('button', {
    className: 'chip-btn', attrs: { type: 'button', 'data-level': l, 'aria-pressed': 'false' },
    text: l === 'all' ? 'All' : l[0] + l.slice(1).toLowerCase(),
    on: { click: () => { level = l; mark(); onFilter(); } },
  }));
  const mark = () => buttons.forEach((b) => {
    const on = b.dataset.level === level;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  });
  const search = el('input', {
    className: 'diag-search', attrs: { type: 'search', placeholder: 'e.g. timeout', id: nextId('log-search') },
    on: {
      input: (e) => {
        query = e.target.value;
        clearTimeout(debounce);
        debounce = setTimeout(onFilter, SEARCH_DEBOUNCE_MS);
      },
    },
  });
  const node = el('section', { className: 'diag-section diag-logs', attrs: { 'aria-labelledby': 'diag-logs-title' } }, [
    sectionHead('diag-logs-title', 'Logs'),
    el('div', { className: 'diag-filters' }, [
      el('div', { className: 'diag-levels', attrs: { role: 'group', 'aria-label': 'Show level' } }, buttons),
      el('label', { className: 'diag-visually-hidden', text: 'Filter log text', attrs: { for: search.id } }),
      search,
    ]),
    list,
  ]);
  mark();

  const row = (e) => el('div', { className: `log-row ${e.level.toLowerCase()}` }, [
    el('span', { className: 'log-time mono', text: new Date(e.ts).toLocaleTimeString() }),
    el('span', { className: `log-level ${e.level.toLowerCase()}`, text: e.level }),
    el('span', { className: 'log-msg', text: e.message }),
  ]);

  return {
    node,
    fetch: async () => (await api.logs({ level, q: query, limit: LOG_LIMIT })).entries ?? [],
    render(entries) {
      list.replaceChildren(...(entries.length ? entries.map(row) : [el('div', { className: 'log-empty', text: 'No log lines match the filter.' })]));
    },
    showError(message) { list.replaceChildren(el('div', { className: 'log-empty', text: message })); },
  };
}

function createControl() {
  const select = el('select', { className: 'diag-select', attrs: { id: nextId('recorder') } });
  const msg = el('p', { className: 'name-status diag-msg', attrs: { role: 'status' } });
  const setMsg = (text, error = false) => { msg.className = `name-status diag-msg ${error ? 'error' : ''}`; msg.textContent = text; };
  const reconnectBtn = el('button', { className: 'btn btn-sm', text: 'Reconnect', attrs: { type: 'button' }, on: { click: () => doReconnect() } });

  async function doReconnect() {
    if (!select.value) { setMsg('Add a recorder first.', true); return; }
    reconnectBtn.disabled = true;
    setMsg('Reconnecting…');
    try {
      const r = await api.reconnect(select.value);
      setMsg(RECONNECT_TEXT[r?.dropped] ?? 'Done. The recorder reconnects on its own.');
    } catch (err) {
      setMsg(`${err.message} Try again, or check the logs above.`, true);
    } finally {
      reconnectBtn.disabled = false;
    }
  }

  const node = el('section', { className: 'diag-section', attrs: { 'aria-labelledby': 'diag-conn-title' } }, [
    sectionHead('diag-conn-title', 'Connection tools'),
    el('div', { className: 'diag-row' }, [field('Recorder', select), reconnectBtn]),
    el('p', { className: 'diag-hint', text: 'Reconnect drops the recorder\'s connection so the app logs in again. Use it when a recorder is stuck.' }),
    msg,
  ]);

  const consoleNode = createConsole(() => select.value);

  function setRecorders(nvrs) {
    const current = select.value;
    select.replaceChildren(...nvrs.map((n) => el('option', { attrs: { value: n.id }, text: n.vendor ? `${n.name} (${n.vendor})` : n.name })));
    if (current && nvrs.some((n) => n.id === current)) select.value = current;
    reconnectBtn.disabled = !nvrs.length;
  }

  return { node, consoleNode, setRecorders };
}

/** @param {() => string} recorderId */
function createConsole(recorderId) {
  const method = el('input', { className: 'diag-search', attrs: { type: 'text', list: 'rpc-methods', placeholder: 'magicBox.getDeviceType', spellcheck: 'false', autocomplete: 'off', id: nextId('rpc-method') } });
  const params = el('textarea', { className: 'diag-params', attrs: { rows: '2', spellcheck: 'false', placeholder: '{ "name": "General" }', id: nextId('rpc-params') } });
  const result = el('pre', { className: 'rpc-result', attrs: { 'aria-live': 'polite', tabindex: '0' } });
  const msg = el('p', { className: 'name-status diag-msg', attrs: { role: 'status' } });
  const setMsg = (text, error = false) => { msg.className = `name-status diag-msg ${error ? 'error' : ''}`; msg.textContent = text; };
  const runBtn = el('button', { className: 'btn btn-sm btn-primary', text: 'Send command', attrs: { type: 'submit' } });

  async function run(e) {
    e.preventDefault();
    const id = recorderId();
    const name = method.value.trim();
    if (!id || !name) { setMsg('Choose a recorder under Connection tools and enter a method.', true); return; }
    runBtn.disabled = true;
    setMsg('Sending…');
    result.textContent = '';
    try {
      const res = await api.rpc(id, name, params.value.trim() || undefined);
      result.textContent = JSON.stringify(res.reply, null, 2);
      setMsg('');
    } catch (err) {
      setMsg(err.message, true);
    } finally {
      runBtn.disabled = false;
    }
  }

  return el('details', { className: 'diag-section diag-console' }, [
    el('summary', {}, [el('h3', { className: 'diag-subhead', text: 'Command console' })]),
    el('p', { className: 'diag-warning', text: 'Advanced: sends raw commands to the recorder. CP Plus recorders only get read commands (get…, list…).' }),
    el('form', { className: 'diag-console-form', on: { submit: run } }, [
      el('p', { className: 'diag-hint', text: 'Sends to the recorder chosen under Connection tools. Works with CP Plus recorders.' }),
      el('div', { className: 'diag-row' }, [field('Method', method), runBtn]),
      field('Parameters (JSON, optional)', params),
      msg,
      result,
      el('datalist', { attrs: { id: 'rpc-methods' } }, COMMON_METHODS.map((m) => el('option', { attrs: { value: m } }))),
    ]),
  ]);
}
