// Forgot and reset password, change email, and the admin's hand-over reset link (spec §10.1, §10.2):
// always "sent", single-use hashed tokens, security_version bumped by a reset, notification emails.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openIdentityWorld, tokenIn, PUBLIC_URL } from './helpers/identity-world.js';
import { createRecovery, RecoveryError, RESET_MS } from '../src/identity/recovery.js';
import { verifyPassword } from '../src/identity/passwords.js';

const NEW_PASSWORD = 'violet harbour lantern 42';
let w; let recovery; let audits;

before(async () => {
  w = await openIdentityWorld();
  audits = [];
  recovery = createRecovery({
    sys: w.t.systemFor('src/identity/recovery.js'), outbox: w.outbox, throttle: w.throttle, sessions: w.sessions,
    publicUrl: PUBLIC_URL, now: w.clock.now, audit: { write: (e) => { audits.push(e); } },
  });
});
after(() => w.t.close());

const isCode = (code) => (err) => err instanceof RecoveryError && err.code === code;
const tokens = async (userId) => (await w.t.admin.query('select purpose, token_hash, used_at from app.email_tokens where user_id = $1', [userId])).rows;
const phcOf = async (userId) => (await w.t.admin.query('select phc from app.password_credentials where user_id = $1', [userId])).rows[0]?.phc;
const securityVersion = async (userId) => Number((await w.t.admin.query('select security_version from app.users where id = $1', [userId])).rows[0].security_version);

test('forgot: an account gets a reset link by email; the database keeps only the token\'s hash', async () => {
  await w.clearMail();
  const ann = await w.user('ann@example.com');
  assert.deepEqual(await recovery.forgot({ email: 'ann@example.com', ip: '203.0.113.1' }), { sent: true });
  const [mail, ...rest] = await w.mails();
  assert.equal(rest.length, 0);
  assert.equal(mail.to, 'ann@example.com');
  assert.equal(mail.template, 'reset_password');
  assert.ok(mail.text.includes(`${PUBLIC_URL}/#/reset?token=`));
  const token = tokenIn(mail.text);
  const [row] = await tokens(ann);
  assert.equal(row.purpose, 'reset_password');
  assert.deepEqual(Buffer.from(row.token_hash), createHash('sha256').update(token).digest());
  const dump = JSON.stringify((await w.t.admin.query('select * from app.email_tokens')).rows);
  assert.ok(!dump.includes(token));
});

test('forgot: an unknown address gets the same answer, and nothing is stored or sent', async () => {
  await w.clearMail();
  const before = (await w.t.admin.query('select count(*)::int n from app.email_tokens')).rows[0].n;
  assert.deepEqual(await recovery.forgot({ email: 'nobody@example.com', ip: '203.0.113.2' }), { sent: true });
  assert.equal((await w.mails()).length, 0);
  assert.equal((await w.t.admin.query('select count(*)::int n from app.email_tokens')).rows[0].n, before);
});

test('forgot: 3 an hour per address, then silently nothing', async () => {
  await w.user('bo@example.com');
  await w.clearMail();
  for (let i = 0; i < 5; i += 1) assert.deepEqual(await recovery.forgot({ email: 'bo@example.com', ip: `203.0.113.${10 + i}` }), { sent: true });
  assert.equal((await w.mails()).length, 3);
  w.clock.add(60 * 60_000);
  await recovery.forgot({ email: 'bo@example.com', ip: '203.0.113.20' });
  assert.equal((await w.mails()).length, 4);
});

test('reset: sets the password, ends every session, tells the owner, and the link works once', async () => {
  const cy = await w.user('cy@example.com');
  const { token: cookie } = await w.sessions.create({ userId: cy, amr: ['pwd'] });
  await w.throttle.recordFailure({ userId: cy, ip: '198.51.100.1' });
  const version = await securityVersion(cy);
  await w.clearMail();
  await recovery.forgot({ email: 'cy@example.com', ip: '203.0.113.30' });
  const token = tokenIn((await w.mails())[0].text);

  assert.deepEqual(await recovery.reset({ token, password: NEW_PASSWORD, ip: '203.0.113.30' }), { userId: cy });
  assert.ok(await verifyPassword(await phcOf(cy), NEW_PASSWORD));
  assert.equal(await securityVersion(cy), version + 1);
  assert.equal(await w.sessions.lookup(cookie), null, 'the old session ended');
  assert.deepEqual((await w.mails()).map((m) => m.template), ['reset_password', 'password_changed']);
  assert.equal((await w.throttle.recordFailure({ userId: cy, ip: '198.51.100.1' })).accountFailures, 1, 'the sign-in lock was cleared');
  await assert.rejects(recovery.reset({ token, password: 'another long password 9', ip: '203.0.113.30' }), isCode('TOKEN_INVALID'));
  assert.ok(audits.some((a) => a.action === 'auth.password_reset' && a.targetUserId === cy));
});

test('reset: an expired, unknown or malformed token is TOKEN_INVALID', async () => {
  await w.user('di@example.com');
  await w.clearMail();
  await recovery.forgot({ email: 'di@example.com', ip: '203.0.113.40' });
  const token = tokenIn((await w.mails())[0].text);
  w.clock.add(RESET_MS + 1);
  await assert.rejects(recovery.reset({ token, password: NEW_PASSWORD }), isCode('TOKEN_INVALID'));
  await assert.rejects(recovery.reset({ token: 'A'.repeat(43), password: NEW_PASSWORD }), isCode('TOKEN_INVALID'));
  await assert.rejects(recovery.reset({ token: 'short', password: NEW_PASSWORD }), isCode('TOKEN_INVALID'));
  await assert.rejects(recovery.reset({ token: undefined, password: NEW_PASSWORD }), isCode('TOKEN_INVALID'));
});

test('reset: a weak password is refused and the link still works', async () => {
  const ed = await w.user('eddie@example.com');
  await w.clearMail();
  await recovery.forgot({ email: 'eddie@example.com', ip: '203.0.113.50' });
  const token = tokenIn((await w.mails())[0].text);
  const err = await recovery.reset({ token, password: 'short' }).catch((e) => e);
  assert.ok(isCode('WEAK_PASSWORD')(err));
  assert.deepEqual(err.details, ['too_short']);
  assert.ok(isCode('WEAK_PASSWORD')(await recovery.reset({ token, password: 'eddie-long-password-1' }).catch((e) => e)), 'contains the email');
  await recovery.reset({ token, password: NEW_PASSWORD });
  assert.ok(await verifyPassword(await phcOf(ed), NEW_PASSWORD));
});

test('only the newest reset link works', async () => {
  await w.user('fi@example.com');
  await w.clearMail();
  await recovery.forgot({ email: 'fi@example.com', ip: '203.0.113.60' });
  await recovery.forgot({ email: 'fi@example.com', ip: '203.0.113.60' });
  const [first, second] = (await w.mails()).map((m) => tokenIn(m.text));
  await assert.rejects(recovery.reset({ token: first, password: NEW_PASSWORD }), isCode('TOKEN_INVALID'));
  await recovery.reset({ token: second, password: NEW_PASSWORD });
});

test('two resets racing with one link: exactly one wins', async () => {
  await w.user('gil@example.com');
  await w.clearMail();
  await recovery.forgot({ email: 'gil@example.com', ip: '203.0.113.70' });
  const token = tokenIn((await w.mails())[0].text);
  const results = await Promise.allSettled([
    recovery.reset({ token, password: NEW_PASSWORD }), recovery.reset({ token, password: 'second racing password 7' }),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.ok(isCode('TOKEN_INVALID')(results.find((r) => r.status === 'rejected').reason));
});

test('change email: the link goes to the new address; the account moves only when it is opened', async () => {
  const hal = await w.user('hal@example.com');
  await w.clearMail();
  assert.deepEqual(await recovery.requestEmailChange({ userId: hal, newEmail: 'hal.new@example.com', ip: '203.0.113.80' }), { sent: true });
  const [mail] = await w.mails();
  assert.equal(mail.to, 'hal.new@example.com');
  assert.equal(mail.template, 'verify_email');
  assert.ok(mail.text.includes(`${PUBLIC_URL}/#/verify-email?token=`));
  const emailOf = async () => (await w.t.admin.query('select email::text e from app.users where id = $1', [hal])).rows[0].e;
  assert.equal(await emailOf(), 'hal@example.com', 'the old address stays until the link is opened');

  const token = tokenIn(mail.text);
  assert.deepEqual(await recovery.verifyEmail({ token }), { verified: true });
  assert.equal(await emailOf(), 'hal.new@example.com');
  const notice = (await w.mails()).find((m) => m.template === 'email_changed');
  assert.equal(notice.to, 'hal@example.com', 'the old address is told');
  assert.ok(notice.text.includes('hal.new@example.com'));
  await assert.rejects(recovery.verifyEmail({ token }), isCode('TOKEN_INVALID'));
});

test('change email to a taken address: the same answer, and nothing is sent', async () => {
  const ivy = await w.user('ivy@example.com');
  await w.user('taken@example.com');
  await w.clearMail();
  assert.deepEqual(await recovery.requestEmailChange({ userId: ivy, newEmail: 'TAKEN@example.com', ip: '203.0.113.90' }), { sent: true });
  assert.deepEqual(await recovery.requestEmailChange({ userId: ivy, newEmail: 'ivy@example.com', ip: '203.0.113.90' }), { sent: true });
  assert.equal((await w.mails()).length, 0);
});

test('change email: an address taken after the link was sent makes the link invalid', async () => {
  const jo = await w.user('jo@example.com');
  await w.clearMail();
  await recovery.requestEmailChange({ userId: jo, newEmail: 'jo.new@example.com', ip: '203.0.113.91' });
  const token = tokenIn((await w.mails())[0].text);
  await w.user('jo.new@example.com');
  await assert.rejects(recovery.verifyEmail({ token }), isCode('TOKEN_INVALID'));
});

test('a reset token does not verify an email, and a verify token does not reset a password', async () => {
  const kim = await w.user('kim@example.com');
  await w.clearMail();
  await recovery.forgot({ email: 'kim@example.com', ip: '203.0.113.92' });
  await recovery.requestEmailChange({ userId: kim, newEmail: 'kim.new@example.com', ip: '203.0.113.92' });
  const all = await w.mails();
  const reset = tokenIn(all.find((m) => m.template === 'reset_password').text);
  const change = tokenIn(all.find((m) => m.template === 'verify_email').text);
  await assert.rejects(recovery.verifyEmail({ token: reset }), isCode('TOKEN_INVALID'));
  await assert.rejects(recovery.reset({ token: change, password: NEW_PASSWORD }), isCode('TOKEN_INVALID'));
});

test('an admin gets a reset link to hand over; it is audited without the link, and replaces older links', async () => {
  const lu = await w.user('lu@example.com');
  const admin = await w.user('admin@example.com');
  await w.clearMail();
  await recovery.forgot({ email: 'lu@example.com', ip: '203.0.113.93' });
  const emailed = tokenIn((await w.mails())[0].text);
  audits.length = 0;
  const { link, expiresAt } = await recovery.issueResetLink({ actorUserId: admin, userId: lu, ip: '203.0.113.94' });
  assert.ok(link.startsWith(`${PUBLIC_URL}/#/reset?token=`));
  assert.equal(expiresAt, w.clock.now() + 24 * 3600e3);
  assert.deepEqual(audits, [{ action: 'auth.reset_link_issued', actorUserId: admin, targetUserId: lu, ip: '203.0.113.94' }]);
  await assert.rejects(recovery.reset({ token: emailed, password: NEW_PASSWORD }), isCode('TOKEN_INVALID'));
  w.clock.add(2 * 3600e3);
  await recovery.reset({ token: tokenIn(link), password: NEW_PASSWORD });
  assert.ok(await verifyPassword(await phcOf(lu), NEW_PASSWORD));
  await assert.rejects(recovery.issueResetLink({ actorUserId: admin, userId: '0190f0c0-0000-7000-8000-000000000999' }), isCode('NOT_FOUND'));
  await assert.rejects(recovery.issueResetLink({ actorUserId: admin, userId: 'nope' }), isCode('NOT_FOUND'));
});

test('a disabled account gets no reset link, and its old link stops working', async () => {
  const mo = await w.user('mo@example.com');
  await w.clearMail();
  await recovery.forgot({ email: 'mo@example.com', ip: '203.0.113.95' });
  const token = tokenIn((await w.mails())[0].text);
  await w.t.admin.query("update app.users set status = 'disabled' where id = $1", [mo]);
  await recovery.forgot({ email: 'mo@example.com', ip: '203.0.113.96' });
  assert.equal((await w.mails()).length, 1);
  await assert.rejects(recovery.reset({ token, password: NEW_PASSWORD }), isCode('TOKEN_INVALID'));
});
