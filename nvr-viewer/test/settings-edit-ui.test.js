// The "Change settings" part of the Health and settings window (public/js/settings-edit.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom } from './helpers/fake-dom.js';
import { _test, valueText } from '../public/js/settings-edit.js';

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
