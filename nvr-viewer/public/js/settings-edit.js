// "Change settings" inside the Health and settings window: one setting at a time, read back by
// the server, with Undo; a backup of all settings and restore. Settings that change how the
// recorder is reached ask first, and a recorder that drops off after such a change shows
// "reconnecting" until the server says whether it came back. The recent changes (with their
// undos) are listed under the backups and refresh after a change in any editor of the same
// recorder, the camera editors included. Server: src/settings-change.
import { el } from './dom.js';
import { confirmDialog } from './ui-kit.js';

const POLL_MS = 3000;
/** The server waits 2 minutes for a recorder to come back; the page gives up a little later. */
const FOLLOW_LIMIT_MS = 180_000;
const RUNNING = new Set(['reconnecting', 'writing']);
const GAVE_UP = 'Still no final answer from the server. Close and reopen this window later to see how the change ended.';
const DONE = new Set(['applied', 'unchanged', 'undone']);
const WRITING = 'Writing it and reading it back from the recorder…';
/** Short words for a change's status in the recent-changes list. */
const STATUS_WORD = Object.freeze({
  applied: 'changed', unchanged: 'no change needed', undone: 'undone', reverted: 'not kept, put back',
  'revert-failed': 'not kept, putting back failed', failed: 'refused', reconnecting: 'recorder reconnecting',
  writing: 'writing', 'not-back': 'recorder not back', 'not-applied': 'not applied', unknown: 'outcome unknown',
});

/**
 * Parts on screen that show a recorder's changes (recent-changes lists, rows offering Undo), per
 * recorder; each reloads when any editor of that recorder changes or restores something.
 * @type {Map<string, Set<{ node: { isConnected: boolean }, load: () => unknown }>>}
 */
const watchers = new Map();

function watch(nvrId, part) {
  if (!watchers.has(nvrId)) watchers.set(nvrId, new Set());
  watchers.get(nvrId).add(part);
}

/** Asks every part showing a recorder's changes to reload (parts no longer on the page are dropped). */
export function changed(nvrId) {
  const parts = watchers.get(nvrId);
  if (!parts) return;
  for (const part of [...parts]) {
    if (part.node.isConnected) part.load();
    else parts.delete(part);
  }
  if (!parts.size) watchers.delete(nvrId);
}

/** A value in the recent-changes list (no field description there). @param {unknown} v */
const plain = (v) => (typeof v === 'boolean' ? (v ? 'On' : 'Off') : String(v ?? ''));

/**
 * One line of the recent-changes list.
 * @param {{ at: number, label: string, cameraNo?: number|null, from: unknown, to: unknown, status: string, undoOf?: string|null, superseded?: boolean }} c
 */
export function changeLine(c) {
  const what = `${c.undoOf ? 'Undo of ' : ''}${c.label}${c.cameraNo ? ` (camera ${c.cameraNo})` : ''}`;
  const word = c.superseded ? 'changed, then a restore wrote over it' : STATUS_WORD[c.status] ?? c.status;
  return `${new Date(c.at).toLocaleString()} · ${what}: ${plain(c.from)} → ${plain(c.to)} · ${word}`;
}

/** How a value reads in the list. @param {object} field @param {unknown} value */
export function valueText(field, value) {
  if (value === undefined || value === null) return '';
  if (field.kind === 'bool') return value ? 'On' : 'Off';
  if (field.kind === 'enum') return field.options.find((o) => o.value === value)?.label ?? String(value);
  return String(value);
}

/** The input for a field, holding its current value. */
function inputFor(field, value) {
  if (field.kind === 'bool' || field.kind === 'enum') {
    const options = field.kind === 'bool' ? [{ value: true, label: 'On' }, { value: false, label: 'Off' }] : field.options;
    const select = el('select', { attrs: { 'aria-label': field.label } }, options.map((o, i) => el('option', { text: o.label, attrs: { value: String(i) } })));
    const set = (v) => { select.value = String(Math.max(0, options.findIndex((o) => o.value === v))); };
    set(value);
    return { node: select, read: () => options[Number(select.value)].value, set };
  }
  const input = el('input', {
    attrs: field.kind === 'int'
      ? { type: 'number', min: String(field.min), max: String(field.max), step: '1', 'aria-label': field.label }
      : { type: 'text', maxlength: String(field.maxLength), 'aria-label': field.label },
  });
  const set = (v) => { input.value = v === undefined || v === null ? '' : String(v); };
  set(value);
  return { node: input, read: () => (field.kind === 'int' ? Number(input.value) : input.value), set };
}

/** Asks again when the server says the change needs a confirmation. */
async function withConfirm(send, title) {
  try {
    return await send(false);
  } catch (err) {
    if (err.code !== 'CONFIRM_REQUIRED') throw err;
    const ok = await confirmDialog({ title, text: err.warning || err.message, confirmLabel: 'Change anyway', danger: true });
    return ok ? send(true) : null;
  }
}

/**
 * Follows a change while the recorder reconnects, calling `show` with each new state, until it
 * ends or FOLLOW_LIMIT_MS have passed.
 * @returns {Promise<object>} the last state
 */
async function follow(api, nvrId, change, show, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), clock = Date.now) {
  const deadline = clock() + FOLLOW_LIMIT_MS;
  let state = change;
  while (RUNNING.has(state.status)) {
    if (clock() >= deadline) {
      state = { ...state, message: GAVE_UP, undoable: false };
      break;
    }
    show(state);
    await sleep(POLL_MS);
    state = await api.settingChange(nvrId, state.id).catch(() => state);
  }
  show(state);
  return state;
}

/**
 * One row: label, current value, an input and Apply; after a change its outcome and Undo.
 */
function fieldRow(field, value, { api, nvrId, cameraNo, onChanged }) {
  const current = el('span', { className: 'muted', text: valueText(field, value) });
  const input = inputFor(field, value);
  const note = el('p', { className: 'muted settings-note' });
  const apply = el('button', { className: 'btn btn-quiet', text: 'Apply', attrs: { type: 'button' } });
  const undo = el('button', { className: 'btn btn-quiet', text: 'Undo', attrs: { type: 'button', hidden: '' } });
  const show = (state) => {
    note.textContent = state.message;
    note.className = `settings-note ${DONE.has(state.status) ? 'muted' : 'warn'}`;
    undo.hidden = !state.undoable;
    // An undo is a change of its own (to = the value put back); the original's "from" is the old value.
    if (!DONE.has(state.status)) return;
    const now = state.status === 'undone' && !state.undoOf ? state.from : state.to;
    current.textContent = valueText(field, now);
    input.set(now); // the box shows what the recorder has, so Apply never re-sends an undone value
  };
  const writing = () => { note.textContent = WRITING; note.className = 'muted settings-note'; undo.hidden = true; };
  let last = null;
  apply.addEventListener('click', async () => {
    apply.disabled = true;
    writing();
    try {
      const change = await withConfirm((confirm) => api.changeSetting(nvrId, { field: field.id, camera: cameraNo || undefined, value: input.read(), confirm }), `Change ${field.label}?`);
      if (change) { last = await follow(api, nvrId, change, show); onChanged(); } else note.textContent = '';
    } catch (err) {
      note.textContent = err.message;
      note.className = 'settings-note warn';
    } finally {
      apply.disabled = false;
    }
  });
  undo.addEventListener('click', async () => {
    if (!last) return;
    undo.disabled = true;
    writing();
    try {
      const back = await withConfirm((confirm) => api.undoSetting(nvrId, last.id, confirm), `Undo ${field.label}?`);
      if (back) { last = await follow(api, nvrId, back, show); onChanged(); } else { note.textContent = ''; undo.hidden = false; }
    } catch (err) {
      note.textContent = err.message;
    } finally {
      undo.disabled = false;
    }
  });
  const warn = field.network ? el('span', { className: 'badge', text: 'Changes how the recorder is reached', attrs: { title: field.warning } }) : null;
  const row = el('div', { className: 'settings-row' }, [
    el('label', { className: 'field' }, [el('span', { text: field.label }), input.node]), warn, current, apply, undo, note,
  ]);
  // A restore (or another change) may have made this row's Undo stale: ask the server again.
  const recheck = async () => {
    if (!last?.undoable) return;
    const state = await api.settingChange(nvrId, last.id).catch(() => null);
    if (!state || state.undoable) return;
    last = state;
    undo.hidden = true;
    note.textContent = state.message;
  };
  watch(nvrId, { node: row, load: recheck });
  return row;
}

/** The recent changes of the recorder and its cameras, newest first, with their undos. */
function changesPart(api, nvrId) {
  const list = el('ul', { className: 'settings-backups' });
  const load = async () => {
    const { changes } = await api.settingChanges(nvrId).catch(() => ({ changes: [] }));
    list.replaceChildren(...(changes.length ? changes.map((c) => el('li', { text: changeLine(c), attrs: { title: c.message || '' } })) : [el('li', { className: 'muted', text: 'No changes yet.' })]));
  };
  const refresh = el('button', { className: 'btn btn-quiet', text: 'Refresh', attrs: { type: 'button' }, on: { click: load } });
  const part = { node: el('div', { className: 'settings-backup' }, [el('h3', { text: 'Recent changes' }), refresh, list]), load };
  watch(nvrId, part);
  load();
  return part;
}

/** Backups of all settings: take one, restore one. */
function backupPart(api, nvrId, onRestored = () => undefined) {
  const list = el('ul', { className: 'settings-backups' });
  const status = el('p', { className: 'muted' });
  async function load() {
    const { backups } = await api.settingsBackups(nvrId).catch(() => ({ backups: [] }));
    list.replaceChildren(...backups.map((b) => el('li', {}, [
      el('span', { text: `${new Date(b.at).toLocaleString()} · ${b.parts} parts${b.note ? ` · ${b.note}` : ''}` }),
      el('button', { className: 'btn btn-quiet', text: 'Restore…', attrs: { type: 'button' }, on: { click: () => restore(b) } }),
    ])));
  }
  async function restore(b) {
    const ok = await confirmDialog({ title: 'Restore these settings?', text: `Settings that differ from the backup of ${new Date(b.at).toLocaleString()} are written back. The current settings are backed up first.`, confirmLabel: 'Restore', danger: true });
    if (!ok) return;
    status.textContent = 'Restoring…';
    try {
      const done = await withConfirm((confirm) => api.restoreSettings(nvrId, b.id, confirm), 'Restore network settings too?');
      if (!done) { status.textContent = 'Not restored.'; return; }
      const bad = done.results.filter((r) => r.status !== 'restored');
      status.textContent = done.results.length
        ? `${done.results.length - bad.length} part(s) restored${bad.length ? `; ${bad.map((r) => `${r.part}: ${r.status === 'reconnecting' ? 'the recorder is reconnecting' : r.message || r.status}`).join(', ')}` : ''}.`
        : 'Nothing differed from the backup.';
      load();
      onRestored();
    } catch (err) {
      status.textContent = err.message;
    }
  }
  const take = el('button', { className: 'btn btn-quiet', text: 'Back up all settings', attrs: { type: 'button' } });
  take.addEventListener('click', async () => {
    take.disabled = true;
    status.textContent = 'Reading every setting…';
    try {
      const b = await api.backUpSettings(nvrId);
      status.textContent = `Backed up (${b.parts} parts).`;
      load();
    } catch (err) {
      status.textContent = err.message;
    } finally {
      take.disabled = false;
    }
  });
  load();
  return el('div', { className: 'settings-backup' }, [el('h3', { text: 'Backups of all settings' }), take, status, list]);
}

/**
 * The editor for the recorder (cameraNo 0) or one camera.
 * @param {{ id: string }} nvr @param {number} cameraNo @param {object} api
 */
export function settingsEditor(nvr, cameraNo, api) {
  const box = el('div', { className: 'settings-edit' }, [el('p', { className: 'muted', text: 'Reading what can be changed…' })]);
  (async () => {
    try {
      const { reason, fields, values } = await api.editable(nvr.id, cameraNo, true);
      if (reason || !fields.length) { box.replaceChildren(el('p', { className: 'muted', text: reason || 'Nothing here can be changed from this app.' })); return; }
      const recent = cameraNo ? null : changesPart(api, nvr.id);
      const onChanged = () => changed(nvr.id);
      const rows = fields.map((f) => fieldRow(f, values[f.id], { api, nvrId: nvr.id, cameraNo, onChanged }));
      const parts = [
        el('p', { className: 'muted', text: 'Each change is read back from the recorder; if it did not take, the previous setting is put back. Undo is offered after each change.' }),
        ...rows,
        recent ? backupPart(api, nvr.id, onChanged) : null,
        recent?.node,
      ];
      box.replaceChildren(...parts.filter(Boolean));
    } catch (err) {
      box.replaceChildren(el('p', { className: 'muted', text: err.message }));
    }
  })();
  return box;
}

export const _test = Object.freeze({ follow, withConfirm, inputFor });
