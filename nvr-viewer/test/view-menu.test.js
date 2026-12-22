import { test } from 'node:test';
import assert from 'node:assert/strict';
import { viewMenuItems } from '../public/js/views.js';

const views = { status: 'ready', views: [{ id: 'front-door', name: 'Front door' }], error: '' };
const noop = () => {};
const items = (viewId, extra = {}) => viewMenuItems({
  viewId, dirty: false, views, onPick: noop, onSaveAs: noop, onSaveChanges: noop, onDelete: noop, ...extra,
}).filter((i) => i !== 'separator');

test('the View menu offers "Show QR" for the saved view on screen, and hands it that view', () => {
  // Arrange
  const shared = [];

  // Act
  const menu = items('front-door', { onShare: (v) => shared.push(v.id) });
  const share = menu.find((i) => /QR/.test(i.label));
  share.onSelect();

  // Assert
  assert.ok(share, 'there is a Show QR item');
  assert.deepEqual(shared, ['front-door']);
});

test('no "Show QR" for All cameras, an unsaved arrangement, or without a handler', () => {
  assert.ok(!items('all', { onShare: noop }).some((i) => /QR/.test(i.label)));
  assert.ok(!items(null, { onShare: noop }).some((i) => /QR/.test(i.label)));
  assert.ok(!items('front-door').some((i) => /QR/.test(i.label)));
});

test('a refused view save says which part of the view the server refused (§12.9 details.issues)', async () => {
  const { viewSaveError } = await import('../public/js/views.js');
  const err = Object.assign(new Error("These views couldn't be saved. Please check them and try again."), {
    code: 'VALIDATION', details: { issues: [{ path: 'views.2.name', message: 'Use at most 40 characters.' }, { path: 'views.2.tiles.0.cameraNo', message: 'Use 256 or less.' }] },
  });
  assert.equal(viewSaveError(err), "These views couldn't be saved. Please check them and try again. View name: Use at most 40 characters. Cameras: Use 256 or less.");
});
