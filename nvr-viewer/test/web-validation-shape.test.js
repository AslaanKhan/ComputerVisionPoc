// The standard VALIDATION answer (spec §12.9): details.issues [{path, message}]. An answer that gives no
// details gets one issue with the message; details a route already gives are left as they are (the main
// app's forms read their "field: message" list).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fail } from '../src/web/http-utils.js';

function sent(status, error, extra) {
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, writeHead(s) { this.statusCode = s; }, end(t) { this.body = JSON.parse(t); } };
  res.writeHead = function writeHead(s, h) { this.statusCode = s; Object.assign(this.headers, h ?? {}); };
  fail(res, status, error, extra);
  return res.body;
}

test('a VALIDATION answer without details gets details.issues with its message', () => {
  const body = sent(400, 'Search one day at a time.', { code: 'VALIDATION' });
  assert.deepEqual(body.details, { issues: [{ path: '', message: 'Search one day at a time.' }] });
});

test('details a route gives are kept, and other codes are untouched', () => {
  assert.deepEqual(sent(400, 'Check.', { code: 'VALIDATION', details: ['name: required'] }).details, ['name: required']);
  const issues = { issues: [{ path: 'siteId', message: 'Not a site.' }] };
  assert.deepEqual(sent(400, 'Check.', { code: 'VALIDATION', details: issues }).details, issues);
  assert.equal(sent(404, 'Not found.', { code: 'NOT_FOUND' }).details, undefined);
});
