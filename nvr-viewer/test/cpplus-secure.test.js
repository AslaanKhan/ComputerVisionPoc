import { test } from 'node:test';
import assert from 'node:assert/strict';
import { constants, createCipheriv, generateKeyPairSync, privateDecrypt } from 'node:crypto';
import { aesDecrypt, aesEncrypt, openReply, publicKeyFromPub, randomAesKey, sealParams, secureRpc } from '../src/cpplus/secure.js';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 1024 });
const jwk = publicKey.export({ format: 'jwk' });
const hex = (b64url) => Buffer.from(b64url, 'base64url').toString('hex').toUpperCase();
const PUB = `N:${hex(jwk.n)},E:${hex(jwk.e)}`;

test('random AES key is 16 alphanumeric bytes', () => {
  const key = randomAesKey();
  assert.equal(key.length, 16);
  assert.match(key.toString('latin1'), /^[A-Za-z0-9]{16}$/);
});

test('AES round-trips text with zero padding, including multi-byte and exact-block input', () => {
  const key = randomAesKey();
  for (const text of ['{"a":1}', 'x'.repeat(16), '{"name":"Café ✓"}']) {
    assert.equal(aesDecrypt(key, aesEncrypt(key, text)), text);
  }
});

test('aesDecrypt also strips PKCS7 padding', () => {
  const key = randomAesKey();
  const cipher = createCipheriv('aes-128-ecb', key, null);
  const b64 = Buffer.concat([cipher.update('{"ok":true}', 'utf8'), cipher.final()]).toString('base64');
  assert.equal(aesDecrypt(key, b64), '{"ok":true}');
});

test('publicKeyFromPub parses the recorder key and rejects garbage', () => {
  assert.equal(publicKeyFromPub(PUB).asymmetricKeyType, 'rsa');
  assert.throws(() => publicKeyFromPub('N:zz,E:'), /unreadable encryption key/);
});

test('sealParams: salt RSA-decrypts to the AES key, content decrypts to the params', () => {
  const aesKey = randomAesKey();
  const env = sealParams(publicKeyFromPub(PUB), { cameras: [{ Channel: 3 }] }, aesKey);
  assert.equal(env.cipher, 'AES-128');
  const recovered = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_PADDING }, Buffer.from(env.salt, 'hex'));
  assert.deepEqual(recovered, aesKey);
  assert.deepEqual(JSON.parse(aesDecrypt(aesKey, env.content)), { cameras: [{ Channel: 3 }] });
});

test('openReply decrypts content and passes plain params through', () => {
  const key = randomAesKey();
  assert.deepEqual(openReply(key, { content: aesEncrypt(key, '{"camera":[]}') }), { camera: [] });
  assert.deepEqual(openReply(key, { plain: 1 }), { plain: 1 });
  assert.deepEqual(openReply(key, null), {});
});

/** Fake session that behaves like a recorder: decrypts the call, answers encrypted. */
function fakeSession(handler) {
  const calls = [];
  return {
    calls,
    async rpc(method, params) {
      calls.push(method);
      if (method === 'Security.getEncryptInfo') return { result: true, params: { pub: PUB } };
      const key = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_PADDING }, Buffer.from(params.salt, 'hex'));
      const answer = handler(method, JSON.parse(aesDecrypt(key, params.content)));
      if (answer.error) return answer;
      return { result: true, params: { content: aesEncrypt(key, JSON.stringify(answer)) } };
    },
  };
}

test('secureRpc encrypts the call, decrypts the reply, and fetches the key once per session', async () => {
  const session = fakeSession((method, p) => ({ echo: method, got: p }));
  assert.deepEqual(await secureRpc(session, 'X.secGet', { a: 1 }), { echo: 'X.secGet', got: { a: 1 } });
  await secureRpc(session, 'X.secGet', null);
  assert.equal(session.calls.filter((m) => m === 'Security.getEncryptInfo').length, 1);
});

test('secureRpc surfaces a recorder rejection', async () => {
  const session = fakeSession(() => ({ error: { code: 268632064, message: 'denied' } }));
  await assert.rejects(secureRpc(session, 'X.secSet', {}), /X\.secSet was rejected: denied/);
});
