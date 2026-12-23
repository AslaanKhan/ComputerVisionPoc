import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequest } from '../public/js/api.js';
import { createCaps } from '../public/js/caps.js';
import { createOrgApi } from '../public/js/org/org-api.js';
import { guestCameras, guestEnd, isGuestHash, untilText } from '../public/js/guest/guest-model.js';
import { startGuest } from '../public/js/guest/guest-view.js';
import { lengthsWithin, whatChoices } from '../public/js/share/link-dialog.js';
import { createLinksPage, linkState, linkWhat } from '../public/js/share/links.js';
import { createMockAuthServer } from './helpers/mock-auth-server.js';
import { createMockOrgServer } from './helpers/mock-org-server.js';
import { installAuthDom, settle } from './helpers/auth-dom.js';

const NOW = Date.parse('2026-12-22T10:00:00Z');

test('guest words: the address, the cameras from the document, the end', () => {
  assert.equal(isGuestHash('#/guest'), true);
  assert.equal(isGuestHash('#/guestbook'), false);
  const doc = { cameraPerms: { 'c3d4e5f6:1': ['live.view'], 'a1b2c3d4:2': ['live.view', 'playback.view'], 'a1b2c3d4:1': ['playback.view'] }, constraints: { until: NOW + 3_600_000 } };
  assert.deepEqual(guestCameras(doc), [{ nvrId: 'a1b2c3d4', cameraNo: 2 }, { nvrId: 'c3d4e5f6', cameraNo: 1 }]);
  assert.equal(guestEnd(doc, { expiresAt: new Date(NOW + 600_000).toISOString() }), NOW + 600_000);
  assert.equal(guestEnd({ constraints: { until: null } }, null), null);
  assert.match(untilText(NOW + 3_600_000, NOW), /^Open until \d/);
  assert.equal(untilText(null), '');
});

test('link words and the lengths the plan allows', () => {
  assert.equal(linkWhat({ resource: { type: 'camera', name: 'Gate' }, permissions: ['live.view', 'playback.view'] }), 'Camera Gate · live and recordings');
  assert.match(linkState({ validUntil: new Date(NOW + 86_400_000).toISOString(), useCount: 2, maxUses: 5, hasPassword: true }, NOW), /^Until .* · opened 2 of 5 times · password$/);
  assert.match(linkState({ revokedAt: '2026-12-21T10:00:00Z' }, NOW), /^Withdrawn/);
  assert.deepEqual(lengthsWithin(7).map(([, t]) => t), ['1 hour', '1 day', '7 days']);
  assert.equal(lengthsWithin(null).length, 6);
  const rows = whatChoices([{ name: 'Lobby NVR', cameras: [{ uuid: 'c1', cameraNo: 1, name: 'Door' }] }, { name: 'Empty', cameras: [] }], [{ id: 'v1', name: 'Entrances' }]);
  assert.deepEqual(rows.map((r) => r[2] ?? r[1]), ['Choose…', 'Lobby NVR', 'Saved views']);
});

async function setup(opts = {}, hash = '#/settings/links') {
  const dom = installAuthDom({ hash });
  const auth = createMockAuthServer({ signedIn: 'ana@example.com', stepUpFresh: true });
  const org = createMockOrgServer({ auth, ...opts });
  const request = createRequest({ fetchImpl: org.fetch });
  const caps = createCaps({ load: () => request('GET', 'api/me/capabilities'), watch: () => () => undefined });
  await caps.start();
  return { dom, org, caps, request, api: createOrgApi(request) };
}

const byLabel = (dom, label) => dom.findAll('button').find((b) => b.getAttribute('aria-label') === label);
const lastDialog = (dom) => dom.findAll('dialog').at(-1);
const selectOf = (dialog, label) => dialog.querySelector(`#${dialog.querySelectorAll('label').find((x) => x.textContent === label).getAttribute('for')}`);
const inputNamed = (dialog, name) => dialog.querySelectorAll('input').find((i) => i.getAttribute('name') === name);

test('guest links: live first with opens and end; Withdraw after a confirm', async () => {
  const env = await setup();
  try {
    const page = createLinksPage(env.dom.body, { api: env.api, caps: env.caps });
    await page.enter();
    await settle();
    const text = env.dom.texts();
    assert.match(text, /1 of 10 links in use/);
    assert.match(text, /For the plumber \| Camera Gate · live \| Until .* · opened 2 of 5 times · password.*Saved view Entrances · live and recordings \| Withdrawn/s);
    assert.equal(byLabel(env.dom, 'Withdraw the link Saved view Entrances · live and recordings'), undefined);
    byLabel(env.dom, 'Withdraw the link For the plumber').click();
    await settle();
    lastDialog(env.dom).querySelector('form').dispatch('submit');
    await settle(10);
    assert.ok(env.org.log.some((l) => l.method === 'DELETE' && l.path === 'api/orgs/o1/share-links/l1'));
    assert.match(env.dom.texts(), /The link is withdrawn/);
  } finally {
    env.dom.restore();
  }
});

test('new link: a camera, live and recordings, a day, a password; the address is shown once to copy', async () => {
  const env = await setup();
  try {
    const page = createLinksPage(env.dom.body, { api: env.api, caps: env.caps, now: () => NOW });
    await page.enter();
    await settle();
    env.dom.findAll('button').find((b) => env.dom.texts(b).includes('New link…')).click();
    await settle(10);
    const dialog = lastDialog(env.dom);
    assert.equal(selectOf(dialog, 'Works for').querySelectorAll('option').length, 4, 'up to the plan\'s 30 days');
    dialog.querySelector('form').dispatch('submit');
    await settle(5);
    assert.match(env.dom.texts(dialog), /Choose what the link opens/);
    selectOf(dialog, 'What it opens').value = 'camera:cam-lobby-1';
    dialog.querySelectorAll('input').find((i) => i.getAttribute('value') === 'playback.view').checked = true;
    inputNamed(dialog, 'link-password').value = 'short';
    dialog.querySelector('form').dispatch('submit');
    await settle(5);
    assert.match(env.dom.texts(dialog), /at least 8 characters/);
    assert.equal(inputNamed(dialog, 'link-password').getAttribute('maxlength'), '128');
    inputNamed(dialog, 'link-password').value = 'x'.repeat(129);
    dialog.querySelector('form').dispatch('submit');
    await settle(5);
    assert.match(env.dom.texts(dialog), /at most 128 characters/);
    inputNamed(dialog, 'link-password').value = 'plumber-2026';
    inputNamed(dialog, 'link-uses').value = '3';
    inputNamed(dialog, 'link-label').value = 'Lobby repair';
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    const post = env.org.log.find((l) => l.method === 'POST');
    assert.equal(post.path, 'api/orgs/o1/share-links');
    assert.deepEqual(post.body, { resource: { type: 'camera', id: 'cam-lobby-1' }, permissions: ['live.view', 'playback.view'],
      validUntil: new Date(NOW + 86_400_000).toISOString(), password: 'plumber-2026', maxUses: 3, label: 'Lobby repair' });
    const shown = lastDialog(env.dom);
    assert.match(env.dom.texts(shown), /shown only this once/);
    assert.match(shown.querySelector('input').value, /^http:\/\/nvr.test\/s\/guest_token_/);
    shown.querySelector('form').dispatch('submit');
    await settle(10);
    assert.match(env.dom.texts(), /Lobby repair/);
  } finally {
    env.dom.restore();
  }
});

test('new link to a saved view: sent by its slug, as GET /api/views names it; listed under the view\'s name', async () => {
  const env = await setup();
  try {
    const page = createLinksPage(env.dom.body, { api: env.api, caps: env.caps, now: () => NOW });
    await page.enter();
    await settle();
    env.dom.findAll('button').find((b) => env.dom.texts(b).includes('New link…')).click();
    await settle(10);
    const dialog = lastDialog(env.dom);
    selectOf(dialog, 'What it opens').value = 'view:entrances';
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    const post = env.org.log.find((l) => l.method === 'POST');
    assert.deepEqual(post.body.resource, { type: 'view', id: 'entrances' });
    lastDialog(env.dom).querySelector('form').dispatch('submit');
    await settle(10);
    assert.deepEqual(env.org.state.links[0].resource, { type: 'view', id: '0193f3a0-7777-7000-8000-00000000e001', name: 'Entrances' });
    assert.match(env.dom.texts(), /Saved view Entrances · live/);
  } finally {
    env.dom.restore();
  }
});

test('the plan\'s link count reached: New link… is off and says why', async () => {
  const env = await setup();
  try {
    env.org.state.guestLinkMax = 1;
    await env.caps.start();
    const page = createLinksPage(env.dom.body, { api: env.api, caps: env.caps });
    await page.enter();
    await settle();
    const add = env.dom.findAll('button').find((b) => env.dom.texts(b).includes('New link…'));
    assert.equal(add.disabled, true);
    assert.match(env.dom.texts(), /as many live links as your plan allows/);
  } finally {
    env.dom.restore();
  }
});

function guestTimers() {
  const calls = { timeouts: [], intervals: [] };
  return {
    calls,
    setTimeout: (fn, ms) => { calls.timeouts.push({ fn, ms }); return calls.timeouts.length; },
    setInterval: (fn, ms) => { calls.intervals.push({ fn, ms }); return calls.intervals.length; },
    clearTimeout: () => undefined, clearInterval: () => undefined,
  };
}

test('guest view: a link open for 30 days sets no end timer (it would fire at once); the check still ends it', async () => {
  const env = await setup({}, '#/guest');
  try {
    const until = NOW + 30 * 86_400_000;
    env.org.state.guestCaps = { mode: 'guest', user: null, orgPerms: [], cameraPerms: { 'c3d4e5f6:1': ['live.view'] }, recorderPerms: {}, constraints: { playbackMaxDays: 0, until } };
    env.org.state.guestLink = { kind: 'camera', label: 'Lobby', expiresAt: new Date(until).toISOString() };
    const timers = guestTimers();
    await startGuest({ request: env.request, doc: globalThis.document, now: () => NOW, timers });
    assert.deepEqual(timers.calls.timeouts, []);
    assert.equal(timers.calls.intervals[0].ms, 30_000);
  } finally {
    env.dom.restore();
  }
});

test('guest view: only the link\'s camera, live, with its end; no sign-in redirect when it ends', async () => {
  const env = await setup({}, '#/guest');
  try {
    env.org.state.guestCaps = { mode: 'guest', user: null, orgPerms: [], cameraPerms: { 'c3d4e5f6:1': ['live.view'] }, recorderPerms: {}, constraints: { playbackMaxDays: 0, until: NOW + 7_200_000 } };
    env.org.state.guestLink = { kind: 'camera', label: 'Lobby repair', expiresAt: new Date(NOW + 3_600_000).toISOString() };
    const timers = guestTimers();
    const guest = await startGuest({ request: env.request, doc: globalThis.document, now: () => NOW, timers });
    assert.equal(guest.shown, true);
    assert.equal(env.dom.body.dataset.auth, 'guest');
    const text = env.dom.texts();
    assert.match(text, /Lobby repair \| Open until/);
    const frames = env.dom.findAll('iframe');
    assert.equal(frames.length, 1);
    assert.equal(frames[0].getAttribute('src'), 'media/stream.html?src=nvr_c3d4e5f6_102&mode=mse');
    assert.equal(frames[0].getAttribute('title'), 'Live: Lobby');
    assert.equal(timers.calls.timeouts[0].ms, 3_600_000, 'stops at the link\'s end');
    assert.equal(timers.calls.intervals[0].ms, 30_000);

    env.org.state.guestCaps = null; // the link was withdrawn: the next look finds no guest
    await timers.calls.intervals[0].fn();
    await settle();
    assert.match(env.dom.texts(), /Link ended \| This link has ended/);
    assert.equal(env.dom.findAll('iframe').length, 0);
    assert.equal(env.dom.location.hash, '#/guest', 'never sent to sign-in');
  } finally {
    env.dom.restore();
  }
});

test('guest view: a clip link offers the download; a signed-in person is told the link opens as them', async () => {
  const env = await setup({}, '#/guest');
  try {
    env.org.state.guestCaps = { mode: 'guest', user: null, orgPerms: [], cameraPerms: {}, constraints: { playbackMaxDays: 0, until: null } };
    env.org.state.guestLink = { kind: 'clip', label: null, expiresAt: null, clip: { name: 'Delivery at the gate', url: 'api/guest/clip/file' } };
    await startGuest({ request: env.request, doc: globalThis.document, now: () => NOW, timers: guestTimers() });
    assert.match(env.dom.texts(), /Shared video.*Saved video: Delivery at the gate.*Download the video/s);
    assert.equal(env.dom.findAll('a').find((a) => a.getAttribute('download') !== null).getAttribute('href'), 'api/guest/clip/file');

    env.org.state.guestCaps = null;
    await startGuest({ request: env.request, doc: globalThis.document, now: () => NOW, timers: guestTimers() });
    assert.match(env.dom.texts(), /You are signed in, so this link opens as you/);
  } finally {
    env.dom.restore();
  }
});

// Review item 18: the words follow the link's kind; an evidence pack is not called a video.
test('guest view: an evidence link says evidence pack, in its title, its line and its button', async () => {
  const env = await setup({}, '#/guest');
  try {
    env.org.state.guestCaps = { mode: 'guest', user: null, orgPerms: [], cameraPerms: {}, constraints: { playbackMaxDays: 0, until: null } };
    env.org.state.guestLink = { kind: 'evidence', label: null, expiresAt: null, clip: { name: 'Gate, 22 Dec', url: 'api/guest/evidence/file' } };
    await startGuest({ request: env.request, doc: globalThis.document, now: () => NOW, timers: guestTimers() });
    const text = env.dom.texts();
    assert.match(text, /Shared evidence pack.*Evidence pack: Gate, 22 Dec.*Download the evidence pack/s);
    assert.doesNotMatch(text, /video/i);
    assert.match(globalThis.document.title, /^Shared evidence pack/);
  } finally {
    env.dom.restore();
  }
});

test('guest view: with sign-in off (a legacy document) it steps aside for the app', async () => {
  const env = await setup({}, '#/guest');
  try {
    env.org.state.guestCaps = { mode: 'legacy' };
    const guest = await startGuest({ request: env.request, doc: globalThis.document, now: () => NOW, timers: guestTimers() });
    assert.equal(guest.shown, false);
    assert.equal(env.dom.body.dataset.auth, undefined);
  } finally {
    env.dom.restore();
  }
});
