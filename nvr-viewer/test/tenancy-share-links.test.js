// Guest share links (spec §9.8, §12.3, T6.6): managing them (shareLinks.manage, kind rules, no
// escalation, limit.guestLinks and limit.guestLinkDays, hashed tokens), opening them (window, uses,
// address list, password, rate limit), the guest session and the principal can() judges, and revocation.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { makeOrg, actorFor } from './helpers/tenancy-fixture.js';
import { openInvitationWorld, FAST_HASHER, PUBLIC_URL } from './helpers/invitation-world.js';
import { createShareLinks, GUEST_IDLE_MS } from '../src/tenancy/share-links.js';
import { readSnapshot } from '../src/policy/snapshot.js';
import { can } from '../src/policy/can.js';

const HOUR = 3600e3;
const DAY = 24 * HOUR;
let w; let t; let acme; let links; let audits; let at;
const clock = () => at;
const sha = (s) => createHash('sha256').update(s, 'utf8').digest();
const tokenOf = (url) => url.split('/s/')[1];
const inDays = (d) => new Date(at + d * DAY).toISOString();

before(async () => {
  w = await openInvitationWorld();
  t = w.t;
  at = Date.now();
  acme = await makeOrg(t, 'acme-s', { plan: 'business' });
  audits = [];
  links = createShareLinks({ db: t.db, sys: t.systemFor('src/tenancy/share-links.js'), publicUrl: PUBLIC_URL,
    throttle: w.throttle, hasher: FAST_HASHER, audit: { write: async (e) => { audits.push(e); } }, now: clock });
});
after(() => t.close());

async function refused(fn) {
  try { await fn(); } catch (err) { return err; }
  assert.fail('expected a refusal');
}
const adminOf = (org) => actorFor(t, org.org, org.admin, { now: at });
const cameraLink = (org, extra = {}) => ({ resource: { type: 'camera', id: org.cameras[0] }, permissions: ['live.view'],
  validUntil: inDays(1), ...extra });
let ipN = 0;
const freshIp = () => `198.51.100.${(ipN += 1)}`;

test('create gives the URL once and stores only the token hash; list shows the link without it', async () => {
  const made = await links.create(await adminOf(acme), cameraLink(acme, { label: 'Front gate for the plumber' }));
  assert.ok(made.url.startsWith(`${PUBLIC_URL}/s/`));
  const token = tokenOf(made.url);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  const { rows: [row] } = await t.admin.query('select token_hash, resource_type, camera_id from app.share_links where id = $1', [made.id]);
  assert.deepEqual(Buffer.from(row.token_hash), sha(token));
  assert.equal(row.resource_type, 'camera');
  const listed = (await links.list(await adminOf(acme))).find((l) => l.id === made.id);
  assert.deepEqual(listed.resource, { type: 'camera', id: acme.cameras[0], name: 'Camera 1' }, 'an unnamed camera is named by its number');
  assert.equal(listed.active, true);
  assert.equal(listed.hasPassword, false);
  assert.equal(listed.label, 'Front gate for the plumber');
  assert.ok(!JSON.stringify(listed).includes(token));
  assert.equal(audits.at(-1).action, 'share_link.create');
});

test('a link carries only its kind\'s permissions, on a resource of this org', async () => {
  const admin = await adminOf(acme);
  assert.equal((await refused(() => links.create(admin, cameraLink(acme, { permissions: ['exports.download'] })))).code, 'VALIDATION');
  const other = await makeOrg(t, 'other-s');
  assert.equal((await refused(() => links.create(admin, { ...cameraLink(acme), resource: { type: 'camera', id: other.cameras[0] } }))).code, 'VALIDATION');
  assert.equal((await refused(() => links.create(admin, cameraLink(acme, { validUntil: new Date(at - 1000).toISOString() })))).code, 'VALIDATION');
  assert.equal((await refused(() => links.create(admin, cameraLink(acme, { permissions: ['live.view'], extra: true })))).code, 'VALIDATION');
});

test('no escalation: the permissions must be the creator\'s own on the camera', async () => {
  const { rows: [role] } = await t.admin.query(`insert into app.roles (org_id, name, scope) values ($1, 'Link maker', 'org') returning id`, [acme.org]);
  await t.admin.query(`insert into app.role_permissions (role_id, org_id, permission) values ($1, $2, 'shareLinks.manage'), ($1, $2, 'live.view')`, [role.id, acme.org]);
  await t.admin.query('update app.memberships set role_id = $1 where org_id = $2 and user_id = $3', [role.id, acme.org, acme.viewer]);
  const maker = await actorFor(t, acme.org, acme.viewer, { now: at });
  await links.create(maker, cameraLink(acme));
  const err = await refused(() => links.create(maker, cameraLink(acme, { permissions: ['live.view', 'playback.view'] })));
  assert.equal(err.code, 'ESCALATION');
  const operator = await actorFor(t, acme.org, acme.operator, { now: at });
  assert.equal((await refused(() => links.create(operator, cameraLink(acme)))).status, 403);
});

test('limit.guestLinkDays caps how long a link lasts; limit.guestLinks counts live links', async () => {
  const pro = await makeOrg(t, 'pro-s', { plan: 'pro' }); // 7 days, 10 links
  const owner = await actorFor(t, pro.org, pro.owner, { now: at });
  const long = await refused(() => links.create(owner, cameraLink(pro, { validUntil: inDays(8) })));
  assert.equal(long.code, 'LIMIT_REACHED');
  assert.deepEqual(long.details, { key: 'limit.guestLinkDays', limit: 7 });
  for (let i = 0; i < 10; i += 1) await links.create(owner, cameraLink(pro));
  const many = await refused(() => links.create(owner, cameraLink(pro)));
  assert.equal(many.code, 'LIMIT_REACHED');
  assert.deepEqual(many.details, { limit: 10, used: 10 });
});

test('open makes a guest session that can() lets see only the link\'s camera', async () => {
  const made = await links.create(await adminOf(acme), cameraLink(acme));
  const opened = await links.open({ token: tokenOf(made.url), ip: freshIp(), userAgent: 'test' });
  assert.equal(opened.status, 'done');
  assert.ok(opened.expiresAt <= at + DAY);
  const { rows: [s] } = await t.admin.query(`select kind, user_id, share_link_id, active_org_id from app.sessions where token_hash = $1`, [sha(opened.token)]);
  assert.deepEqual({ ...s }, { kind: 'guest', user_id: null, share_link_id: made.id, active_org_id: acme.org });
  const found = await links.guestFor(opened.token);
  assert.equal(found.orgId, acme.org);
  assert.equal(found.principalKey, `link:${made.id}`);
  assert.equal(found.snapshotUserId, null);
  assert.equal(found.principal.kind, 'guest');
  assert.equal(found.principal.shareLink.kind, 'camera');
  const { snapshot } = await t.db.system('policy-load', (q) => readSnapshot(q, { orgId: acme.org, userId: null, now: at }));
  const ctx = { now: at, ip: '198.51.100.200' };
  const cam = (id) => ({ type: 'camera', orgId: acme.org, cameraId: id });
  assert.equal(can(found.principal, 'live.view', cam(acme.cameras[0]), ctx, snapshot).allow, true);
  assert.equal(can(found.principal, 'playback.view', cam(acme.cameras[0]), ctx, snapshot).allow, false);
  assert.equal(can(found.principal, 'live.view', cam(acme.cameras[1]), ctx, snapshot).allow, false);
  const { rows: [l] } = await t.admin.query('select use_count from app.share_links where id = $1', [made.id]);
  assert.equal(l.use_count, 1);
  assert.equal(audits.at(-1).action, 'share_link.open');
});

test('a password link asks first, refuses a wrong password, then opens', async () => {
  const made = await links.create(await adminOf(acme), cameraLink(acme, { password: 'open sesame' }));
  const token = tokenOf(made.url);
  const ip = freshIp();
  assert.deepEqual(await links.open({ token, ip }), { status: 'password' });
  assert.equal((await refused(() => links.open({ token, ip, password: 'nope nope' }))).code, 'BAD_PASSWORD');
  assert.equal((await links.open({ token, ip, password: 'open sesame' })).status, 'done');
});

test('uses, address list, window and unknown tokens', async () => {
  const admin = await adminOf(acme);
  const once = await links.create(admin, cameraLink(acme, { maxUses: 1 }));
  await links.open({ token: tokenOf(once.url), ip: freshIp() });
  assert.equal((await refused(() => links.open({ token: tokenOf(once.url), ip: freshIp() }))).code, 'TOKEN_INVALID');
  const office = await links.create(admin, cameraLink(acme, { ipAllow: ['10.0.0.0/8'] }));
  assert.equal((await refused(() => links.open({ token: tokenOf(office.url), ip: '203.0.113.50' }))).code, 'IP_NOT_ALLOWED');
  assert.equal((await links.open({ token: tokenOf(office.url), ip: '10.1.2.3' })).status, 'done');
  const later = await links.create(admin, cameraLink(acme, { validFrom: inDays(1), validUntil: inDays(2) }));
  assert.equal((await refused(() => links.open({ token: tokenOf(later.url), ip: freshIp() }))).code, 'TOKEN_INVALID');
  assert.equal((await refused(() => links.open({ token: 'A'.repeat(43), ip: freshIp() }))).status, 404);
  assert.equal((await refused(() => links.open({ token: 'short', ip: freshIp() }))).code, 'TOKEN_INVALID');
});

test('opens are limited per address', async () => {
  const ip = '198.51.100.250';
  for (let i = 0; i < 30; i += 1) await refused(() => links.open({ token: 'A'.repeat(43), ip }));
  const err = await refused(() => links.open({ token: 'A'.repeat(43), ip }));
  assert.equal(err.code, 'RATE_LIMITED');
  assert.equal(err.status, 429);
});

test('withdrawing a link ends its guests at once', async () => {
  const admin = await adminOf(acme);
  const made = await links.create(admin, cameraLink(acme));
  const opened = await links.open({ token: tokenOf(made.url), ip: freshIp() });
  assert.ok(await links.guestFor(opened.token));
  await links.revoke(admin, made.id);
  assert.equal(await links.guestFor(opened.token), null);
  const { rows: [s] } = await t.admin.query('select revoked_reason from app.sessions where token_hash = $1', [sha(opened.token)]);
  assert.equal(s.revoked_reason, 'link_revoked');
  assert.equal((await refused(() => links.open({ token: tokenOf(made.url), ip: freshIp() }))).code, 'TOKEN_INVALID');
  assert.equal((await refused(() => links.revoke(admin, made.id))).code, 'NOT_FOUND');
  assert.equal((await links.list(admin)).find((l) => l.id === made.id).active, false);
});

test('a guest session ends after an idle hour', async () => {
  const made = await links.create(await adminOf(acme), cameraLink(acme));
  const opened = await links.open({ token: tokenOf(made.url), ip: freshIp() });
  const start = at;
  try {
    at = start + GUEST_IDLE_MS - 1000;
    assert.ok(await links.guestFor(opened.token));
    at = start + 2 * GUEST_IDLE_MS - 2000; // touched above: an hour from then is still live
    assert.ok(await links.guestFor(opened.token));
    at = start + 4 * GUEST_IDLE_MS;
    assert.equal(await links.guestFor(opened.token), null);
  } finally {
    at = start;
  }
});

test('clip and view links resolve to their cameras (by recorder id and camera number)', async () => {
  const admin = await adminOf(acme);
  const { rows: [rec] } = await t.admin.query('select public_id::text as pid from app.recorders where id = $1', [acme.recorder]);
  await t.admin.query(`insert into app.clips (id, org_id, recorder_id, recorder_public_id, camera_no, kind, state)
    values ('clip-1', $1, $2, $3, 2, 'export', 'done')`, [acme.org, acme.recorder, rec.pid]);
  const clip = await links.create(admin, { resource: { type: 'clip', id: 'clip-1' }, permissions: ['exports.download'], validUntil: inDays(1) });
  const guest = await links.guestFor((await links.open({ token: tokenOf(clip.url), ip: freshIp() })).token);
  assert.equal(guest.principal.shareLink.kind, 'clip');
  assert.deepEqual(guest.principal.shareLink.resources, [{ type: 'camera', orgId: acme.org, recorderId: rec.pid.trim(), cameraNo: 2 }]);
  // The clip link holds its download on that clip alone (policy-link-items.test.js), not on its camera.
  assert.deepEqual(guest.principal.shareLink.item, { type: 'clip', id: 'clip-1' });
  const { snapshot: snap } = await t.db.system('policy-load', (q) => readSnapshot(q, { orgId: acme.org, userId: null, now: at }));
  const onClip = (clipId) => ({ type: 'clip', orgId: acme.org, clipId, recorderId: rec.pid.trim(), cameraNo: 2 });
  const asks = (perm, ref) => can(guest.principal, perm, ref, { now: at, ip: '198.51.100.9' }, snap).allow;
  assert.equal(asks('exports.download', onClip('clip-1')), true);
  assert.equal(asks('exports.download', onClip('clip-2')), false);
  assert.equal(asks('exports.download', { type: 'camera', orgId: acme.org, recorderId: rec.pid.trim(), cameraNo: 2 }), false);
  const { rows: [view] } = await t.admin.query(`insert into app.views (org_id, slug, name, layout, tiles)
    values ($1, 'lobby', 'Lobby', 4, $2) returning id`, [acme.org, JSON.stringify([{ nvrId: rec.pid.trim(), cameraNo: 1 }, null, { nvrId: rec.pid.trim(), cameraNo: 1 }])]);
  const v = await links.create(admin, { resource: { type: 'view', id: view.id }, permissions: ['live.view'], validUntil: inDays(1) });
  const vg = await links.guestFor((await links.open({ token: tokenOf(v.url), ip: freshIp() })).token);
  assert.equal(vg.principal.shareLink.resources.length, 1);
  const { snapshot } = await t.db.system('policy-load', (q) => readSnapshot(q, { orgId: acme.org, userId: null, now: at }));
  assert.equal(can(vg.principal, 'live.view', { type: 'camera', orgId: acme.org, cameraId: acme.cameras[0] }, { now: at, ip: '198.51.100.9' }, snapshot).allow, true);
});

test('list rows name their resource: the camera, view, clip or evidence pack', async () => {
  const admin = await adminOf(acme);
  await t.admin.query("update app.cameras set name = 'Back door' where id = $1", [acme.cameras[1]]);
  const { rows: [rec] } = await t.admin.query('select public_id::text as pid from app.recorders where id = $1', [acme.recorder]);
  await t.admin.query(`insert into app.clips (id, org_id, recorder_id, recorder_public_id, camera_no, kind, state, start_at)
    values ('clip-named', $1, $2, $3, 2, 'export', 'done', '2026-12-20T09:05:00Z')`, [acme.org, acme.recorder, rec.pid]);
  await t.admin.query(`insert into app.evidence_packs (id, org_id, clip_id, recorder_public_id, camera_no, state, watermark, exported_by_name)
    values ('ev_named', $1, 'clip-named', $2, 2, 'done', true, 'Admin')`, [acme.org, rec.pid]);
  const cam = await links.create(admin, { resource: { type: 'camera', id: acme.cameras[1] }, permissions: ['live.view'], validUntil: inDays(1) });
  const clip = await links.create(admin, { resource: { type: 'clip', id: 'clip-named' }, permissions: ['exports.download'], validUntil: inDays(1) });
  const ev = await links.create(admin, { resource: { type: 'evidence', id: 'ev_named' }, permissions: ['evidence.download'], validUntil: inDays(1) });
  const byId = new Map((await links.list(admin)).map((l) => [l.id, l.resource.name]));
  assert.equal(byId.get(cam.id), 'Back door');
  assert.equal(byId.get(clip.id), 'Back door, 2026-12-20 09:05 UTC');
  assert.equal(byId.get(ev.id), 'Evidence: Back door');
  const view = [...byId.entries()].find(([, name]) => name === 'Lobby');
  assert.ok(view, 'the view link from the earlier test is named by the view');
});

test('a view link sent by its slug (as GET /api/views lists views) stores the view\'s id and is named by it', async () => {
  const admin = await adminOf(acme);
  const { rows: [rec] } = await t.admin.query('select public_id::text as pid from app.recorders where id = $1', [acme.recorder]);
  const { rows: [view] } = await t.admin.query(`insert into app.views (org_id, slug, name, layout, tiles)
    values ($1, 'front-desk', 'Front desk', 1, $2) returning id`, [acme.org, JSON.stringify([{ nvrId: rec.pid.trim(), cameraNo: 1 }])]);
  const made = await links.create(admin, { resource: { type: 'view', id: 'front-desk' }, permissions: ['live.view'], validUntil: inDays(1) });
  const { rows: [row] } = await t.admin.query('select view_id from app.share_links where id = $1', [made.id]);
  assert.equal(row.view_id, view.id);
  const listed = (await links.list(admin)).find((l) => l.id === made.id);
  assert.deepEqual(listed.resource, { type: 'view', id: view.id, name: 'Front desk' });
  const guest = await links.guestFor((await links.open({ token: tokenOf(made.url), ip: freshIp() })).token);
  assert.equal(guest.principal.shareLink.resources.length, 1);
  assert.equal((await refused(() => links.create(admin, { resource: { type: 'view', id: 'no-such-view' }, permissions: ['live.view'], validUntil: inDays(1) }))).code, 'VALIDATION');
});

test('describe: what a guest sees of their own link (kind, label, end, the download)', async () => {
  const admin = await adminOf(acme);
  const clip = await links.create(admin, { resource: { type: 'clip', id: 'clip-named' }, permissions: ['exports.download'],
    validUntil: inDays(2), label: 'For the insurer' });
  const guest = await links.guestFor((await links.open({ token: tokenOf(clip.url), ip: freshIp() })).token);
  const seen = await links.describe(guest.principal);
  assert.equal(seen.kind, 'clip');
  assert.equal(seen.label, 'For the insurer');
  assert.equal(seen.expiresAt, new Date(guest.expiresAt).toISOString(), 'the guest session ends before the link (12 hours)');
  assert.deepEqual(seen.clip, { id: 'clip-named', name: 'Back door, 2026-12-20 09:05 UTC', url: 'api/clips/clip-named/file?download=1' });

  const ev = await links.create(admin, { resource: { type: 'evidence', id: 'ev_named' }, permissions: ['evidence.download'], validUntil: inDays(1) });
  const evGuest = await links.guestFor((await links.open({ token: tokenOf(ev.url), ip: freshIp() })).token);
  assert.deepEqual((await links.describe(evGuest.principal)).clip, { id: 'ev_named', name: 'Evidence: Back door', url: 'api/evidence/ev_named/file' });

  const cam = await links.create(admin, cameraLink(acme));
  const camGuest = await links.guestFor((await links.open({ token: tokenOf(cam.url), ip: freshIp() })).token);
  const camSeen = await links.describe(camGuest.principal);
  assert.deepEqual([camSeen.kind, camSeen.label, camSeen.clip], ['camera', null, null]);
  assert.ok(!JSON.stringify(camSeen).includes(acme.org), 'nothing about the org');
  await links.revoke(admin, cam.id);
  assert.equal(await links.describe(camGuest.principal), null, 'a withdrawn link describes nothing');
});
