// Review fix (2026-12-22): a view guest link keeps the cameras the view had when the link was made. Its
// maker's right to give each one was checked then (assertCanGive); someone who later adds a camera to the
// view (views.manage, no shareLinks.manage) must not hand that camera to every link holder. A camera taken
// out of the view leaves the link too.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeOrg, actorFor } from './helpers/tenancy-fixture.js';
import { openInvitationWorld, FAST_HASHER, PUBLIC_URL } from './helpers/invitation-world.js';
import { createShareLinks } from '../src/tenancy/share-links.js';

const DAY = 24 * 3600e3;
let w; let t; let acme; let links; let at; let rec;
const tokenOf = (url) => url.split('/s/')[1];
let ipN = 0;
const freshIp = () => `198.51.100.${(ipN += 1)}`;

before(async () => {
  w = await openInvitationWorld();
  t = w.t;
  at = Date.now();
  acme = await makeOrg(t, 'acme-vl', { plan: 'business' });
  links = createShareLinks({ db: t.db, sys: t.systemFor('src/tenancy/share-links.js'), publicUrl: PUBLIC_URL,
    throttle: w.throttle, hasher: FAST_HASHER, now: () => at });
  rec = (await t.admin.query('select public_id::text as pid from app.recorders where id = $1', [acme.recorder])).rows[0].pid.trim();
});
after(() => t.close());

const tile = (cameraNo) => ({ nvrId: rec, cameraNo });
const setTiles = (viewId, tiles) => t.admin.query('update app.views set tiles = $2 where id = $1', [viewId, JSON.stringify(tiles)]);
const camerasOf = (guest) => guest.principal.shareLink.resources.map((r) => r.cameraNo).sort();

async function viewLink(slug, tiles) {
  const { rows: [view] } = await t.admin.query(`insert into app.views (org_id, slug, name, layout, tiles)
    values ($1, $2, $2, 4, $3) returning id`, [acme.org, slug, JSON.stringify(tiles)]);
  const admin = await actorFor(t, acme.org, acme.admin, { now: at });
  const made = await links.create(admin, { resource: { type: 'view', id: view.id }, permissions: ['live.view'],
    validUntil: new Date(at + DAY).toISOString() });
  const { token } = await links.open({ token: tokenOf(made.url), ip: freshIp() });
  return { viewId: view.id, linkId: made.id, token };
}

test('a camera added to the view later is not shared through an existing link', async () => {
  const { viewId, token } = await viewLink('lobby-vl', [tile(1)]);
  assert.deepEqual(camerasOf(await links.guestFor(token)), [1]);
  await setTiles(viewId, [tile(1), tile(2)]);
  assert.deepEqual(camerasOf(await links.guestFor(token)), [1], 'camera 2 was not in the view when the link was made');
});

test('a camera taken out of the view leaves the link; with none left the link gives nothing', async () => {
  const { viewId, token } = await viewLink('desk-vl', [tile(1), tile(2)]);
  await setTiles(viewId, [tile(2), null]);
  assert.deepEqual(camerasOf(await links.guestFor(token)), [2]);
  await setTiles(viewId, [tile(3)]);
  assert.equal(await links.guestFor(token), null, 'none of the shared cameras is in the view any more');
});

test('the cameras are saved on the link row, without repeats or empty tiles', async () => {
  const { linkId } = await viewLink('yard-vl', [tile(2), null, tile(2), tile(1)]);
  const { rows: [row] } = await t.admin.query('select view_cameras from app.share_links where id = $1', [linkId]);
  assert.deepEqual(row.view_cameras, [{ nvrId: rec, cameraNo: 2 }, { nvrId: rec, cameraNo: 1 }]);
});
