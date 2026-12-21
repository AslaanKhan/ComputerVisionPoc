import { test } from 'node:test';
import assert from 'node:assert/strict';
import { focusBack, oneAtATime, uniqueId } from '../public/js/dialog-helpers.js';

const fakeNode = (extra = {}) => {
  const node = { focused: 0, isConnected: true, dataset: {}, focus() { node.focused += 1; }, ...extra };
  return node;
};

test('focusBack returns focus to the opener while it is still on the page', () => {
  const opener = fakeNode();
  assert.equal(focusBack(opener, { querySelector: () => assert.fail('not needed') }), opener);
  assert.equal(opener.focused, 1);
});

test('focusBack finds a redrawn opener by its data-key, as menus do', () => {
  // Arrange
  const old = fakeNode({ isConnected: false, dataset: { key: 'nvr:ab12"cd34' } });
  const fresh = fakeNode();
  const asked = [];
  const doc = { querySelector: (sel) => { asked.push(sel); return fresh; } };

  // Act
  const target = focusBack(old, doc);

  // Assert
  assert.equal(target, fresh);
  assert.equal(fresh.focused, 1);
  assert.deepEqual(asked, ['[data-key="nvr:ab12\\"cd34"]']);
});

test('focusBack does nothing for a gone opener without a key, or no opener', () => {
  const doc = { querySelector: () => assert.fail('no key, no search') };
  assert.equal(focusBack(fakeNode({ isConnected: false }), doc), null);
  assert.equal(focusBack(null, doc), null);
});

test('uniqueId gives a new id each time', () => {
  const a = uniqueId('qr-share');
  const b = uniqueId('qr-share');
  assert.notEqual(a, b);
  assert.match(a, /^qr-share-\d+$/);
});

test('oneAtATime ignores a second open while the first is still opening or open', async () => {
  // Arrange
  const gate = oneAtATime();
  let release;
  const runs = [];
  const first = gate(() => new Promise((r) => { runs.push('first'); release = r; }));

  // Act
  const second = await gate(async () => { runs.push('second'); });
  release('done');
  const firstResult = await first;
  await gate(async () => { runs.push('third'); });

  // Assert
  assert.equal(second, undefined);
  assert.equal(firstResult, 'done');
  assert.deepEqual(runs, ['first', 'third']);
});
