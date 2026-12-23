import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequest } from '../public/js/api.js';
import { createCaps, NO_ORG_DOC } from '../public/js/caps.js';
import { createOrgApi } from '../public/js/org/org-api.js';
import { noOrgView, noOrgWords, sharedRecordersText, startNoOrg } from '../public/js/org/no-org.js';
import { startOrg } from '../public/js/org/org-start.js';
import { createMockAuthServer } from './helpers/mock-auth-server.js';
import { createMockOrgServer } from './helpers/mock-org-server.js';
import { installAuthDom, settle } from './helpers/auth-dom.js';
import { FakeElement } from './helpers/fake-dom.js';

const DENIED_ATTR = 'data-denied';

async function signedInWithoutOrg() {
  const dom = installAuthDom({ hash: '#/home' });
  const auth = createMockAuthServer({ signedIn: 'ana@example.com', stepUpFresh: true });
  const org = createMockOrgServer({ auth, noOrg: true });
  const request = createRequest({ fetchImpl: org.fetch });
  const me = await request('GET', 'api/me');
  const caps = createCaps({ load: () => request('GET', 'api/me/capabilities'), watch: () => () => undefined });
  return { dom, org, request, me, caps };
}

test('no organisation: a document that allows nothing, not the no-document of sign-in off', async () => {
  const { dom, me, caps } = await signedInWithoutOrg();
  try {
    assert.equal(me.capabilities, null);
    assert.equal(me.activeOrgId, null);
    await caps.start(me.capabilities, { noOrg: true });
    assert.deepEqual(caps.current(), NO_ORG_DOC);
    assert.equal(caps.can('live.view'), false);
    assert.equal(caps.can('recorders.manage', { nvrId: 'a1' }), false);
    assert.equal(caps.feature('live.view'), false);
    const control = new FakeElement('button');
    control.setAttribute('data-perm', 'recorders.manage');
    caps.apply(control);
    assert.equal(control.getAttribute(DENIED_ATTR), '', 'org controls are hidden');
    const off = createCaps({ load: async () => null, watch: () => () => undefined });
    await off.start();
    assert.equal(off.can('live.view'), true, 'sign-in off still allows everything');
  } finally {
    dom.restore();
  }
});

test('no organisation: Home says so plainly and lists what is shared; no org switcher', async () => {
  const { dom, request, me, caps } = await signedInWithoutOrg();
  try {
    await caps.start(me.capabilities, { noOrg: true });
    const nav = new FakeElement('nav');
    nav.classList.add('app-nav');
    const home = new FakeElement('section');
    home.setAttribute('id', 'section-home');
    dom.body.append(nav, home);
    startOrg({ caps, request, session: { me } });
    await settle(10);
    assert.equal(dom.body.querySelector('#org-switch'), null, 'no switcher to break');
    assert.equal(dom.body.getAttribute('data-no-org'), '');
    const view = dom.body.querySelector('.no-org-view');
    assert.ok(view, 'stands in for Home');
    assert.match(dom.texts(view), /You're not in an organisation yet.*Shared with me.*Beta Stores.*· Shop floor \(1 camera\)/s);
  } finally {
    dom.restore();
  }
});

test('no-org view: loading, nothing shared, a failure; in an org it does nothing', () => {
  const dom = installAuthDom();
  try {
    assert.match(dom.texts(noOrgView(null)), /Loading what is shared with you/);
    assert.match(dom.texts(noOrgView([])), /Nothing is shared with you right now/);
    assert.match(dom.texts(noOrgView(new Error('Offline.'))), /Couldn't load what is shared with you\. Offline\./);
    assert.equal(sharedRecordersText([{ name: 'Gate', cameras: [1, 2] }, { name: 'Yard' }]), 'Gate (2 cameras), Yard');
    assert.equal(startNoOrg({ caps: { current: () => ({ org: { id: 'o1' } }) }, api: {} }), null);
  } finally {
    dom.restore();
  }
});

test('an organisation closed to them: the page says which and why', () => {
  const dom = installAuthDom();
  try {
    assert.match(dom.texts(noOrgView([], { name: 'Acme', why: 'suspended' })), /Acme is suspended/);
    assert.match(noOrgWords({ name: 'Acme', why: 'pending_deletion' }).title, /^Acme has been deleted$/);
    assert.match(noOrgWords({ name: 'Acme', why: 'member_suspended' }).title, /^Your access to Acme is paused$/);
    assert.match(noOrgWords(null).title, /not in an organisation yet/);
  } finally {
    dom.restore();
  }
});
