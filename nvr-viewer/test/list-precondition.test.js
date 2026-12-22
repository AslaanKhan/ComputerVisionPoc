// If-Match on the whole-list saves (src/web/list-precondition.js): the legacy principal may still save
// without it; a signed-in principal must send it (428); a malformed one is a 400. A save past the
// plan's limit is a 409 LIMIT_REACHED; a GET reads the version before the items.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ifMatchVersion, saveList, sendList } from '../src/web/list-precondition.js';
import { TenancyError } from '../src/tenancy/errors.js';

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

test('a save past the plan\'s limit is answered 409 LIMIT_REACHED with the limit and the count', async () => {
  // Arrange
  const res = fakeRes();
  const full = { replace: async () => { throw new TenancyError('LIMIT_REACHED', { details: { limit: 3, used: 3 } }); }, version: async () => 1 };

  // Act
  await saveList({ req: { headers: { 'if-match': '"1"' } }, res, context: undefined, repo: full, items: [], key: 'views', noun: 'views' });

  // Assert
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'LIMIT_REACHED');
  assert.deepEqual(res.body.details, { limit: 3, used: 3 });
  assert.equal(res.headers.etag, undefined, 'nothing was saved, so no new version is named');
});

test('a GET reads the version before the items: a save in between makes the items newer, never older', async () => {
  // Arrange: a save lands right after whichever read comes first
  const order = [];
  let state = { version: 1, items: ['old'] };
  const saveNow = () => { if (order.length === 1) state = { version: 2, items: ['new'] }; };
  const racing = {
    version: async () => { order.push('version'); const v = state.version; saveNow(); return v; },
    list: async () => { order.push('list'); const i = state.items; saveNow(); return i; },
  };
  const res = fakeRes();

  // Act
  await sendList(res, racing, 'views');

  // Assert: version 1 with the new items; the next save (If-Match 1) is refused as STALE, not lost
  assert.deepEqual(order, ['version', 'list']);
  assert.deepEqual(res.body.data, { views: ['new'], version: 1 });
});
