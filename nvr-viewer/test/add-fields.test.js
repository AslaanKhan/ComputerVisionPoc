import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeIsupKey, readInput, remoteBrand, validateInput } from '../public/js/add-fields.js';
import { FIELD_MESSAGES } from '../public/js/add-copy.js';

/** A stand-in for the Add-recorder form: only what the form helpers read. */
function fakeForm(values) {
  const elements = Object.fromEntries(Object.entries(values).map(([name, value]) => [name, { value }]));
  return { elements: { ...elements, useHttps: { checked: false } } };
}

const remote = (extra) => fakeForm({ registrationId: 'J13218363', username: '', password: '', isupKey: '', ...extra });

test('remoteBrand reads the brand choice and defaults to CP Plus', () => {
  assert.equal(remoteBrand(remote({ remoteBrand: 'hikvision' })), 'hikvision');
  assert.equal(remoteBrand(remote({ remoteBrand: 'cpplus' })), 'cpplus');
  assert.equal(remoteBrand(remote({})), 'cpplus');
});

test('a Hikvision recorder at another site sends its ISUP key and no login', () => {
  // Arrange
  const form = remote({ remoteBrand: 'hikvision', username: 'admin', password: 'secret', isupKey: '  Key-12345 ' });

  // Act
  const input = readInput(form, 'remote');

  // Assert
  assert.equal(input.vendor, 'hikvision');
  assert.equal(input.host, '');
  assert.equal(input.username, '');
  assert.equal(input.password, '');
  assert.equal(input.isupKey, 'Key-12345');
});

test('a CP Plus recorder at another site sends its login and no ISUP key', () => {
  const input = readInput(remote({ remoteBrand: 'cpplus', username: 'admin', password: 'secret', isupKey: 'leftover1' }), 'remote');

  assert.equal(input.vendor, 'cpplus');
  assert.equal(input.username, 'admin');
  assert.equal(input.password, 'secret');
  assert.equal(input.isupKey, '');
});

test('a recorder on this network keeps the Advanced brand and sends no ISUP key', () => {
  const form = fakeForm({ host: '192.168.1.5', username: 'admin', password: 'secret', vendor: 'hikvision', isupKey: 'leftover1', remoteBrand: 'hikvision' });

  const input = readInput(form, 'local');

  assert.equal(input.vendor, 'hikvision');
  assert.equal(input.host, '192.168.1.5');
  assert.equal(input.username, 'admin');
  assert.equal(input.isupKey, '');
});

test('adding a Hikvision recorder at another site needs a key, not a login', () => {
  const errors = validateInput(remote({ remoteBrand: 'hikvision' }), 'remote');

  assert.deepEqual(errors, { isupKey: FIELD_MESSAGES.isupKeyMissing });
});

test('the ISUP key must be 8 to 32 visible characters', () => {
  const check = (isupKey) => validateInput(remote({ remoteBrand: 'hikvision', isupKey }), 'remote');

  assert.deepEqual(check('short'), { isupKey: FIELD_MESSAGES.isupKey });
  assert.deepEqual(check('has space in it'), { isupKey: FIELD_MESSAGES.isupKey });
  assert.deepEqual(check('x'.repeat(33)), { isupKey: FIELD_MESSAGES.isupKey });
  assert.deepEqual(check('Test-Key-7'), {});
  assert.deepEqual(check('x'.repeat(32)), {});
});

test('editing a Hikvision recorder at another site may leave the key empty', () => {
  const errors = validateInput(remote({ remoteBrand: 'hikvision' }), 'remote', { passwordOptional: true, keyOptional: true });

  assert.deepEqual(errors, {});
});

test('a Hikvision Recorder ID is letters, numbers, dashes and underscores only', () => {
  const errors = validateInput(remote({ remoteBrand: 'hikvision', registrationId: 'site.one', isupKey: 'Test-Key-7' }), 'remote');

  assert.deepEqual(errors, { registrationId: FIELD_MESSAGES.registrationIdIsup });
});

test('a CP Plus recorder at another site still needs its login', () => {
  const errors = validateInput(remote({ remoteBrand: 'cpplus' }), 'remote');

  assert.deepEqual(Object.keys(errors), ['username', 'password']);
});

test('makeIsupKey makes a 16-character key without look-alike characters', () => {
  // Arrange
  const bytes = () => Uint8Array.from({ length: 16 }, (_, i) => i * 16);

  // Act
  const key = makeIsupKey(bytes);
  const random = makeIsupKey();

  // Assert
  assert.equal(key.length, 16);
  assert.match(random, /^[A-HJ-NP-Za-km-z2-9]{16}$/);
  assert.equal(makeIsupKey(bytes), key);
});

test('a server "Recorder ID already used" error shows its own message', async () => {
  const { fieldErrorsFromDetails } = await import('../public/js/add-copy.js');

  const { fields } = fieldErrorsFromDetails(['registrationId: already used by another recorder', 'registrationId: no quotes']);

  assert.equal(fields.registrationId, FIELD_MESSAGES.registrationId);
  assert.deepEqual(fieldErrorsFromDetails(['registrationId: already used by another recorder']).fields,
    { registrationId: FIELD_MESSAGES.registrationIdTaken });
});
