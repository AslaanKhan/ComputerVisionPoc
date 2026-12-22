// The standard VALIDATION issues (spec §12.9): zod problems as [{path, message}] in plain English, never
// the rejected values; and parseBody, the body reader most routes share, answers in that shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { plainIssues } from '../src/plain-issues.js';
import { parseBody } from '../src/web/auth-http.js';

const issuesFor = (schema, input) => plainIssues(schema.safeParse(input).error);

test('zod\'s own messages become plain English, keyed by the field path', () => {
  const schema = z.strictObject({
    name: z.string().min(1).max(3), email: z.email(), tags: z.array(z.string()).min(1).max(1), kind: z.enum(['a', 'b']),
    count: z.number().int().min(1).max(5), missing: z.string(), nested: z.object({ deep: z.string().min(2) }),
  });
  const issues = issuesFor(schema, { name: 'abcd', email: 'secret-value', tags: [], kind: 'c', count: 9, nested: { deep: 'x' }, extra: 1 });
  assert.deepEqual(issues, [
    { path: 'name', message: 'Use at most 3 characters.' },
    { path: 'email', message: 'Type a valid email address.' },
    { path: 'tags', message: 'Choose at least 1.' },
    { path: 'kind', message: 'Choose one of the offered values.' },
    { path: 'count', message: 'Use 5 or less.' },
    { path: 'missing', message: 'This is required.' },
    { path: 'nested.deep', message: 'Use at least 2 characters.' },
    { path: 'extra', message: 'This field is not accepted.' },
  ]);
  assert.equal(JSON.stringify(issues).includes('secret-value'), false, 'never the rejected value');
  assert.deepEqual(issuesFor(z.string().min(1), ''), [{ path: '', message: 'This is required.' }]);
  assert.deepEqual(issuesFor(z.string(), 5), [{ path: '', message: 'This is not the right kind of value.' }]);
});

test('a message the schema gives is kept, as a sentence', () => {
  assert.deepEqual(issuesFor(z.object({ n: z.string().min(1, 'Type your name.') }), { n: '' }), [{ path: 'n', message: 'Type your name.' }]);
  assert.deepEqual(issuesFor(z.object({ n: z.string().refine(() => false, 'must be a recorder id') }), { n: 'x' }),
    [{ path: 'n', message: 'Must be a recorder id.' }]);
  assert.deepEqual(issuesFor(z.string().refine(() => false), 'x'), [{ path: '', message: 'This is not valid.' }]);
  assert.deepEqual(plainIssues({ issues: [{ path: [], code: 'invalid_type' }] }), [{ path: '', message: 'This is not the right kind of value.' }],
    'a hand-made issue without a message');
});

function fakeExchange(json) {
  const chunks = [Buffer.from(JSON.stringify(json))];
  const req = { headers: {}, async *[Symbol.asyncIterator]() { yield* chunks; } };
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, writeHead(s, h) { this.statusCode = s; Object.assign(this.headers, h ?? {}); },
    end(t) { this.body = JSON.parse(t); } };
  return { req, res };
}

test('parseBody answers 400 VALIDATION with details.issues', async () => {
  const { req, res } = fakeExchange({ password: 'hunter2', extra: true });
  const got = await parseBody(req, res, z.strictObject({ email: z.email(), password: z.string().min(12) }));
  assert.equal(got, null);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'VALIDATION');
  assert.deepEqual(res.body.details, { issues: [
    { path: 'email', message: 'This is required.' },
    { path: 'password', message: 'Use at least 12 characters.' },
    { path: 'extra', message: 'This field is not accepted.' },
  ] });
  assert.equal(JSON.stringify(res.body).includes('hunter2'), false);
});
