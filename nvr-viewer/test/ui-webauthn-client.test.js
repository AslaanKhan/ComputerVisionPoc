import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  b64urlToBytes, browserHasPasskeys, bytesToB64url, createPasskey, credentialToJSON, getPasskey, passkeysOffered,
  requestOptionsFromJSON,
} from '../public/js/auth/webauthn-client.js';

const bytes = (...b) => new Uint8Array(b).buffer;

test('base64url both ways, without padding', () => {
  const data = bytes(0xfb, 0xff, 0x01, 0x02);
  assert.equal(bytesToB64url(data), '-_8BAg');
  assert.deepEqual(new Uint8Array(b64urlToBytes('-_8BAg')), new Uint8Array(data));
  assert.equal(bytesToB64url(new Uint8Array([1, 2, 3])), 'AQID');
  assert.equal(bytesToB64url(null), undefined);
});

test('the server options become buffers for the browser', () => {
  const options = requestOptionsFromJSON({ challenge: 'AQID', allowCredentials: [{ id: 'BAU', type: 'public-key' }], rpId: 'nvr.example.com' });
  assert.deepEqual(new Uint8Array(options.challenge), new Uint8Array([1, 2, 3]));
  assert.deepEqual(new Uint8Array(options.allowCredentials[0].id), new Uint8Array([4, 5]));
  assert.equal(options.rpId, 'nvr.example.com');
});

test('a browser answer without toJSON is written out by hand', () => {
  const json = credentialToJSON({
    id: 'abc', rawId: bytes(1), type: 'public-key', authenticatorAttachment: 'platform',
    getClientExtensionResults: () => ({}),
    response: { clientDataJSON: bytes(2), authenticatorData: bytes(3), signature: bytes(4), userHandle: null },
  });
  assert.deepEqual(json, {
    id: 'abc', rawId: 'AQ', type: 'public-key', authenticatorAttachment: 'platform', clientExtensionResults: {},
    response: { clientDataJSON: 'Ag', authenticatorData: 'Aw', signature: 'BA', userHandle: undefined },
  });
  const reg = credentialToJSON({ id: 'x', rawId: bytes(1), type: 'public-key', response: { clientDataJSON: bytes(2), attestationObject: bytes(5), getTransports: () => ['internal'] } });
  assert.deepEqual(reg.response, { clientDataJSON: 'Ag', attestationObject: 'BQ', transports: ['internal'] });
});

test('get and create go through navigator.credentials', async () => {
  const seen = [];
  const credentials = {
    get: async ({ publicKey }) => { seen.push(['get', publicKey.challenge.byteLength]); return { toJSON: () => ({ id: 'signed' }) }; },
    create: async ({ publicKey }) => { seen.push(['create', publicKey.user.id.byteLength]); return { toJSON: () => ({ id: 'made' }) }; },
  };
  assert.deepEqual(await getPasskey({ challenge: 'AQID' }, credentials), { id: 'signed' });
  assert.deepEqual(await createPasskey({ challenge: 'AQID', user: { id: 'AQIDBA', name: 'a' } }, credentials), { id: 'made' });
  assert.deepEqual(seen, [['get', 3], ['create', 4]]);
  await assert.rejects(getPasskey({ challenge: 'AQID' }, { get: async () => null }), (e) => e.code === 'PASSKEY_FAILED');
});

test('passkeys are offered only when the server and the browser both can', async () => {
  const able = { isSecureContext: true, PublicKeyCredential: class {}, navigator: { credentials: { get() {} } } };
  assert.equal(browserHasPasskeys(able), true);
  assert.equal(browserHasPasskeys({ ...able, isSecureContext: false }), false);
  assert.equal(browserHasPasskeys({}), false);
  assert.equal(await passkeysOffered({ methods: async () => ({ passkeys: true }) }, able), true);
  assert.equal(await passkeysOffered({ methods: async () => ({ passkeys: false }) }, able), false, 'no domain yet');
  assert.equal(await passkeysOffered({ methods: async () => { throw new Error('404'); } }, able), false);
  assert.equal(await passkeysOffered({ methods: async () => ({ passkeys: true }) }, {}), false);
});
