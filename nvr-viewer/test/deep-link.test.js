import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  deepLinkHash, isLoopbackHost, parseDeepLink, phoneAdvice, resolveDeepLink, shareUrl,
} from '../public/js/deep-link.js';

const NVR = 'ab12cd34';

test('parseDeepLink reads a saved view, a camera and a recorder from the Live address', () => {
  assert.deepEqual(parseDeepLink('#/live?view=front-door'), { kind: 'view', viewId: 'front-door' });
  assert.deepEqual(parseDeepLink(`#/live?nvr=${NVR}&cam=3`), { kind: 'camera', nvrId: NVR, cameraNo: 3 });
  assert.deepEqual(parseDeepLink(`#/live?nvr=${NVR}`), { kind: 'recorder', nvrId: NVR });
  assert.deepEqual(parseDeepLink(`#/LIVE/?cam=12&nvr=${NVR}`), { kind: 'camera', nvrId: NVR, cameraNo: 12 });
});

test('parseDeepLink ignores anything malformed, out of range or outside Live', () => {
  const bad = [
    '', '#/live', '#/live?', '#/home?view=front-door', '#/recordings?nvr=ab12cd34', '#/live?view=../etc',
    '#/live?view=Front Door', `#/live?view=${'a'.repeat(41)}`, '#/live?nvr=ZZ12CD34', '#/live?nvr=ab12cd3',
    `#/live?nvr=${NVR}&cam=0`, `#/live?nvr=${NVR}&cam=1000`, `#/live?nvr=${NVR}&cam=2.5`, `#/live?nvr=${NVR}&cam=-1`,
    '#/live?cam=3', null, undefined,
  ];
  bad.forEach((hash) => assert.equal(parseDeepLink(hash), null, String(hash)));
});

test('deepLinkHash writes each kind and parseDeepLink reads it back', () => {
  const targets = [
    { kind: 'view', viewId: 'front-door' },
    { kind: 'camera', nvrId: NVR, cameraNo: 7 },
    { kind: 'recorder', nvrId: NVR },
  ];
  targets.forEach((t) => assert.deepEqual(parseDeepLink(deepLinkHash(t)), t));
  assert.equal(deepLinkHash({ kind: 'camera', nvrId: NVR, cameraNo: 7 }), `#/live?nvr=${NVR}&cam=7`);
  assert.equal(deepLinkHash({ kind: 'view', viewId: 'Bad id!' }), '');
});

test('shareUrl uses the page address (origin and path) and never carries a login, a query or a token', () => {
  // Arrange
  const page = 'https://nvradmin:s3cret@test8.logimeter.com/nvr/?token=abc123&key=K#/home?x=1';

  // Act
  const link = shareUrl(page, { kind: 'camera', nvrId: NVR, cameraNo: 3 });

  // Assert
  assert.equal(link, `https://test8.logimeter.com/nvr/#/live?nvr=${NVR}&cam=3`);
  for (const secret of ['nvradmin', 's3cret', '@', 'token', 'abc123', 'key=']) assert.ok(!link.includes(secret), secret);
});

test('shareUrl never includes credentials for any kind of link or base', () => {
  const bases = ['http://u:p@192.168.1.5:8795/', 'https://a:b@example.com/x/y/?password=p', 'http://127.0.0.1:8795/?user=u'];
  const targets = [{ kind: 'view', viewId: 'v1' }, { kind: 'recorder', nvrId: NVR }, { kind: 'camera', nvrId: NVR, cameraNo: 1 }];
  bases.forEach((base) => targets.forEach((t) => {
    const link = shareUrl(base, t);
    assert.ok(link.startsWith('http'), link);
    assert.doesNotMatch(link, /@|password|user=|:p@|u:p/, link);
  }));
});

test('shareUrl refuses a base that is not a web address, and a target it cannot write', () => {
  assert.equal(shareUrl('javascript:alert(1)', { kind: 'view', viewId: 'v1' }), '');
  assert.equal(shareUrl('not a url', { kind: 'view', viewId: 'v1' }), '');
  assert.equal(shareUrl('https://example.com/', { kind: 'camera', nvrId: 'nope', cameraNo: 1 }), '');
});

test('isLoopbackHost knows the addresses only this computer can open', () => {
  ['localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]', 'LOCALHOST'].forEach((h) => assert.ok(isLoopbackHost(h), h));
  ['test8.logimeter.com', '192.168.1.5', '10.0.0.2', ''].forEach((h) => assert.ok(!isLoopbackHost(h), h));
});

test('phoneAdvice: on a real address the link is fine as it is', () => {
  const advice = phoneAdvice('https://test8.logimeter.com/nvr/', []);
  assert.equal(advice.kind, 'ok');
  assert.deepEqual(advice.bases, ['https://test8.logimeter.com/nvr/']);
});

test('phoneAdvice: on localhost it warns, and offers the network addresses the server reports', () => {
  // Act
  const withLan = phoneAdvice('http://127.0.0.1:8795/', ['http://192.168.1.5:8795/', 'javascript:x', 'http://u:p@10.0.0.2/']);
  const without = phoneAdvice('http://localhost:8795/', []);

  // Assert
  assert.equal(withLan.kind, 'loopback');
  assert.deepEqual(withLan.bases, ['http://192.168.1.5:8795/', 'http://10.0.0.2/']);
  assert.match(withLan.text, /phone can't open/i);
  assert.equal(without.kind, 'loopback');
  assert.deepEqual(without.bases, []);
  assert.match(without.text, /network or internet address/i);
});

const loaded = (extra = {}) => ({
  nvrsLoaded: true, nvrs: [{ id: NVR, name: 'Shop' }], cameras: { [NVR]: [{ cameraNo: 1 }, { cameraNo: 2 }] },
  views: { status: 'ready', views: [{ id: 'front-door', name: 'Front door' }] }, isDown: () => false, ...extra,
});

test('resolveDeepLink waits for what it needs, then says what to show', () => {
  assert.equal(resolveDeepLink({ kind: 'view', viewId: 'front-door' }, loaded({ views: { status: 'loading', views: [] } })).status, 'wait');
  assert.deepEqual(resolveDeepLink({ kind: 'view', viewId: 'front-door' }, loaded()), { status: 'view', viewId: 'front-door' });
  assert.equal(resolveDeepLink({ kind: 'camera', nvrId: NVR, cameraNo: 2 }, loaded({ nvrsLoaded: false, nvrs: [] })).status, 'wait');
  assert.deepEqual(resolveDeepLink({ kind: 'camera', nvrId: NVR, cameraNo: 2 }, loaded()), { status: 'camera', ref: { nvrId: NVR, cameraNo: 2 } });
  assert.equal(resolveDeepLink({ kind: 'recorder', nvrId: NVR }, loaded({ cameras: {} })).status, 'wait');
  assert.deepEqual(resolveDeepLink({ kind: 'recorder', nvrId: NVR }, loaded()), {
    status: 'recorder', nvrId: NVR, refs: [{ nvrId: NVR, cameraNo: 1 }, { nvrId: NVR, cameraNo: 2 }],
  });
});

test('resolveDeepLink: a recorder that does not answer still opens its details', () => {
  const result = resolveDeepLink({ kind: 'recorder', nvrId: NVR }, loaded({ cameras: {}, isDown: () => true }));
  assert.deepEqual(result, { status: 'recorder', nvrId: NVR, refs: [] });
});

test('resolveDeepLink explains a link to something that is not here', () => {
  const view = resolveDeepLink({ kind: 'view', viewId: 'gone' }, loaded());
  const nvr = resolveDeepLink({ kind: 'camera', nvrId: 'ffffffff', cameraNo: 1 }, loaded());
  const views = resolveDeepLink({ kind: 'view', viewId: 'x' }, loaded({ views: { status: 'error', views: [], error: 'down' } }));
  [view, nvr, views].forEach((r) => { assert.equal(r.status, 'missing'); assert.ok(r.message.length > 10); });
});

test('resolveDeepLink: a camera link waits for the camera list, and explains a camera that is not there', () => {
  // Arrange
  const link = { kind: 'camera', nvrId: NVR, cameraNo: 9 };

  // Act
  const waiting = resolveDeepLink(link, loaded({ cameras: {} }));
  const missing = resolveDeepLink(link, loaded());
  const down = resolveDeepLink(link, loaded({ cameras: {}, isDown: () => true }));

  // Assert
  assert.equal(waiting.status, 'wait');
  assert.equal(missing.status, 'missing');
  assert.match(missing.message, /camera/i);
  assert.deepEqual(down, { status: 'camera', ref: { nvrId: NVR, cameraNo: 9 } }, 'a recorder that does not answer: its tile says so');
});
