import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../src/web/http-utils.js';
import { LEGACY_ANY, PUBLIC, SIGNED_IN } from '../src/web/access-constants.js';
import { LEGACY_PRINCIPAL } from '../src/web/context.js';
import { legacySnapshot } from '../src/web/legacy-snapshot.js';
import { can } from '../src/policy/can.js';
import { PERMISSIONS } from '../src/policy/permissions.js';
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

// T0.17: real permission declarations on every route (spec §9.3).
const NOW = Date.parse('2026-12-22T10:00:00Z');
const permsOf = (access) => [access.perm, ...(Array.isArray(access.also) ? access.also : []), access.owner?.orPerm].filter(Boolean);
const label = (r) => `${r.method} ${r.pattern}`;

test('no route is left on the LEGACY_ANY placeholder', () => {
  const left = allRoutes().filter((r) => r.access === LEGACY_ANY || r.access.legacyAny === true);
  assert.deepEqual(left.map(label), []);
});

test('every permission a route declares exists in the catalogue', () => {
  // Act
  const unknown = allRoutes().flatMap((r) => permsOf(r.access).filter((p) => !Object.hasOwn(PERMISSIONS, p)).map((p) => `${label(r)}: ${p}`));

  // Assert
  assert.deepEqual(unknown, []);
});

test('every declared permission is allowed for the legacy principal, so M0 changes nothing', () => {
  // Arrange
  const snap = legacySnapshot({ now: NOW });
  const ctx = { now: NOW, ip: '127.0.0.1', requestId: 'r' };

  // Act
  const refused = allRoutes().flatMap((r) => permsOf(r.access)
    .filter((p) => !can(LEGACY_PRINCIPAL, p, null, ctx, snap).allow).map((p) => `${label(r)}: ${p}`));

  // Assert
  assert.deepEqual(refused, []);
});

test('every permission route on one recorder\'s path names a resource', () => {
  const missing = allRoutes().filter((r) => r.access.perm && String(r.pattern).includes('api\\/nvrs\\/(?<id>')
    && PERMISSIONS[r.access.perm].scope === 'org' && !r.access.resource);
  assert.deepEqual(missing.map(label), []);
});

test('routes declare the permissions of the spec route table', () => {
  // Arrange: a sample of §9.3, one or more from each route file.
  const expected = [
    ['GET', '/api/status', null],
    ['GET', '/api/logs', 'platform.diagnostics'],
    ['GET', '/api/nvrs', 'recorders.read'],
    ['POST', '/api/nvrs', 'recorders.manage'],
    ['PUT', '/api/nvrs/ab12cd34/settings', 'settings.write'],
    ['POST', '/api/nvrs/ab12cd34/rpc', 'platform.diagnostics'],
    ['GET', '/api/nvrs/ab12cd34/snapshot/101', 'live.view'],
    ['POST', '/api/nvrs/ab12cd34/exports', 'exports.create'],
    // exports.download, or (anyOf) exports.read to play it inline; judged on the clip itself.
    ['GET', '/api/clips/live_ab12cd34_101_20261221T100000_abc123/file', 'exports.download'],
    ['DELETE', '/api/evidence/ev_20261221T100000_ab12cd34', 'evidence.manage'],
    ['PUT', '/api/bookmarks/0123456789ab', 'bookmarks.write'],
    ['POST', '/api/nvrs/ab12cd34/certificate', 'recorders.approveCertificate'],
    ['PUT', '/api/tours', 'tours.manage'],
    ['POST', '/api/live-presence', 'live.lowLatency'],
    ['GET', '/api/nvrs/ab12cd34/previews/1', 'previews.view'],
    ['GET', '/api/alerts/stream', 'alerts.view'],
    ['POST', '/api/nvrs/ab12cd34/settings-backups/abcdef-12/restore', 'settings.restore'],
    ['GET', '/api/nvrs/ab12cd34/events', 'events.view'],
    ['GET', '/api/nvrs/ab12cd34/camera-settings/1', 'settings.read'],
  ];
  const routes = allRoutes();

  // Act / Assert
  for (const [method, url, perm] of expected) {
    const route = routes.find((r) => r.method === method && r.pattern.test(url));
    assert.ok(route, `${method} ${url} exists`);
    assert.equal(route.access.perm ?? null, perm, `${method} ${url}`);
  }
  assert.equal(routes.find((r) => r.pattern.test('/api/status')).access, SIGNED_IN);
  const exportRoute = routes.find((r) => r.method === 'POST' && r.pattern.test('/api/nvrs/ab12cd34/exports'));
  assert.deepEqual(exportRoute.access.also, ['playback.view']);
});
