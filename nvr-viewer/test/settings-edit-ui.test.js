// The "Change settings" part of the Health and settings window (public/js/settings-edit.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installFakeDom } from './helpers/fake-dom.js';
import { _test, changed, changeLine, settingsEditor, valueText } from '../public/js/settings-edit.js';

const settle = () => new Promise((r) => setTimeout(r, 10));
const texts = (node) => [node.textContent, ...node.children.flatMap(texts)].filter(Boolean);

test('values read plainly', () => {
  assert.equal(valueText({ kind: 'bool' }, true), 'On');
  assert.equal(valueText({ kind: 'enum', options: [{ value: 1, label: 'Automatic' }] }, 1), 'Automatic');
  assert.equal(valueText({ kind: 'int' }, 25), '25');
  assert.equal(valueText({ kind: 'text' }, undefined), '');
});

test('a change that waits for the recorder shows "reconnecting" until the server knows', async () => {
  const states = [{ id: 'c1', status: 'reconnecting', message: 'reconnecting' }, { id: 'c1', status: 'applied', message: 'Changed.' }];
  const api = { settingChange: async () => states.shift() };
  const shown = [];
  const final = await _test.follow(api, 'c0ffee01', { id: 'c1', status: 'reconnecting', message: 'reconnecting' }, (s) => shown.push(s.status), async () => undefined);
  assert.equal(final.status, 'applied');
  assert.deepEqual(shown, ['reconnecting', 'reconnecting', 'applied']);
});

test('following a change gives up after its deadline instead of polling for ever', async () => {
  let clock = 0;
  let polls = 0;
  const api = { settingChange: async () => { polls += 1; return { id: 'c1', status: 'reconnecting', message: 'reconnecting', undoable: false }; } };
  const final = await _test.follow(api, 'c0ffee01', { id: 'c1', status: 'writing', message: '' }, () => undefined, async (ms) => { clock += ms; }, () => clock);
  assert.equal(final.status, 'reconnecting');
  assert.match(final.message, /reopen this window later/);
  assert.equal(polls, 60, '3 minutes of 3-second polls');
});

test('a change that needs no confirmation is sent once; inputs carry the field type', async () => {
  const sent = [];
  const result = await _test.withConfirm(async (confirm) => { sent.push(confirm); return { status: 'applied' }; }, 'x');
  assert.deepEqual([result.status, sent], ['applied', [false]]);
  const restore = installFakeDom();
  try {
    const choice = _test.inputFor({ kind: 'bool', label: 'Motion' }, false);
    assert.equal(choice.read(), false);
    const number = _test.inputFor({ kind: 'int', label: 'FPS', min: 1, max: 30 }, 15);
    assert.equal(number.read(), 15);
  } finally {
    restore();
  }
});

test('an input can be set back to what the recorder has, so Apply never re-sends an undone value', () => {
  const restore = installFakeDom();
  try {
    const number = _test.inputFor({ kind: 'int', label: 'Brightness', min: 0, max: 100 }, 50);
    number.node.value = '52';
    number.set(50);
    assert.equal(number.read(), 50);
    const choice = _test.inputFor({ kind: 'bool', label: 'Motion' }, true);
    choice.set(false);
    assert.equal(choice.read(), false);
  } finally {
    restore();
  }
});

test('recent changes read plainly, undos named as such', () => {
  const at = Date.UTC(2026, 11, 22, 7, 34);
  assert.match(changeLine({ at, label: 'Brightness', cameraNo: 1, from: 50, to: 52, status: 'undone', undoOf: null }), /Brightness \(camera 1\): 50 → 52 · undone$/);
  assert.match(changeLine({ at, label: 'Brightness', cameraNo: 1, from: 52, to: 50, status: 'undone', undoOf: 'x' }), /Undo of Brightness \(camera 1\): 52 → 50 · undone$/);
  assert.match(changeLine({ at, label: 'Disk sleep', cameraNo: null, from: true, to: false, status: 'revert-failed' }), /Disk sleep: On → Off · not kept, putting back failed$/);
  assert.match(changeLine({ at, label: 'Brightness', cameraNo: 1, from: 50, to: 52, status: 'applied', superseded: true }), /· changed, then a restore wrote over it$/);
});

test('the camera editor adds no stray "null"; the recorder editor lists the recent changes', async () => {
  const restore = installFakeDom();
  const original = FakeElement.prototype.replaceChildren;
  const given = [];
  FakeElement.prototype.replaceChildren = function record(...nodes) { given.push(...nodes); return original.apply(this, nodes); };
  try {
    const field = { id: 'brightness', scope: 'camera', label: 'Brightness', kind: 'int', min: 0, max: 100 };
    const api = {
      editable: async () => ({ reason: '', fields: [field], values: { brightness: 50 } }),
      settingsBackups: async () => ({ backups: [] }),
      settingChanges: async () => ({ changes: [{ id: 'c1', at: 0, label: 'Brightness', cameraNo: 2, from: 50, to: 52, status: 'applied' }] }),
    };
    settingsEditor({ id: 'c0ffee01' }, 2, api);
    await settle();
    assert.ok(given.length > 0 && given.every((n) => n !== null && n !== undefined), 'no null child');

    const box = settingsEditor({ id: 'c0ffee01' }, 0, { ...api, editable: async () => ({ reason: '', fields: [{ ...field, scope: 'recorder' }], values: {} }) });
    await settle();
    const shown = texts(box);
    assert.ok(shown.includes('Recent changes'));
    assert.ok(shown.some((t) => /Brightness \(camera 2\): 50 → 52 · changed/.test(t)));
  } finally {
    FakeElement.prototype.replaceChildren = original;
    restore();
  }
});

test('a change in a camera editor reloads the recorder\'s recent changes; a stale Undo is withdrawn', async () => {
  const restore = installFakeDom();
  try {
    const field = { id: 'brightness', scope: 'camera', label: 'Brightness', kind: 'int', min: 0, max: 100 };
    let listLoads = 0;
    let state = { id: 'c1', status: 'applied', message: 'Changed.', undoable: true, from: 50, to: 52 };
    const api = {
      editable: async (id, cameraNo) => ({ reason: '', fields: [{ ...field, scope: cameraNo ? 'camera' : 'recorder' }], values: { brightness: 50 } }),
      settingsBackups: async () => ({ backups: [] }),
      settingChanges: async () => { listLoads += 1; return { changes: [] }; },
      changeSetting: async () => state,
      settingChange: async () => state,
    };
    settingsEditor({ id: 'feed0001' }, 0, api); // the recorder editor holds the list
    const camera = settingsEditor({ id: 'feed0001' }, 1, api);
    await settle();
    const loadsBefore = listLoads;
    const buttons = camera.descendants().filter((n) => n.tagName === 'BUTTON');
    const apply = buttons.find((b) => b.textContent === 'Apply');
    const undo = buttons.find((b) => b.textContent === 'Undo');
    apply.click();
    await settle();
    assert.equal(listLoads, loadsBefore + 1, 'the list reloaded by itself');
    assert.equal(undo.hidden, false);

    state = { ...state, undoable: false, superseded: true, message: 'A restore of all settings wrote this setting since.' };
    changed('feed0001'); // what a restore in the recorder editor does
    await settle();
    assert.equal(undo.hidden, true, 'the Undo is withdrawn');
    assert.ok(texts(camera).includes('A restore of all settings wrote this setting since.'));
  } finally {
    restore();
  }
});
