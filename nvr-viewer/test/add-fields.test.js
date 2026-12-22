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

test('editing: an empty password is only kept while the address, ports or Recorder ID stay the same', async () => {
  const { needsPasswordAgain, connectionTargetOf } = await import('../public/js/add-fields.js');
  const saved = { host: '192.168.1.64', httpPort: 80, rtspPort: 554, sdkPort: 25001, registrationId: '', username: 'admin' };
  const form = (extra) => ({
    host: '192.168.1.64', httpPort: '80', rtspPort: '554', sdkPort: '25001', registrationId: '', username: 'admin', password: '', ...extra,
  });

  assert.equal(needsPasswordAgain(saved, form({ name: 'renamed' })), false);
  assert.equal(needsPasswordAgain(saved, form({ httpPort: '' })), false, 'an empty port means the default, as on the server');
  assert.equal(needsPasswordAgain(saved, form({ host: '192.168.1.65' })), true);
  assert.equal(needsPasswordAgain(saved, form({ rtspPort: '10554' })), true);
  assert.equal(needsPasswordAgain(saved, form({ host: '192.168.1.65', password: 'typed' })), false, 'a typed password is fine');
  assert.equal(needsPasswordAgain(null, form({ host: '192.168.1.65' })), false, 'adding, not editing');

  const remote = { host: '', registrationId: 'SHOP1', username: 'admin' };
  assert.equal(needsPasswordAgain(remote, { ...remote, password: '', httpPort: '8080' }), false);
  assert.equal(needsPasswordAgain(remote, { ...remote, password: '', registrationId: 'SHOP2' }), true);
  const isup = { host: '', registrationId: 'J1', username: '' };
  assert.equal(needsPasswordAgain(isup, { ...isup, registrationId: 'J2', password: '' }), false, 'ISUP uses a key, not a password');
  assert.equal(connectionTargetOf({ host: ' NVR.local ' }), 'host|nvr.local|80|554|25001');
});

test("server answers about a moved recorder or this server's own address get their own wording", async () => {
  const { fieldErrorsFromDetails, FIELD_MESSAGES: copy } = await import('../public/js/add-copy.js');
  const { fields } = fieldErrorsFromDetails([
    'password: type the password again: the recorder address changed, and a saved password only goes to the address it was saved for',
    "host: a recorder can't be at a link-local or cloud metadata address (169.254.x.x, fe80::)",
  ]);
  assert.equal(fields.password, copy.passwordAgain);
  assert.equal(fields.host, copy.hostForbidden);
  assert.equal(fieldErrorsFromDetails(['host: write an IP address as four numbers, for example 192.168.1.64']).fields.host, copy.hostFourNumbers);
  assert.equal(fieldErrorsFromDetails(["host: that name belongs to this server's own services, not a recorder"]).fields.host, copy.hostForbidden);
  assert.equal(fieldErrorsFromDetails(['password: required']).fields.password, copy.password);
});

test('validation details: the standard issues list and the older "field: message" strings read the same', async () => {
  const { fieldErrorsFromDetails, detailLines, FIELD_MESSAGES: copy } = await import('../public/js/add-copy.js');
  const issues = { issues: [{ path: ['registrationId'], message: 'already used by another recorder' }, { path: ['ports', 0], message: 'too big' }] };
  assert.deepEqual(detailLines(issues), ['registrationId: already used by another recorder', 'ports.0: too big']);
  assert.deepEqual(fieldErrorsFromDetails(issues), fieldErrorsFromDetails(['registrationId: already used by another recorder', 'ports.0: too big']));
  assert.equal(fieldErrorsFromDetails(issues).fields.registrationId, copy.registrationIdTaken);
  assert.deepEqual(fieldErrorsFromDetails({ issues: [{ path: 'password', message: 'required' }] }).fields, { password: copy.password });
  assert.deepEqual(fieldErrorsFromDetails({ issues: [{ path: [], message: 'Check the form.' }] }).other, ['Check the form.']);
  assert.deepEqual(fieldErrorsFromDetails(undefined), { fields: {}, other: [] });
  assert.deepEqual(fieldErrorsFromDetails({}), { fields: {}, other: [] });
});
