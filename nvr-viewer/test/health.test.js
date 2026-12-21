import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IsapiError } from '../src/isapi/client.js';
import { healthFromError } from '../src/health.js';
import { DEFAULT_TIMEOUT_MS, readTimeoutMs } from '../src/config.js';

test('a dead or slow NVR is offline', () => {
  for (const code of ['UNREACHABLE', 'TIMEOUT']) {
    const health = healthFromError(new IsapiError(code, 'gone'));
    assert.equal(health.status, 'offline', code);
    assert.equal(health.code, code);
    assert.equal(health.message, 'gone');
  }
});

test('a rejected login is reported apart, so the page can stop checking', () => {
  assert.equal(healthFromError(new IsapiError('AUTH_FAILED')).status, 'auth');
});

test('any other NVR answer is an error that keeps its code', () => {
  for (const code of ['FORBIDDEN', 'NOT_FOUND', 'HTTP_ERROR', 'BAD_RESPONSE']) {
    const health = healthFromError(new IsapiError(code));
    assert.equal(health.status, 'error', code);
    assert.equal(health.code, code);
  }
});

test('a programming error is not hidden as an NVR state', () => {
  assert.throws(() => healthFromError(new TypeError('bug')), TypeError);
});

test('the NVR timeout defaults to 15 s, giving slow recorders time to answer', () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 15_000);
  assert.equal(readTimeoutMs(undefined), DEFAULT_TIMEOUT_MS);
});

test('the NVR timeout accepts whole milliseconds within range', () => {
  assert.equal(readTimeoutMs('20000'), 20_000);
  assert.equal(readTimeoutMs('2000'), 2_000);
  assert.equal(readTimeoutMs('60000'), 60_000);
});

test('the NVR timeout ignores junk and out-of-range values', () => {
  for (const raw of ['', 'abc', '1999', '60001', '-5', '12.5', '1e4']) {
    assert.equal(readTimeoutMs(raw), DEFAULT_TIMEOUT_MS, JSON.stringify(raw));
  }
});
