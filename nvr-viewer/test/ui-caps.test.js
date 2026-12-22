import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allows, createCaps, featureIn, nodeAllowed } from '../public/js/caps.js';
import { allowedItems } from '../public/js/ui-kit.js';
import { cameraWriteReason, ROLE_REASON, settingsControls } from '../public/js/write-gate.js';
import { bannerView, startSupportBanner } from '../public/js/org/support-banner.js';
import { needAttrs } from '../public/js/grid.js';
import { FakeElement } from './helpers/fake-dom.js';
import { installAuthDom, settle } from './helpers/auth-dom.js';

/** A §8.5 document. */
const DOC = Object.freeze({
  version: 'v1',
  mode: 'member',
  user: { id: 'u1', name: 'Asha', email: 'asha@acme.test', mfa: true },
  org: { id: 'o1', name: 'Acme', kind: 'business', plan: 'business', status: 'active' },
  support: null,
  features: { 'live.view': true, 'live.ptz': true, 'recordings.playback': true, 'live.tours': false },
  featureWhyOff: { 'live.tours': 'NOT_IN_PLAN' },
  limits: {},
  orgPerms: ['recorders.read', 'live.view'],
  recorderPerms: { a1b2c3d4: ['settings.read'] },
  cameraPerms: { 'a1b2c3d4:3': ['ptz.control'] },
  constraints: { playbackMaxDays: 30, until: null },
});

test('no document (sign-in off) allows everything', () => {
  assert.equal(allows(null, 'settings.write'), true);
  assert.equal(featureIn(null, 'ai.lab'), true);
  const node = new FakeElement('button');
  node.setAttribute('data-perm', 'org.owner');
  assert.equal(nodeAllowed(null, node), true);
});

test('can() unions org, recorder and camera rights', () => {
  const cases = [
    ['live.view', {}, true],
    ['live.view', { nvrId: 'ffff0000', cameraNo: 1 }, true],
    ['settings.read', { nvrId: 'a1b2c3d4' }, true],
    ['settings.read', { nvrId: 'a1b2c3d4', cameraNo: 2 }, true],
    ['settings.read', { nvrId: 'ffff0000' }, false],
    ['settings.read', {}, true], // anywhere
    ['ptz.control', { nvrId: 'a1b2c3d4', cameraNo: 3 }, true],
    ['ptz.control', { nvrId: 'a1b2c3d4', cameraNo: 4 }, false],
    ['ptz.control', { nvrId: 'a1b2c3d4' }, true], // one of its cameras
    ['ptz.control', { nvrId: 'ffff0000' }, false],
    ['ptz.control', {}, true],
    ['settings.write', {}, false],
  ];
  cases.forEach(([perm, ref, want]) => assert.equal(allows(DOC, perm, ref), want, `${perm} ${JSON.stringify(ref)}`));
});

test('marked controls: data-perm is any-of, data-cap needs every feature', () => {
  const node = (attrs) => {
    const n = new FakeElement('button');
    Object.entries(attrs).forEach(([k, v]) => n.setAttribute(k, v));
    return n;
  };
  assert.equal(nodeAllowed(DOC, node({ 'data-perm': 'settings.write live.view' })), true);
  assert.equal(nodeAllowed(DOC, node({ 'data-perm': 'settings.write' })), false);
  assert.equal(nodeAllowed(DOC, node({ 'data-cap': 'live.view live.tours' })), false);
  assert.equal(nodeAllowed(DOC, node({ 'data-perm': 'ptz.control', 'data-cap': 'live.ptz', 'data-nvr': 'a1b2c3d4', 'data-camera': '3' })), true);
  assert.equal(nodeAllowed(DOC, node({ 'data-perm': 'ptz.control', 'data-cap': 'live.ptz', 'data-nvr': 'a1b2c3d4', 'data-camera': '1' })), false);
});

test('tile tools carry their marks', () => {
  assert.deepEqual(needAttrs({ perm: 'ptz.control', cap: 'live.ptz', nvrId: 'a1', cameraNo: 3 }),
    { 'data-perm': 'ptz.control', 'data-cap': 'live.ptz', 'data-nvr': 'a1', 'data-camera': '3' });
  assert.deepEqual(needAttrs({ cap: 'live.popout', nvrId: 'a1', cameraNo: 3 }), { 'data-cap': 'live.popout' });
  assert.deepEqual(needAttrs(undefined), {});
});

function fakeCaps(first = DOC) {
  let policyFn = null;
  const timers = [];
  let loads = 0;
  let next = first;
  const caps = createCaps({
    load: async () => { loads += 1; return next; },
    watch: (fn) => { policyFn = fn; return () => { policyFn = null; }; },
    now: () => Date.parse('2026-12-22T10:00:00Z'),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: () => undefined,
  });
  return { caps, timers, policy: (v) => policyFn(v), loads: () => loads, setNext: (d) => { next = d; } };
}

test('start uses the document /api/me carried, without reading it again', async () => {
  const f = fakeCaps();
  await f.caps.start(DOC);
  assert.equal(f.loads(), 0);
  assert.equal(f.caps.can('live.view'), true);
  assert.equal(f.caps.can('settings.write'), false);
  assert.equal(f.caps.whyOff('live.tours'), 'NOT_IN_PLAN');
  assert.equal(f.caps.whyOff('live.view'), null);
});

test('a new X-Nvr-Policy reads the document again; the same one does not', async () => {
  const f = fakeCaps();
  await f.caps.start(DOC);
  const seen = [];
  f.caps.onChange((d) => seen.push(d.version));
  f.policy('v1');
  await settle();
  assert.equal(f.loads(), 0);
  f.setNext({ ...DOC, version: 'v2', orgPerms: [...DOC.orgPerms, 'settings.write'] });
  f.policy('v2');
  await settle();
  assert.equal(f.loads(), 1);
  assert.deepEqual(seen, ['v2']);
  assert.equal(f.caps.can('settings.write'), true);
});

test('constraints.until reads the document again at that time', async () => {
  const f = fakeCaps();
  await f.caps.start({ ...DOC, constraints: { until: '2026-12-22T18:00:00Z' } });
  assert.equal(f.timers.at(-1).ms, 8 * 3600 * 1000);
  f.timers.at(-1).fn();
  await settle();
  assert.equal(f.loads(), 1);
});

test('until may be ms since the epoch, as the server sends it', async () => {
  const f = fakeCaps();
  await f.caps.start({ ...DOC, constraints: { until: Date.parse('2026-12-22T10:30:00Z') } });
  assert.equal(f.timers.at(-1).ms, 30 * 60 * 1000);
});

test('platform permissions count for staff', () => {
  assert.equal(allows({ ...DOC, platformPerms: ['platform.diagnostics'] }, 'platform.diagnostics'), true);
  assert.equal(allows(DOC, 'platform.diagnostics'), false);
});

test('a failed read keeps what there was', async () => {
  const caps = createCaps({ load: async () => { throw new Error('offline'); }, watch: () => () => undefined });
  await caps.start();
  assert.equal(caps.current(), null);
  assert.equal(caps.can('anything'), true);
});

test('apply marks what may not show, and unmarks it when rights come', async () => {
  const dom = installAuthDom();
  try {
    const f = fakeCaps();
    const write = new FakeElement('button');
    write.setAttribute('data-perm', 'settings.write');
    const view = new FakeElement('li');
    view.setAttribute('data-perm', 'live.view');
    dom.body.append(write, view);
    await f.caps.start(DOC);
    assert.equal(write.getAttribute('data-denied'), '');
    assert.equal(view.getAttribute('data-denied'), null);
    f.caps.set({ ...DOC, orgPerms: ['settings.write'] });
    assert.equal(write.getAttribute('data-denied'), null);
    assert.equal(view.getAttribute('data-denied'), '');
  } finally {
    dom.restore();
  }
});

test('menus leave out what the person may not use, and stray separators', () => {
  const can = { can: (perm) => perm !== 'recorders.manage', feature: (k) => k !== 'live.shareQr' };
  const items = [
    { label: 'Details' },
    { label: 'QR', cap: 'live.shareQr' },
    'separator',
    { label: 'Remove…', perm: 'recorders.manage' },
  ];
  assert.deepEqual(allowedItems(items, can).map((i) => i.label ?? i), ['Details']);
  assert.equal(allowedItems(items, { can: () => true, feature: () => true }).length, 4);
});

test('write gate: the role reason comes first', () => {
  assert.equal(cameraWriteReason('hikvision', { canWrite: false }), ROLE_REASON);
  assert.equal(cameraWriteReason('hikvision'), '');
  assert.deepEqual({ ...settingsControls({ deviceName: true, ntp: true }, { canWrite: false }) },
    { name: false, ntp: false, save: false, note: ROLE_REASON });
  assert.equal(settingsControls({ deviceName: true, ntp: true }).save, true);
});

const NOW = Date.parse('2026-12-22T10:00:00Z');
const supportDoc = (support) => ({ ...DOC, support });

test('banner: none without a support session', () => {
  assert.equal(bannerView(DOC, NOW), null);
  assert.equal(bannerView(null, NOW), null);
});

test('banner: enter session, read-only, time left', () => {
  const v = bannerView(supportDoc({ id: 's1', mode: 'enter', staffName: 'Sam', expiresAt: '2026-12-22T10:42:10Z', writeAllowed: false }), NOW);
  assert.equal(v.who, 'Support session in Acme');
  assert.equal(v.access, 'Read-only');
  assert.equal(v.left, '43 min left');
  assert.equal(v.canAskWrite, true);
});

test('banner: impersonation names the person; ended sessions say so', () => {
  const v = bannerView(supportDoc({ id: 's1', mode: 'impersonate', expiresAt: '2026-12-22T09:00:00Z', writeAllowed: true }), NOW);
  assert.equal(v.who, 'Viewing Acme as Asha');
  assert.equal(v.access, 'Changes allowed');
  assert.equal(v.left, 'Ended');
  assert.equal(v.canAskWrite, false);
});

test('banner: break-glass is red, for the staff member in it and for the org after it', () => {
  const v = bannerView(supportDoc({ id: 's1', mode: 'enter', expiresAt: '2026-12-22T10:30:00Z', writeAllowed: false, breakGlass: true }), NOW);
  assert.equal(v.alarm, true);
  assert.match(v.who, /^Break-glass: Support session in Acme/);
  const notice = bannerView({ ...DOC, breakGlass: { at: '2026-12-20T08:00:00Z', staffName: 'Sam Lee', endedAt: '2026-12-20T08:40:00Z' } }, NOW);
  assert.equal(notice.alarm, true);
  assert.equal(notice.notice, true);
  assert.match(notice.who, /^Sam Lee entered Acme on .* without your approval \(break-glass\)$/);
  assert.equal(notice.canLeave, false);
  assert.equal(bannerView(supportDoc({ id: 's1', mode: 'enter', expiresAt: '2026-12-22T10:30:00Z', writeAllowed: false }), NOW).alarm, false);
});

test('banner: outside the org\'s approved networks, it says so plainly, with no buttons', () => {
  const v = bannerView({ ...DOC, blocked: 'IP_NOT_ALLOWED', orgPerms: [] }, NOW);
  assert.equal(v.who, 'Your organisation only allows access from approved networks. You\'re on a different network right now.');
  assert.equal(v.blocked, true);
  assert.equal(v.alarm, false);
  assert.deepEqual([v.canAskWrite, v.canLeave, v.access, v.left], [false, false, '', '']);
  assert.equal(bannerView({ ...DOC, blocked: 'SOMETHING_ELSE' }, NOW), null, 'only reasons it can say');
});

test('banner: the network notice shows at the top of the app', () => {
  const dom = installAuthDom();
  try {
    const caps = { current: () => ({ ...DOC, blocked: 'IP_NOT_ALLOWED' }), onChange: () => () => undefined, reload: async () => undefined };
    const banner = startSupportBanner({ caps, request: async () => ({}), onSupportReadOnly: () => () => undefined,
      ask: async () => null, onLeft: () => undefined, now: () => NOW });
    banner.stop();
    const region = dom.body.querySelector('.support-banner');
    assert.equal(region.hidden, false);
    assert.equal(region.getAttribute('aria-label'), 'Network notice');
    assert.match(dom.texts(region), /only allows access from approved networks/);
    assert.ok(region.querySelectorAll('button').every((b) => b.hidden));
    assert.equal(region.querySelector('a').hidden, true);
  } finally {
    dom.restore();
  }
});

test('banner: request write access asks for a reason, then reloads', async () => {
  const dom = installAuthDom();
  try {
    const sent = [];
    let doc = supportDoc({ id: 's1', mode: 'enter', expiresAt: '2026-12-22T11:00:00Z', writeAllowed: false });
    const listeners = [];
    const caps = { current: () => doc, onChange: (fn) => listeners.push(fn), reload: async () => { doc = supportDoc({ ...doc.support, writeAllowed: true }); listeners.forEach((fn) => fn(doc)); } };
    const banner = startSupportBanner({
      caps, request: async (m, u, b) => { sent.push([m, u, b]); return {}; }, onSupportReadOnly: () => () => undefined,
      ask: async () => 'Ticket 42', onLeft: () => undefined, now: () => NOW,
    });
    banner.stop();
    assert.match(dom.texts(), /Support session in Acme/);
    assert.equal(dom.body.getAttribute('data-support'), '');
    const ask = dom.body.querySelectorAll('button').find((b) => b.textContent === 'Request write access');
    ask.click();
    await settle();
    assert.deepEqual(sent[0], ['POST', 'api/platform/support-sessions/s1/elevate', { reason: 'Ticket 42' }]);
    assert.match(dom.texts(), /Changes allowed/);
    assert.equal(ask.hidden, true);
  } finally {
    dom.restore();
  }
});

test('banner: where the org approves changes, the first request waits; asking again sends the approval', async () => {
  const dom = installAuthDom();
  try {
    const sent = [];
    let doc = supportDoc({ id: 's1', mode: 'enter', expiresAt: '2026-12-22T11:00:00Z', writeAllowed: false });
    const listeners = [];
    const caps = { current: () => doc, onChange: (fn) => listeners.push(fn), reload: async () => { doc = supportDoc({ ...doc.support, writeAllowed: true }); listeners.forEach((fn) => fn(doc)); } };
    const answers = [
      { approvalRequestId: 'a1', existing: false, expiresAt: '2026-12-23T10:00:00Z' }, // 202: asked
      Promise.reject(Object.assign(new Error('not valid'), { code: 'APPROVAL_INVALID' })), // a1 was denied
      { approvalRequestId: 'a2', existing: false, expiresAt: '2026-12-23T10:00:00Z' }, // asked afresh
      { id: 's1', writeAllowed: true }, // a2 approved
    ];
    answers[1].catch(() => undefined);
    const banner = startSupportBanner({
      caps, request: async (m, u, b) => { sent.push(b); return answers.shift(); }, onSupportReadOnly: () => () => undefined,
      ask: async () => 'Ticket 42', onLeft: () => undefined, now: () => NOW,
    });
    banner.stop();
    const ask = dom.body.querySelectorAll('button').find((b) => b.textContent === 'Request write access');
    ask.click();
    await settle();
    assert.match(dom.texts(), /approves changes first/);
    assert.match(dom.texts(), /Read-only/);
    ask.click();
    await settle();
    assert.deepEqual(sent.slice(1), [{ reason: 'Ticket 42', approvalRequestId: 'a1' }, { reason: 'Ticket 42' }],
      'a refused approval is forgotten and the request made afresh');
    ask.click();
    await settle();
    assert.deepEqual(sent[3], { reason: 'Ticket 42', approvalRequestId: 'a2' });
    assert.match(dom.texts(), /Changes allowed/);
  } finally {
    dom.restore();
  }
});
