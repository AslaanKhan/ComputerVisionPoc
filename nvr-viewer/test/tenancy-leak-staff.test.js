// T3.19 / T5.9, spec §14.4 points 5-6 over HTTP: platform staff in the real Postgres-mode app (helpers/leak-app.js),
// signed in with password + TOTP as the platform org requires. Staff out of scope get 404; an enter session
// is read-only until elevated, and elevation needs a fresh step-up; viewing as a user never writes nor reaches
// the user's own account pages; billing and the auditor can never write; the console refuses non-staff.
// Fixture scopes: support = [acme] without children, padmin = [secureco] with its children (acme, beta).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openLeakApp, PASSWORD } from './helpers/leak-app.js';

let L; let ids;
const staff = {};
const SESSIONS = '/api/platform/support-sessions';
/** A write an Operator holds (bookmarks.write), with no device behind it: Support acts as Operator once elevated. */
const RENAME = { method: 'POST', url: '/api/bookmarks', body: { nvrId: 'a1000001', cameraNo: 1, start: '2026-12-22T05:00:00', note: 'leak suite' } };

before(async () => {
  L = await openLeakApp();
  ids = L.world.ids;
  for (const user of ['support', 'padmin', 'auditor', 'billing']) staff[user] = await L.staffSignIn(user);
});
after(async () => { await L?.close(); });

const verdict = (res) => `${res.status} ${res.body?.code ?? ''}`.trim();
/** Starts a support session; returns the answer (201 with the session, or a refusal). */
const start = (who, orgKey, extra = {}) => staff[who].call('POST', SESSIONS,
  { orgId: ids.orgs[orgKey], mode: 'enter', reason: 'leak suite: checking a ticket', ...extra });
const end = (who, id) => staff[who].call('POST', `${SESSIONS}/${id}/end`, {});
/** As a step-up just now does (it sets the session's auth_at): for the checks where the step-up itself is not the point. */
const freshAuth = (who) => L.t.admin.query('update app.sessions set auth_at = now() where user_id = $1', [ids.users[who]]);
const stepUp = async (who) => staff[who].call('POST', '/api/auth/step-up', { password: PASSWORD, code: await staff[who].code() });

test('the platform console refuses people who are not staff', async () => {
  const owner = await L.signIn('acme-owner');
  for (const url of ['/api/platform/orgs', SESSIONS, '/api/platform/staff', '/api/platform/audit']) {
    const res = await owner('GET', url);
    assert.ok(res.status === 403 || res.status === 404, `${url}: ${verdict(res)}`);
  }
  const res = await owner('POST', SESSIONS, { orgId: ids.orgs.acme, mode: 'enter', reason: 'not staff at all' });
  assert.ok(res.status === 403 || res.status === 404, verdict(res));
});

test('staff out of scope: the org is not found, and its rows are not listed', async () => {
  for (const [who, orgKey] of [['support', 'beta'], ['support', 'solo'], ['padmin', 'solo'], ['padmin', 'moreyeahs']]) {
    const res = await start(who, orgKey);
    assert.equal(res.status, 404, `${who} entering ${orgKey}: ${verdict(res)}`);
  }
  const listed = await staff.support.call('GET', '/api/platform/orgs');
  assert.equal(listed.status, 200, listed.text);
  // An org in scope names its integrator (parentOrgId, parentName); no other org is a row, nor named.
  assert.deepEqual(listed.body.data.items.map((o) => o.id), [ids.orgs.acme]);
  for (const orgKey of ['beta', 'solo']) assert.ok(!listed.text.includes(ids.orgs[orgKey]), `support lists ${orgKey}`);
  const asked = await staff.support.call('GET', `/api/platform/orgs/${ids.orgs.beta}`);
  assert.equal(asked.status, 404, verdict(asked));
});

test('an enter session is read-only; elevation needs a fresh step-up; then a write passes the access check', async () => {
  const opened = await start('support', 'acme');
  assert.equal(opened.status, 201, opened.text);
  const id = opened.body.data.session?.id ?? opened.body.data.id;
  try {
    const read = await staff.support.call('GET', '/api/nvrs');
    assert.equal(read.status, 200, read.text);
    assert.ok(read.text.includes('a1000001'));
    assert.ok(!read.text.includes('b1000001'), 'only the entered org');
    const out = await staff.support.call('GET', '/api/nvrs', undefined, { 'X-Nvr-Org': ids.orgs.beta });
    assert.equal(out.status, 404, `another org from inside a session: ${verdict(out)}`);
    const write = await staff.support.call(RENAME.method, RENAME.url, RENAME.body);
    assert.equal(verdict(write), '403 SUPPORT_READ_ONLY', write.text);
    // The sign-in a moment ago counts as a fresh step-up: make it an hour old.
    await L.t.admin.query("update app.sessions set auth_at = now() - interval '1 hour' where user_id = $1", [ids.users.support]);
    const noStepUp = await staff.support.call('POST', `${SESSIONS}/${id}/elevate`, { reason: 'customer asked for the rename' });
    assert.ok(noStepUp.status === 401 || noStepUp.status === 403, `elevate without step-up: ${verdict(noStepUp)}`);
    assert.equal((await stepUp('support')).status, 200);
    const elevated = await staff.support.call('POST', `${SESSIONS}/${id}/elevate`, { reason: 'customer asked for the rename' });
    assert.equal(elevated.status, 200, elevated.text);
    const now = await staff.support.call(RENAME.method, RENAME.url, RENAME.body);
    assert.equal(now.status, 201, `elevated write: ${now.text}`);
  } finally {
    await end('support', id);
  }
});

test('viewing as a user never writes and never reaches that user\'s own account pages', async () => {
  const opened = await start('support', 'acme', { mode: 'impersonate', targetUserId: ids.users['acme-admin'] });
  assert.equal(opened.status, 201, opened.text);
  const id = opened.body.data.session?.id ?? opened.body.data.id;
  try {
    assert.equal((await staff.support.call('GET', '/api/nvrs')).status, 200);
    const write = await staff.support.call(RENAME.method, RENAME.url, RENAME.body);
    assert.equal(write.status, 403, verdict(write));
    for (const [method, url, body] of [['POST', '/api/me/password', { current: PASSWORD, next: 'another long password 99' }],
      ['POST', '/api/me/sessions/revoke-all', {}], ['POST', '/api/me/mfa/totp', {}], ['POST', '/api/me/recovery-codes', {}]]) {
      const res = await staff.support.call(method, url, body);
      assert.ok(res.status === 403 || res.status === 401, `${method} ${url} while viewing as: ${verdict(res)}`);
    }
    // PATCH /api/me is SIGNED_IN, not SIGNED_IN_SELF: while viewing as, it renames the staff member themselves
    // (principal.userId), never the person viewed. Reported (LOW); here only the second half is held.
    await staff.support.call('PATCH', '/api/me', { displayName: 'Hijacked' });
    const name = await L.t.admin.query('select display_name from app.users where id = $1', [ids.users['acme-admin']]);
    assert.equal(name.rows[0].display_name, 'acme-admin', 'the person viewed is never changed');
    await freshAuth('support');
    const elevate = await staff.support.call('POST', `${SESSIONS}/${id}/elevate`, { reason: 'trying to write as the user' });
    assert.ok(elevate.status >= 400, `a view-as session is never elevated: ${verdict(elevate)}`);
  } finally {
    await end('support', id);
  }
});

test('billing and the auditor enter read-only and can never elevate, even after a step-up', async () => {
  for (const who of ['billing', 'auditor']) {
    const opened = await start(who, 'acme');
    if (opened.status !== 201) {
      assert.ok(opened.status === 403 || opened.status === 404, `${who} enter: ${verdict(opened)}`);
      continue;
    }
    const id = opened.body.data.session?.id ?? opened.body.data.id;
    try {
      const write = await staff[who].call(RENAME.method, RENAME.url, RENAME.body);
      assert.equal(write.status, 403, `${who} write: ${verdict(write)}`);
      assert.equal((await stepUp(who)).status, 200, 'a real step-up over HTTP');
      const elevate = await staff[who].call('POST', `${SESSIONS}/${id}/elevate`, { reason: 'should never be allowed' });
      assert.ok(elevate.status === 403 || elevate.status === 404, `${who} elevate: ${verdict(elevate)}`);
      const still = await staff[who].call(RENAME.method, RENAME.url, RENAME.body);
      assert.equal(still.status, 403, `${who} write after trying: ${verdict(still)}`);
    } finally {
      await end(who, id);
    }
  }
});

test('padmin\'s scope reaches secureco\'s children (acme, beta) and nothing else', async () => {
  for (const orgKey of ['acme', 'beta']) {
    const opened = await start('padmin', orgKey);
    assert.equal(opened.status, 201, `${orgKey}: ${opened.text}`);
    const id = opened.body.data.session?.id ?? opened.body.data.id;
    const other = orgKey === 'acme' ? 'b1000001' : 'a1000001';
    const res = await staff.padmin.call('GET', '/api/nvrs');
    assert.ok(!res.text.includes(other), `inside ${orgKey}, the other customer stays out`);
    await end('padmin', id);
  }
});
