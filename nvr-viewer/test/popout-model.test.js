import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_POPOUTS, cleanLayout, cleanRect, cleanTarget, parsePopout, popoutId, popoutUrl, showsCamera, windowFeatures,
} from '../public/js/popout/popout-model.js';

const A = '0a1b2c3d';
const cam = { kind: 'camera', nvrId: A, cameraNo: 7 };
const set = { kind: 'cameras', refs: [{ nvrId: A, cameraNo: 1 }, null, { nvrId: 'deadbeef', cameraNo: 2 }], shape: '1+3' };
const search = (url) => url.slice(url.indexOf('?'));

test('a camera, a view and an arrangement each go through the link and back', () => {
  assert.deepEqual(parsePopout(search(popoutUrl(cam, 'Gate'))), { target: cam, title: 'Gate' });
  const view = { kind: 'view', viewId: 'shop-1a2b' };
  assert.deepEqual(parsePopout(search(popoutUrl(view, 'Shop'))), { target: view, title: 'Shop' });
  assert.deepEqual(parsePopout(search(popoutUrl(set, ''))).target, set);
  const drawn = { ...set, shape: { cols: 2, rows: 1, cells: [{ x: 0, y: 0, w: 1, h: 1 }, { x: 1, y: 0, w: 1, h: 1 }] } };
  assert.equal(parsePopout(search(popoutUrl(drawn, ''))).target.shape.cols, 2);
  assert.ok(popoutUrl(cam, 'Gate').startsWith('popout.html?'));
});

test('broken links are refused', () => {
  assert.equal(parsePopout(''), null);
  assert.equal(parsePopout('?cam=zz:1'), null);
  assert.equal(parsePopout('?cam=0a1b2c3d:999'), null);
  assert.equal(parsePopout('?view=Not%20an%20id'), null);
  assert.equal(parsePopout('?cams=-,-&shape=4'), null);
  assert.equal(parsePopout('?cams=0a1b2c3d:1&shape={bad'), null);
  assert.equal(parsePopout('?cams=0a1b2c3d:1&shape=nope'), null);
  assert.equal(parsePopout('?cam=0a1b2c3d:1&title=%3Cb%3Ehi').title, 'bhi');
});

test('ids are stable and say what the window shows', () => {
  assert.equal(popoutId(cam), `cam-${A}-7`);
  assert.equal(popoutId({ kind: 'view', viewId: 'all' }), 'view-all');
  assert.equal(popoutId(set), popoutId({ ...set, refs: [...set.refs] }));
  assert.notEqual(popoutId(set), popoutId({ ...set, shape: '4' }));
});

test('window places: clean rectangles and window.open features', () => {
  assert.deepEqual(cleanRect({ x: -1920.4, y: 0, w: 1280, h: 720 }), { x: -1920, y: 0, w: 1280, h: 720 });
  assert.equal(cleanRect({ x: 0, y: 0, w: 50, h: 720 }), null);
  assert.equal(cleanRect({ x: 'a' }), null);
  assert.equal(cleanRect(null), null);
  assert.equal(windowFeatures(null), 'popup,width=960,height=600');
  assert.equal(windowFeatures({ x: 1920, y: 0, w: 1280, h: 720 }), 'popup,width=1280,height=720,left=1920,top=0');
});

test('remembered windows are cleaned, de-duplicated and capped', () => {
  const entry = { target: cam, title: 'Gate', rect: { x: 0, y: 0, w: 800, h: 600 } };
  const many = Array.from({ length: 12 }, (_, i) => ({ target: { kind: 'camera', nvrId: A, cameraNo: i + 1 }, title: '', rect: null }));
  assert.deepEqual(cleanLayout([entry, entry, { target: { kind: 'bad' } }]), [{ id: `cam-${A}-7`, ...entry }]);
  assert.equal(cleanLayout(many).length, MAX_POPOUTS);
  assert.deepEqual(cleanLayout('nope'), []);
  assert.deepEqual(cleanTarget(set), set);
  assert.equal(cleanTarget({ kind: 'cameras', refs: ['x'], shape: '4' }), null);
});

test('showsCamera', () => {
  assert.equal(showsCamera(cam, { nvrId: A, cameraNo: 7 }), true);
  assert.equal(showsCamera(cam, { nvrId: A, cameraNo: 8 }), false);
  assert.equal(showsCamera(set, { nvrId: A, cameraNo: 1 }), false);
  assert.equal(showsCamera(cam, null), false);
});
