// The page's side of the list versions (public/js/list-save.js), used by saved views and wall tours:
// a save names the version last read (If-Match); a STALE answer reads the latest list for the page.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom } from './helpers/fake-dom.js';
import { createListSaver } from '../public/js/list-save.js';

let uninstall;
let calls;
/** A server whose list is at `version`; a PUT naming another version is refused as STALE. */
function fakeServer(start) {
  let version = start;
  let items = [{ id: 'theirs' }];
  calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ method: opts.method, ifMatch: opts.headers?.['If-Match'] });
    const answer = (status, json) => ({ status, json: async () => json });
    if (opts.method !== 'PUT') return answer(200, { success: true, data: { views: items, version } });
    const asked = opts.headers?.['If-Match'];
    if (asked && asked !== `"${version}"`) return answer(409, { success: false, error: 'Someone else changed the views.', code: 'STALE', version });
    items = JSON.parse(opts.body).views;
    version += 1;
    return answer(200, { success: true, data: { views: items, version } });
  };
  return { bump: () => { version += 1; } };
}

beforeEach(() => { uninstall = installFakeDom(); });
afterEach(() => { uninstall(); delete globalThis.fetch; });

test('a save names the version it read, and the next save the version it got back', async () => {
  fakeServer(4);
  const saver = createListSaver({ path: 'api/views', key: 'views' });
  assert.deepEqual((await saver.read()).items, [{ id: 'theirs' }]);
  await saver.save([{ id: 'a' }]);
  await saver.save([{ id: 'b' }]);
  assert.deepEqual(calls.filter((c) => c.method === 'PUT').map((c) => c.ifMatch), ['"4"', '"5"']);
});

test('a STALE answer is thrown, with the latest list read again for the page', async () => {
  const server = fakeServer(1);
  const saver = createListSaver({ path: 'api/views', key: 'views' });
  await saver.read();
  server.bump();
  const err = await saver.save([{ id: 'mine' }]).catch((e) => e);
  assert.equal(err.code, 'STALE');
  assert.deepEqual(err.latest.items, [{ id: 'theirs' }]);
  await saver.save([{ id: 'mine' }]);
  assert.equal(calls.at(-1).ifMatch, '"2"', 'the next save is based on the list read after the refusal');
});

test('before anything is read (the first read failed), a save reads first and names that version', async () => {
  fakeServer(1);
  await createListSaver({ path: 'api/views', key: 'views' }).save([]);
  assert.deepEqual(calls.map((c) => [c.method ?? 'GET', c.ifMatch]), [['GET', undefined], ['PUT', '"1"']]);
});

test('if that read fails too, nothing is sent', async () => {
  fakeServer(1);
  const ok = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    if (opts.method !== 'PUT') throw new TypeError('offline');
    return ok(url, opts);
  };
  const err = await createListSaver({ path: 'api/tours', key: 'tours' }).save([{ id: 'x' }]).catch((e) => e);
  assert.ok(err instanceof Error);
  assert.equal(calls.filter((c) => c.method === 'PUT').length, 0, 'no save without a version');
});

test('a server that keeps no versions still gets the save, without If-Match', async () => {
  calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ method: opts.method, ifMatch: opts.headers?.['If-Match'] });
    return { status: 200, json: async () => ({ success: true, data: { views: [] } }) };
  };
  await createListSaver({ path: 'api/views', key: 'views' }).save([]);
  assert.deepEqual(calls.map((c) => [c.method ?? 'GET', c.ifMatch]), [['GET', undefined], ['PUT', undefined]]);
});

test('two saves started together take turns: the second names the version the first produced', async () => {
  fakeServer(7);
  const saver = createListSaver({ path: 'api/views', key: 'views' });
  await saver.read();
  const [first, second] = await Promise.all([saver.save([{ id: 'a' }]), saver.save([{ id: 'b' }])]);
  assert.deepEqual(first.items, [{ id: 'a' }]);
  assert.deepEqual(second.items, [{ id: 'b' }]);
  assert.deepEqual(calls.filter((c) => c.method === 'PUT').map((c) => c.ifMatch), ['"7"', '"8"']);
});

test('a refused save does not stop the next one', async () => {
  const server = fakeServer(1);
  const saver = createListSaver({ path: 'api/views', key: 'views' });
  await saver.read();
  server.bump();
  const results = await Promise.allSettled([saver.save([{ id: 'x' }]), saver.save([{ id: 'y' }])]);
  assert.equal(results[0].reason.code, 'STALE');
  assert.equal(results[1].status, 'fulfilled', 'the second save is based on the list read after the refusal');
});
