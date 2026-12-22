// Review item 17: the console's override and org refusals carry details.issues [{path, message}] in plain
// words (spec §12.9), so the dialog puts each under its field.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkOverrideInput } from '../src/platform/overrides.js';

const NOW = Date.UTC(2026, 11, 22, 12);
const refusal = (fn) => { try { fn(); } catch (err) { return err; } return assert.fail('expected a refusal'); };

test('a switch given a limit, or a limit given on/off, names the field it needs', () => {
  // Act
  const sw = refusal(() => checkOverrideInput({ featureKey: 'live.customLayouts', limit: 5 }, NOW));
  const lim = refusal(() => checkOverrideInput({ featureKey: 'limit.recorders', on: true }, NOW));

  // Assert
  assert.equal(sw.code, 'VALIDATION');
  assert.deepEqual(sw.details.issues, [{ path: 'on', message: 'Choose On or Off for this switch.' }]);
  assert.deepEqual(lim.details.issues, [{ path: 'limit', message: 'Give a number, or no limit.' }]);
});

test('an end date in the past is refused under its field', () => {
  // Act
  const err = refusal(() => checkOverrideInput({ featureKey: 'live.customLayouts', on: true, expiresAt: '2026-01-01T00:00:00Z' }, NOW));

  // Assert
  assert.deepEqual(err.details.issues, [{ path: 'expiresAt', message: 'Pick a date that hasn\'t passed.' }]);
  assert.equal(err.message, 'Pick a date that hasn\'t passed.');
});

test('a fine override passes and says its kind', () => {
  assert.equal(checkOverrideInput({ featureKey: 'limit.recorders', limit: 3, expiresAt: null }, NOW), 'limit');
});

test('a VALIDATION with only a message (orgs.js: the platform org, an org being deleted) still has its one issue', async () => {
  const { refuse } = await import('../src/platform/common.js');
  const err = refuse('VALIDATION', 400, undefined, 'This organisation is being deleted.');
  assert.deepEqual(err.details.issues, [{ path: '', message: 'This organisation is being deleted.' }]);
});
