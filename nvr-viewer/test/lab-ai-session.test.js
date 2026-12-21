import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAiSessionHandler, isAlive, readSession } from '../tools/lab/ai-session.js';

const GOOD = JSON.stringify({ url: 'ws://127.0.0.1:8797/v1', port: 8797, token: 'a'.repeat(43), pid: 1234 });

function call(handler, { method = 'GET', host = '127.0.0.1:8795', site } = {}) {
  const headers = { host, ...(site ? { 'sec-fetch-site': site } : {}) };
  const res = { status: 0, headers: null, body: '' };
  handler({ method, headers }, {
    writeHead(status, h) { res.status = status; res.headers = h; },
    end(body) { res.body = body ? JSON.parse(body) : null; },
  });
  return res;
}

const handlerWith = (text, alive = () => true) => createAiSessionHandler({
  file: 'session.json', port: 8795, alive, read: () => { if (text === null) throw new Error('ENOENT'); return text; },
});

test('the lab page gets the url and token, not to be cached', () => {
  const res = call(handlerWith(GOOD), { site: 'same-origin' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { url: 'ws://127.0.0.1:8797/v1', token: 'a'.repeat(43) });
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.headers['Access-Control-Allow-Origin'], undefined);
  assert.equal(call(handlerWith(GOOD), { host: 'localhost:8795' }).status, 200);
});

test('other host names, other sites and other methods are refused', () => {
  assert.equal(call(handlerWith(GOOD), { host: 'evil.example:8795' }).status, 403); // DNS rebinding
  assert.equal(call(handlerWith(GOOD), { host: '127.0.0.1:9999' }).status, 403);
  assert.equal(call(handlerWith(GOOD), { site: 'cross-site' }).status, 403);
  assert.equal(call(handlerWith(GOOD), { site: 'same-site' }).status, 403);
  assert.equal(call(handlerWith(GOOD), { method: 'POST' }).status, 405);
});

test('404 when the service is not running, left a stale file, or wrote something odd', () => {
  assert.equal(call(handlerWith(null)).status, 404);
  assert.equal(call(handlerWith(GOOD, () => false)).status, 404);
  assert.equal(call(handlerWith('not json')).status, 404);
  assert.equal(call(createAiSessionHandler({ file: null, port: 8795 })).status, 404); // LAB_AI=0
  for (const bad of [
    { url: 'ws://evil.example:8797/v1', token: 'a'.repeat(43), pid: 1 },
    { url: 'ws://0.0.0.0:8797/v1', token: 'a'.repeat(43), pid: 1 },
    { url: 'ws://127.0.0.1:8797/v1', token: 'short', pid: 1 },
    { url: 'ws://127.0.0.1:8797/v1', token: 5, pid: 1 },
  ]) assert.equal(readSession('x', { read: () => JSON.stringify(bad), alive: () => true }), null);
});

test('isAlive knows this process and refuses nonsense', () => {
  assert.equal(isAlive(process.pid), true);
  assert.equal(isAlive(0), false);
  assert.equal(isAlive('12'), false);
});
