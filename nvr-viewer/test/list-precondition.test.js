// If-Match on the whole-list saves (src/web/list-precondition.js): the legacy principal may still save
// without it; a signed-in principal must send it (428); a malformed one is a 400.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ifMatchVersion, saveList } from '../src/web/list-precondition.js';

/** A response that records what was sent. */
function fakeRes() {
  const res = { status: 0, headers: {}, body: null };
  return Object.assign(res, {
    setHeader: (k, v) => { res.headers[k.toLowerCase()] = v; },
    writeHead: (status, headers) => { res.status = status; Object.assign(res.headers, headers); },
    end: (body) => { res.body = JSON.parse(body); },
  });
}
const repo = () => {
  let version = 1;
  return { replace: async (items) => { version += 1; return items; }, version: async () => version };
};
const save = (headers, context) => {
  const res = fakeRes();
  return saveList({ req: { headers }, res, context, repo: repo(), items: [], key: 'views', noun: 'views' }).then(() => res);
};

test('If-Match is read as a list version, quoted, weak or bare; none is null; anything else is NaN', () => {
  assert.equal(ifMatchVersion({ headers: { 'if-match': '"7"' } }), 7);
  assert.equal(ifMatchVersion({ headers: { 'if-match': 'W/"7"' } }), 7);
  assert.equal(ifMatchVersion({ headers: { 'if-match': '7' } }), 7);
  assert.equal(ifMatchVersion({ headers: {} }), null);
  assert.ok(Number.isNaN(ifMatchVersion({ headers: { 'if-match': '*' } })));
});

test('without If-Match the legacy principal still saves; a signed-in user gets 428', async () => {
  const legacy = await save({}, { principal: { kind: 'legacy' } });
  assert.equal(legacy.status, 200);
  assert.equal(legacy.body.data.version, 2);
  assert.equal(legacy.headers.etag, '"2"');
  const user = await save({}, { principal: { kind: 'user' } });
  assert.equal(user.status, 428);
  assert.equal(user.body.code, 'PRECONDITION_REQUIRED');
  assert.equal((await save({ 'if-match': '"1"' }, { principal: { kind: 'user' } })).status, 200);
});
