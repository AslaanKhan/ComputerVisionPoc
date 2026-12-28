// One live camera on a phone (public/js/phone-view.js), full screen shared with the wall
// (recordings/fullscreen.js), and two-finger zoom on a live picture (tile-tools.js).
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installFakeDom } from './helpers/fake-dom.js';
import { createPhoneView, HIDE_AFTER_MS } from '../public/js/phone-view.js';
import { attachPictureZoom } from '../public/js/tile-tools.js';

const flush = () => new Promise((r) => setImmediate(r));

/** The page, the wall and a phone; `native`: the browser offers full screen (Android), or not (iPhone). */
function rig({ native = true, matches = true, inFull = false } = {}) {
  const restore = installFakeDom();
  const root = new FakeElement('html');
  const page = new FakeElement('document');
  const calls = [];
  Object.assign(globalThis.document, {
    documentElement: root, fullscreenElement: inFull ? root : null,
    addEventListener: page.addEventListener.bind(page), removeEventListener: page.removeEventListener.bind(page),
    exitFullscreen: async () => { calls.push('exit'); globalThis.document.fullscreenElement = null; page.dispatch('fullscreenchange'); },
  });
  if (native) root.requestFullscreen = async () => { calls.push('enter'); globalThis.document.fullscreenElement = root; page.dispatch('fullscreenchange'); };
  const host = new FakeElement('div');
  const phone = Object.assign(new FakeElement('media'), { matches });
  let left = 0;
  let turned = 0;
  const view = createPhoneView({ host, phone, onLeave: () => { left += 1; }, onTurn: () => { turned += 1; } });
  const has = (name) => root.classList.contains(name);
  return { view, host, phone, page, calls, restore, has, left: () => left, turned: () => turned, back: host.querySelector('.phone-back') };
}

test('an enlarged camera fills the phone, and going back leaves full screen', async () => {
  const r = rig();
  try {
    r.view.sync(false);
    assert.equal(r.view.isOn(), false);
    r.view.sync(true);
    assert.ok(r.has('phone-view') && r.has('phone-awake'), 'open at once, with its buttons');
    await flush();
    r.view.sync(true);
    assert.deepEqual(r.calls, ['enter'], 'asked once');
    r.back.dispatch('click');
    assert.equal(r.left(), 1);
    r.view.sync(false);
    await flush();
    assert.deepEqual(r.calls, ['enter', 'exit']);
    assert.ok(!r.has('phone-view') && !r.has('phone-awake'));
  } finally { r.restore(); }
});

test('the phone\'s own way back leaves the camera too', async () => {
  const r = rig();
  try {
    r.view.sync(true);
    await flush();
    globalThis.document.fullscreenElement = null;
    r.page.dispatch('fullscreenchange');
    assert.equal(r.view.isOn(), false);
    assert.equal(r.left(), 1);
  } finally { r.restore(); }
});

test('without the browser\'s full screen (iPhone) the page is filled all the same', async () => {
  const r = rig({ native: false });
  try {
    r.view.sync(true);
    await flush();
    assert.ok(r.has('phone-view'));
    r.view.sync(false);
    assert.ok(!r.has('phone-view'));
    assert.deepEqual(r.calls, []);
  } finally { r.restore(); }
});

test('a computer keeps its page; a screen that becomes a phone\'s is told of', () => {
  const r = rig({ matches: false });
  try {
    r.view.sync(true);
    assert.equal(r.view.isOn(), false);
    r.phone.matches = true;
    r.phone.dispatch('change');
    assert.equal(r.turned(), 1);
    r.view.sync(true);
    r.phone.matches = false; // turned sideways, a large phone may not match any more
    r.view.sync(true);
    assert.equal(r.view.isOn(), true);
  } finally { r.view.sync(false); r.restore(); }
});

test('a wall already in full screen stays in it when the camera closes', async () => {
  const r = rig({ inFull: true });
  try {
    r.view.sync(true);
    await flush();
    r.view.sync(false);
    await flush();
    assert.deepEqual(r.calls, []);
  } finally { r.restore(); }
});

test('the buttons go by themselves, a tap brings them back or hides them, and they stay while there is no picture', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const r = rig({ native: false });
  const tap = () => r.host.dispatch('click', { target: new FakeElement('div') });
  try {
    r.view.sync(true);
    mock.timers.tick(HIDE_AFTER_MS);
    assert.ok(!r.has('phone-awake'));
    tap();
    assert.ok(r.has('phone-awake'));
    tap();
    assert.ok(!r.has('phone-awake'));
    const tile = new FakeElement('div');
    tile.className = 'tile loading';
    r.host.append(tile);
    tap();
    mock.timers.tick(HIDE_AFTER_MS * 2);
    tap();
    assert.ok(r.has('phone-awake'), 'still loading');
    tile.className = 'tile';
    mock.timers.tick(HIDE_AFTER_MS);
    assert.ok(!r.has('phone-awake'));
  } finally { r.view.sync(false); mock.timers.reset(); r.restore(); }
});

test('two fingers zoom a live picture and move it; one finger moves it only once zoomed', () => {
  const restore = installFakeDom();
  try {
    const tile = new FakeElement('div');
    const video = new FakeElement('iframe');
    video.className = 'tile-video';
    tile.append(video);
    const zoom = attachPictureZoom(tile);
    const target = { closest: () => null };
    const at = (type, pointerId, clientX, clientY = 150) => tile.dispatch(type, { target, pointerId, pointerType: 'touch', button: 0, clientX, clientY });
    at('pointerdown', 1, 150); at('pointermove', 1, 100);
    assert.equal(zoom.scale(), 1);
    at('pointermove', 1, 150); at('pointerdown', 2, 250); at('pointermove', 2, 350);
    assert.equal(zoom.scale(), 2);
    assert.ok(tile.classList.contains('panning'));
    const before = video.style.transform;
    at('pointerup', 2, 350); at('pointermove', 1, 130);
    assert.notEqual(video.style.transform, before, 'the finger left still moves it');
    assert.equal(zoom.scale(), 2);
    at('pointercancel', 1, 130);
    assert.ok(!tile.classList.contains('panning'));
    const rest = video.style.transform;
    at('pointermove', 1, 10);
    assert.equal(video.style.transform, rest);
  } finally { restore(); }
});
