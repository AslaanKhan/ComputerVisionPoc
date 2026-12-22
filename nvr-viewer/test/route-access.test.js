import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../src/web/http-utils.js';
import { LEGACY_ANY, PUBLIC } from '../src/web/access-constants.js';
import { appRoutes } from '../src/web/app-routes.js';

const handler = async () => {};

/** Every route the app serves, with every optional part switched on (fakes stand in for each). */
function allRoutes() {
  const store = { get: () => null, list: () => [] };
  const media = { status: () => ({ running: false }), target: () => null };
  return appRoutes({
    store, service: {}, media, views: { list: () => [] }, findNvr: () => null,
    playback: { closeRecorder: async () => {} }, ensureStream: async () => null, live: { stats: { summary: () => [] }, keeper: null },
  });
}

test('PUBLIC and LEGACY_ANY exist, are frozen and differ', () => {
  // Arrange / Act / Assert
  assert.ok(Object.isFrozen(PUBLIC));
  assert.ok(Object.isFrozen(LEGACY_ANY));
  assert.notEqual(PUBLIC, LEGACY_ANY);
});

test('createRouter refuses a route without an access declaration and names it', () => {
  // Arrange
  const routes = [{ method: 'GET', pattern: /^\/api\/x$/, handler }];

  // Act / Assert
  assert.throws(() => createRouter(routes), (err) => /access/.test(err.message) && err.message.includes('GET') && err.message.includes(String(routes[0].pattern)));
});

test('createRouter accepts routes declared PUBLIC or LEGACY_ANY', () => {
  // Arrange
  const routes = [
    { method: 'GET', pattern: /^\/api\/a$/, access: PUBLIC, handler },
    { method: 'GET', pattern: /^\/api\/b$/, access: LEGACY_ANY, handler },
  ];

  // Act / Assert
  assert.equal(typeof createRouter(routes), 'function');
});

test('createRouter refuses an access value that is not an object', () => {
  assert.throws(() => createRouter([{ method: 'GET', pattern: /^\/x$/, access: 'yes', handler }]), /access/);
  assert.throws(() => createRouter([{ method: 'GET', pattern: /^\/x$/, access: null, handler }]), /access/);
});

test('every route the app builds carries an access declaration', () => {
  // Arrange
  const routes = allRoutes();

  // Act
  const missing = routes.filter((r) => !r.access || typeof r.access !== 'object');

  // Assert
  assert.ok(routes.length >= 70, `expected the whole route table, got ${routes.length}`);
  assert.deepEqual(missing.map((r) => `${r.method} ${r.pattern}`), []);
  assert.doesNotThrow(() => createRouter(routes));
});
