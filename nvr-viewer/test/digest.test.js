import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildAuthorization, headerValues, parseChallenge, pickChallenge } from '../src/isapi/digest.js';

test('matches the RFC 2617 worked example response', () => {
  const challenge = parseChallenge(
    'Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"',
  );
  const header = buildAuthorization({
    username: 'Mufasa', password: 'Circle Of Life', method: 'GET', uri: '/dir/index.html',
    challenge, nc: 1, cnonce: '0a4f113b',
  });
  assert.match(header, /response="6629fae49393a05397450978507c4ef1"/);
  assert.match(header, /qop=auth, nc=00000001, cnonce="0a4f113b"/);
  assert.match(header, /opaque="5ccc069c403ebaf9f0171e9517f40e41"/);
});

test('parseChallenge returns null for Basic and malformed headers', () => {
  assert.equal(parseChallenge('Basic realm="x"'), null);
  assert.equal(parseChallenge('Digest qop="auth"'), null);
  assert.equal(parseChallenge(undefined), null);
});

test('parseChallenge reads Hikvision-style challenge with stale flag', () => {
  const c = parseChallenge('Digest qop="auth", realm="IP Camera(AA0000)", nonce="n1", stale="TRUE"');
  assert.deepEqual({ ...c }, { realm: 'IP Camera(AA0000)', nonce: 'n1', qop: 'auth', opaque: '', algorithm: 'MD5', stale: true });
});

test('pickChallenge prefers SHA-256 and skips unknown algorithms', () => {
  const md5 = parseChallenge('Digest realm="r", nonce="a"');
  const sha = parseChallenge('Digest realm="r", nonce="b", algorithm=SHA-256');
  const odd = parseChallenge('Digest realm="r", nonce="c", algorithm=SHA-512-256');
  assert.equal(pickChallenge([md5, sha]).nonce, 'b');
  assert.equal(pickChallenge([odd, md5]).nonce, 'a');
  assert.equal(pickChallenge([odd]), null);
});

test('builds a response without qop when the server offers none', () => {
  const challenge = parseChallenge('Digest realm="r", nonce="n"');
  const header = buildAuthorization({ username: 'u', password: 'p', method: 'GET', uri: '/', challenge, nc: 1, cnonce: 'c' });
  assert.doesNotMatch(header, /qop=/);
});

test('buildAuthorization rejects unsupported algorithms', () => {
  const challenge = { realm: 'r', nonce: 'n', qop: 'auth', opaque: '', algorithm: 'SHA-512', stale: false };
  assert.throws(() => buildAuthorization({ username: 'u', password: 'p', method: 'GET', uri: '/', challenge, nc: 1, cnonce: 'c' }));
});

test('headerValues keeps every repeated header', () => {
  const raw = ['Content-Type', 'text/xml', 'WWW-Authenticate', 'Digest a', 'www-authenticate', 'Basic b'];
  assert.deepEqual(headerValues(raw, 'WWW-Authenticate'), ['Digest a', 'Basic b']);
  assert.deepEqual(headerValues(undefined, 'x'), []);
});
