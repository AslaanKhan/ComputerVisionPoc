import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequest } from '../public/js/api.js';
import { createCaps } from '../public/js/caps.js';
import { canLinkItem, openItemLink, LINK_MADE } from '../public/js/share/item-link.js';
import { createEvidencePanel } from '../public/js/recordings/evidence.js';
import { createSavedVideos } from '../public/js/recordings/saved-videos.js';
import { createMockAuthServer } from './helpers/mock-auth-server.js';
import { createMockOrgServer } from './helpers/mock-org-server.js';
import { installAuthDom, settle } from './helpers/auth-dom.js';

const NOW = Date.parse('2026-12-22T10:00:00Z');
const capsOf = (doc) => ({ current: () => doc, can: (perm) => doc === null || doc.orgPerms.includes(perm), feature: (k) => doc === null || doc.features[k] === true });

test('Guest link… shows only when signed in, with the right, the plan and the right to download it', () => {
  const full = { org: { id: 'o1' }, orgPerms: ['shareLinks.manage', 'exports.download', 'evidence.download'], features: { 'sharing.guestLinks': true } };
  assert.equal(canLinkItem('clip', {}, capsOf(null)), false, 'sign-in off: never');
  assert.equal(canLinkItem('clip', {}, capsOf(full)), true);
  assert.equal(canLinkItem('evidence', {}, capsOf(full)), true);
  assert.equal(canLinkItem('clip', {}, capsOf({ ...full, orgPerms: ['shareLinks.manage'] })), false, 'they may not download it themselves');
  assert.equal(canLinkItem('clip', {}, capsOf({ ...full, features: {} })), false, 'not in the plan');
  assert.equal(canLinkItem('view', {}, capsOf(full)), false, 'only clips and evidence packs here');
});

async function setup() {
  const dom = installAuthDom({ hash: '#/recordings' });
  const auth = createMockAuthServer({ signedIn: 'ana@example.com', stepUpFresh: true });
  const org = createMockOrgServer({ auth });
  const request = createRequest({ fetchImpl: org.fetch });
  const caps = createCaps({ load: () => request('GET', 'api/me/capabilities'), watch: () => () => undefined });
  await caps.start();
  return { dom, org, caps, request };
}

test('a guest link to a saved video: no camera or view to pick, only how long and the limits; the address shown once', async () => {
  const env = await setup();
  try {
    const made = openItemLink({ kind: 'clip', id: 'clip_a1b2c3d4_rec_20261222T100000', label: 'Front gate · Camera 1' }, { caps: env.caps, request: env.request, now: () => NOW });
    await settle(10);
    const dialog = env.dom.findAll('dialog').at(-1);
    const text = env.dom.texts(dialog);
    assert.match(text, /download the saved video "Front gate · Camera 1"/);
    assert.doesNotMatch(text, /What it opens|What the guest can do|Recordings from/);
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    const post = env.org.log.find((l) => l.method === 'POST');
    assert.equal(post.path, 'api/orgs/o1/share-links');
    assert.deepEqual(post.body.resource, { type: 'clip', id: 'clip_a1b2c3d4_rec_20261222T100000' });
    assert.deepEqual(post.body.permissions, ['exports.download']);
    assert.equal(post.body.validUntil, new Date(NOW + 86_400_000).toISOString(), 'a day to start with');
    const shown = env.dom.findAll('dialog').at(-1);
    assert.match(shown.querySelector('input').value, /^http:\/\/nvr\.test\/s\/guest_token_/);
    shown.querySelector('form').dispatch('submit');
    assert.equal(await made, true);
  } finally {
    env.dom.restore();
  }
});

test('the evidence list offers Guest link… on a ready pack, and says where the link is kept', async () => {
  const dom = installAuthDom({ hash: '#/recordings' });
  const opened = [];
  try {
    const packs = [
      { id: 'ev1', nvrId: 'a1b2c3d4', cameraNo: 1, state: 'done', size: 2048, stamp: '20261222T100000' },
      { id: 'ev2', nvrId: 'a1b2c3d4', cameraNo: 1, state: 'building', step: 'packing' },
    ];
    const panel = createEvidencePanel({
      confirm: async () => true, cameraName: () => '', recorderName: () => 'Front gate',
      api: { list: async () => ({ available: true, watermark: false, packs }), fileUrl: (id) => `api/evidence/${id}/file` },
      guestLinks: { can: (kind, ref) => kind === 'evidence' && ref.nvrId === 'a1b2c3d4', open: async (item) => { opened.push(item); return true; } },
    });
    await panel.refresh();
    const links = panel.element.querySelectorAll('button').filter((b) => b.textContent === 'Guest link…');
    assert.equal(links.length, 1, 'only the ready pack');
    links[0].click();
    await settle();
    assert.deepEqual(opened, [{ kind: 'evidence', id: 'ev1', label: 'Front gate · Camera 1, recorded from 2026-12-22 10:00:00' }]);
    assert.match(dom.texts(panel.element), new RegExp(LINK_MADE.slice(0, 20)));
    panel.destroy();
  } finally {
    dom.restore();
  }
});

test('saved videos: Guest link… on a finished video only, and never when it may not show', async () => {
  const dom = installAuthDom({ hash: '#/recordings' });
  const before = globalThis.fetch;
  const clips = [
    { id: 'c1', nvrId: 'a1b2c3d4', kind: 'rec', source: 1, state: 'done', size: 1024, meta: { cameraNo: 1, start: '2026-12-22T10:00:00', end: '2026-12-22T10:05:00' } },
    { id: 'c2', nvrId: 'a1b2c3d4', kind: 'live', source: 102, state: 'failed', error: 'The recorder stopped sending' },
  ];
  globalThis.fetch = async () => new Response(JSON.stringify({ success: true, data: { available: true, clips } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  try {
    const asked = [];
    const make = (allowed) => createSavedVideos({
      getContext: () => ({ nvrId: 'a1b2c3d4', cameraNo: 1, date: '2026-12-22', position: null, playback: true }),
      recorderName: () => 'Front gate',
      guestLinks: { can: (kind, ref) => { asked.push([kind, ref]); return allowed; }, open: async () => true },
    });
    const shown = make(true);
    await shown.refresh();
    const buttons = shown.savedSection.querySelectorAll('button').filter((b) => b.textContent === 'Guest link…');
    assert.equal(buttons.length, 1);
    assert.deepEqual(asked[0], ['clip', { nvrId: 'a1b2c3d4', cameraNo: 1 }]);

    const hidden = make(false);
    await hidden.refresh();
    assert.equal(hidden.savedSection.querySelectorAll('button').some((b) => b.textContent === 'Guest link…'), false);
  } finally {
    globalThis.fetch = before;
    dom.restore();
  }
});
