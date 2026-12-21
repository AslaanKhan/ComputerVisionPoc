import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HEADER_SIZE, gen1Hash, isLoginOk, loginHash, loginRequest, parseRealm, parseRegistrationId,
  readFrames, realmRequest, rpcFrame, sessionFromLogin, stripAck,
} from '../src/cpplus/protocol.js';

// Regression vector. The algorithm was first checked against a login captured from a real
// recorder; that capture (a real password) is not kept here, so this vector uses made-up values
// computed with the same verified code. Any change to the hash breaks this test.
const USER = 'admin';
const PASS = 'Example@2468';
const REALM = 'Login to 0123456789abcdef0123456789abcdef';
const RANDOM = '1234567890';
const EXPECTED_HASH = 'BFD37F953C0E74C837D584F93E9A278FB45A4646C54A1145B29C18806AF7CF68';

test('loginHash reproduces the captured credential proof', () => {
  // Arrange / Act
  const hash = loginHash(USER, PASS, REALM, RANDOM);
  // Assert
  assert.equal(hash, EXPECTED_HASH);
  assert.equal(hash.length, 64);
});

test('gen1Hash is the 8-char Dahua password hash', () => {
  const h = gen1Hash(PASS);
  assert.equal(h.length, 8);
  assert.match(h, /^[0-9A-Za-z]{8}$/);
});

test('realmRequest is a 32-byte ae 05 frame with no body', () => {
  const frame = realmRequest();
  assert.equal(frame.length, HEADER_SIZE);
  assert.equal(frame.subarray(0, 4).toString('hex'), 'ae050060');
  assert.equal(frame.readUInt32LE(4), 0);
  assert.equal(frame.subarray(24, 28).toString('hex'), '05020001');
});

test('loginRequest frames "user&&hash" with the length at offset 4', () => {
  const body = `${USER}&&${EXPECTED_HASH}`;
  const frame = loginRequest(USER, EXPECTED_HASH);
  assert.equal(frame.readUInt32LE(4), Buffer.byteLength(body, 'latin1'));
  assert.equal(frame.subarray(24, 28).toString('hex'), '05020008');
  assert.equal(frame.subarray(HEADER_SIZE).toString('latin1'), body);
});

test('rpcFrame carries method/params/id/session and an f6 header', () => {
  const frame = rpcFrame(7, 0x1c00ec5a, { method: 'magicBox.getHardwareVersion', params: null });
  assert.equal(frame[0], 0xf6);
  assert.equal(frame.readUInt32LE(8), 7);
  assert.equal(frame.readUInt32LE(24), 0x1c00ec5a);
  const json = JSON.parse(frame.subarray(HEADER_SIZE).toString('latin1'));
  assert.equal(json.method, 'magicBox.getHardwareVersion');
  assert.equal(json.id, 7);
  assert.equal(json.session, 0x1c00ec5a);
});

test('parseRealm extracts realm (incl. "Login to ") and random', () => {
  const body = Buffer.from(`Realm:${REALM}\r\nRandom:${RANDOM}\r\n\r\n`, 'latin1');
  assert.deepEqual(parseRealm(body), { realm: REALM, random: RANDOM });
  assert.equal(parseRealm(Buffer.from('garbage')), null);
});

test('isLoginOk / sessionFromLogin read the login response header', () => {
  const ok = Buffer.alloc(HEADER_SIZE);
  ok.set([0xbe, 0x00, 0x00, 0x78], 0);
  ok.set([0x00, 0x08], 8);        // success marker
  ok.writeUInt32LE(0x1c00ec5a, 16); // session
  assert.equal(isLoginOk(ok), true);
  assert.equal(sessionFromLogin(ok), 0x1c00ec5a);

  const bad = Buffer.from(ok);
  bad.set([0x01, 0x00], 8);       // auth failed
  assert.equal(isLoginOk(bad), false);
});

test('readFrames splits whole [header + payload] frames and keeps the remainder', () => {
  const a = rpcFrame(1, 0, { method: 'x' });
  const b = realmRequest();
  const { frames, rest } = readFrames(Buffer.concat([a, b, Buffer.from([0xf6, 0x00])]));
  assert.equal(frames.length, 2);
  assert.equal(frames[0].payload.toString('latin1').includes('"method":"x"'), true);
  assert.equal(rest.length, 2); // partial header kept for next read
});

test('stripAck removes a leading 6-byte zero ack only when present', () => {
  const be = Buffer.concat([Buffer.alloc(6), Buffer.from([0xbe, 0x00])]);
  assert.equal(stripAck(be).length, 2);
  const noAck = Buffer.from([0xbe, 0x00, 0x00, 0x78]);
  assert.equal(stripAck(noAck).length, 4);
});

test('parseRegistrationId finds the device id in a registration payload', () => {
  const payload = Buffer.concat([Buffer.alloc(16), Buffer.from('NVR001\x00\x00', 'latin1'), Buffer.alloc(8)]);
  assert.equal(parseRegistrationId(payload), 'NVR001');
});
