// The test run must never reach a real recorder (see helpers/network-guard.js, loaded by test/run.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import { targetPort } from './helpers/network-guard.js';

const failure = (socket) => new Promise((resolve) => socket.on('error', resolve));

test('connections to recorder ports are refused in every test process', async () => {
  assert.match((await failure(net.connect({ host: '127.0.0.1', port: 25001 }))).message, /blocked in tests/);
  assert.match((await failure(net.connect(554, '127.0.0.1'))).message, /blocked in tests/);
  assert.match((await failure(tls.connect({ host: '127.0.0.1', port: 37777 }))).message, /blocked in tests/);
  assert.match((await failure(http.get('http://127.0.0.1:8000/'))).message, /blocked in tests/);
});

test('targetPort reads every connect() argument form', () => {
  assert.equal(targetPort([{ port: 25001 }]), 25001);
  assert.equal(targetPort([[{ port: '554', host: 'x' }, () => {}]]), 554);
  assert.equal(targetPort([8000, '127.0.0.1']), 8000);
  assert.ok(Number.isNaN(targetPort(['\\\\.\\pipe\\x'])));
});
