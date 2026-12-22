import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SECTION, LAB_TOOLS, SECTIONS, allowedRoute, parseRoute, routeHash, sameRoute,
} from '../public/js/router.js';

test('parseRoute reads every section from its hash', () => {
  // Arrange
  const hashes = SECTIONS.map((s) => `#/${s}`);

  // Act
  const routes = hashes.map(parseRoute);

  // Assert
  assert.deepEqual(routes.map((r) => r.section), [...SECTIONS]);
  routes.forEach((r) => assert.equal(r.sub, ''));
});

test('parseRoute sends an empty or unknown address to Home', () => {
  for (const hash of ['', '#', '#/', '#/nowhere', '#/../etc', undefined, null]) {
    assert.deepEqual(parseRoute(hash), { section: DEFAULT_SECTION, sub: '' }, String(hash));
  }
  assert.equal(DEFAULT_SECTION, 'home');
});

test('parseRoute forgives upper case, a missing slash and a trailing slash', () => {
  assert.deepEqual(parseRoute('#/LIVE/'), { section: 'live', sub: '' });
  assert.deepEqual(parseRoute('#recordings'), { section: 'recordings', sub: '' });
  assert.deepEqual(parseRoute('#/Lab/Replay/'), { section: 'lab', sub: 'replay' });
});

test('parseRoute keeps known lab pages and drops unknown ones', () => {
  LAB_TOOLS.filter(Boolean).forEach((tool) => assert.deepEqual(parseRoute(`#/lab/${tool}`), { section: 'lab', sub: tool }));
  assert.deepEqual(parseRoute('#/lab/secret-page'), { section: 'lab', sub: '' });
});

test('parseRoute keeps a safe sub-page name for other sections and drops anything else', () => {
  assert.deepEqual(parseRoute('#/recordings/search'), { section: 'recordings', sub: 'search' });
  assert.deepEqual(parseRoute('#/recordings/<script>'), { section: 'recordings', sub: '' });
});

test('routeHash and parseRoute round-trip', () => {
  const routes = [{ section: 'home', sub: '' }, { section: 'lab', sub: 'findings' }, { section: 'settings', sub: '' }];
  routes.forEach((r) => assert.deepEqual(parseRoute(routeHash(r)), r));
  assert.equal(routeHash({ section: 'lab', sub: 'map' }), '#/lab/map');
  assert.equal(routeHash({ section: 'live' }), '#/live');
});

test('allowedRoute hides the lab where the lab server is absent', () => {
  // Arrange
  const lab = { section: 'lab', sub: 'replay' };

  // Act / Assert
  assert.deepEqual(allowedRoute(lab, 'absent'), { section: 'home', sub: '' });
  assert.equal(allowedRoute(lab, 'present'), lab);
  assert.equal(allowedRoute(lab, 'checking'), lab, 'waits while the lab is still being looked for');
  const live = { section: 'live', sub: '' };
  assert.equal(allowedRoute(live, 'absent'), live, 'other sections are never affected');
});

test('allowedRoute shows the account page only to a signed-in person', () => {
  const account = parseRoute('#/account');
  assert.deepEqual(account, { section: 'account', sub: '' });
  assert.deepEqual(allowedRoute(account, 'absent'), { section: 'home', sub: '' }, 'sign-in off: Home, as before');
  assert.equal(allowedRoute(account, 'present', true), account);
  const live = { section: 'live', sub: '' };
  assert.equal(allowedRoute(live, 'present', false), live);
});

test('allowedRoute shows the platform console only to a signed-in person', () => {
  const platform = parseRoute('#/platform/features');
  assert.deepEqual(platform, { section: 'platform', sub: 'features' });
  assert.deepEqual(allowedRoute(platform, 'absent'), { section: 'home', sub: '' }, 'sign-in off: Home, as before');
  assert.equal(allowedRoute(platform, 'present', true), platform);
});

test('sameRoute compares section and sub-page', () => {
  assert.ok(sameRoute({ section: 'lab', sub: 'map' }, { section: 'lab', sub: 'map' }));
  assert.ok(!sameRoute({ section: 'lab', sub: 'map' }, { section: 'lab', sub: '' }));
  assert.ok(!sameRoute({ section: 'home', sub: '' }, { section: 'live', sub: '' }));
});

test('parseRoute reads the section of a deep link and leaves its details to deep-link.js', () => {
  assert.deepEqual(parseRoute('#/live?view=front-door'), { section: 'live', sub: '' });
  assert.deepEqual(parseRoute('#/live?nvr=ab12cd34&cam=3'), { section: 'live', sub: '' });
  assert.deepEqual(parseRoute('#/lab/replay?x=1'), { section: 'lab', sub: 'replay' });
  assert.deepEqual(parseRoute('#/?view=x'), { section: DEFAULT_SECTION, sub: '' });
});
