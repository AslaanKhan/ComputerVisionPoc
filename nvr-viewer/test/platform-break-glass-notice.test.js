// Break-glass on the capability document (spec §11.6, §12.9 "Needs server" item 9): after an emergency entry
// the org's own people get `breakGlass: {at, staffName, endedAt}` for 30 days; other orgs get nothing; the
// staff member's email never reaches the org. (The staff member's red banner, support.breakGlass, is tested in
// policy-capabilities.test.js.)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openLeakApp } from './helpers/leak-app.js';
import { readBreakGlassNotice, NOTICE_DAYS } from '../src/platform/break-glass-notice.js';

const LIMIT = { timeout: 60_000 };
let app;
let ids;

/** A break-glass session by the super admin in `orgKey`, started `ago` ms before now, lasting 30 minutes. */
async function breakGlass(orgKey, ago, { ended = true } = {}) {
  const { rows: [auth] } = await app.t.admin.query(`insert into app.sessions (token_hash, kind, user_id, auth_at, security_version,
      idle_expires_at, absolute_expires_at) values (convert_to($1, 'utf8'), 'user', $2, now(), 1, now() + interval '1 day',
      now() + interval '1 day') returning id`, [`bg-${orgKey}-${ago}`, ids.users.super]);
  await app.t.admin.query(`insert into app.support_sessions (staff_user_id, org_id, mode, reason, break_glass, auth_session_id,
      started_at, expires_at, ended_at, ended_reason)
    values ($1, $2, 'enter', 'emergency: the recorder is down at night', true, $3, now() - make_interval(secs => $4::float8 / 1000),
      now() - make_interval(secs => $4::float8 / 1000) + interval '30 minutes',
      case when $5 then now() - make_interval(secs => $4::float8 / 1000) + interval '20 minutes' end, case when $5 then 'ended' end)`,
  [ids.users.super, ids.orgs[orgKey], auth.id, ago, ended]);
}

before(async () => {
  app = await openLeakApp();
  ids = app.world.ids;
});
after(async () => { await app?.close(); });

test('the org\'s own people see the latest break-glass entry; other orgs see nothing', LIMIT, async () => {
  await breakGlass('acme', 40 * 86400e3);
  const owner = await app.signIn('acme-owner');
  const before = await owner('GET', '/api/me/capabilities');
  assert.equal(before.status, 200, before.text);
  assert.equal(Object.hasOwn(before.body.data, 'breakGlass'), false, 'older than 30 days: no notice');

  await breakGlass('acme', 2 * 3600e3);
  const doc = (await owner('GET', '/api/me/capabilities')).body.data;
  assert.equal(typeof doc.breakGlass.at, 'string');
  assert.equal(typeof doc.breakGlass.endedAt, 'string');
  assert.ok(Date.parse(doc.breakGlass.endedAt) > Date.parse(doc.breakGlass.at));
  const { rows: [staff] } = await app.t.admin.query('select display_name, email::text as email from app.users where id = $1', [ids.users.super]);
  assert.equal(doc.breakGlass.staffName, staff.display_name || 'Platform staff');
  const text = JSON.stringify(doc);
  assert.ok(!text.includes(staff.email), 'never the staff member\'s email');

  const viewer = await app.signIn('acme-viewer');
  assert.ok((await viewer('GET', '/api/me/capabilities')).body.data.breakGlass, 'every member of the org');
  const beta = await app.signIn('beta-owner');
  assert.equal(Object.hasOwn((await beta('GET', '/api/me/capabilities')).body.data, 'breakGlass'), false);
});

test('people an org shares with are not its own people: no break-glass notice for them (review fix)', LIMIT, async () => {
  await breakGlass('beta', 3600e3);
  // acme-viewer holds a grant on Beta's B1 camera 1 (the fixture's): live for this test.
  await app.t.admin.query(`update app.grants set valid_until = now() + interval '1 hour', revoked_at = null
    where org_id = $1 and subject_user_id = $2`, [ids.orgs.beta, ids.users['acme-viewer']]);
  const viewer = await app.signIn('acme-viewer');
  const shared = await viewer('GET', `/api/me/capabilities?org=${ids.orgs.beta}`);
  assert.equal(shared.status, 200, shared.text);
  assert.equal(Object.hasOwn(shared.body.data, 'breakGlass'), false, 'not a member of Beta');
  const betaOwner = await app.signIn('beta-owner');
  assert.ok((await betaOwner('GET', '/api/me/capabilities')).body.data.breakGlass, 'Beta\'s own people are told');
});

test('a running break-glass session has no end yet; NOTICE_DAYS bounds the notice', LIMIT, async () => {
  await breakGlass('beta', 60e3, { ended: false });
  const notice = await app.t.db.system('bootstrap', (q) => readBreakGlassNotice(q, ids.orgs.beta, Date.now()));
  assert.equal(notice.endedAt, null);
  assert.equal(NOTICE_DAYS, 30);
  assert.equal(await app.t.db.system('bootstrap', (q) => readBreakGlassNotice(q, ids.orgs.solo, Date.now())), null);
});
