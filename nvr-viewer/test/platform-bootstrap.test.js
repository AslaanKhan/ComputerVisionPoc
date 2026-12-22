// T2.10: first run, on the real schema: the one-time setup link, then the first Super Admin with TOTP forced.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTestDb } from './helpers/test-db.js';
import { syncCatalogue } from '../src/policy/sync.js';
import { randomBytes, createSecretKey } from 'node:crypto';
import { createBootstrap, SETUP_MS } from '../src/platform/bootstrap.js';
import { createOrgKeys } from '../src/crypto/org-keys.js';
import { secondFactors } from '../src/identity/sign-in.js';
import { runBootstrapCli } from '../scripts/bootstrap.js';
import { ensureTargetOrg } from '../src/migrate-json/org.js';

const PUBLIC_URL = 'https://nvr.example.test/app/';
let t;
let clock = Date.UTC(2026, 11, 22, 9, 0);
let bootstrap;
let orgKeys;
const audit = [];
const created = [];

before(async () => {
  t = await openTestDb();
  await t.systemFor('src/server.js').system('policy-load', (q) => syncCatalogue(q));
  orgKeys = createOrgKeys({ db: t.systemFor('src/crypto/org-keys.js'),
    masterKey: { kekId: 'file:v1', version: 1, key: createSecretKey(randomBytes(32)) } });
  bootstrap = createBootstrap({ sys: t.systemFor('src/platform/bootstrap.js'), publicUrl: PUBLIC_URL, orgKeys,
    hasher: { hash: async () => '$argon2id$v=19$m=19456,t=2,p=1$test$test' }, now: () => clock,
    audit: { write: (e) => { audit.push(e); } },
    sessions: { create: async (input) => { created.push(input); return { token: 'setup-cookie' }; } } });
});
after(async () => { await t?.close(); });

const one = async (sql, params) => (await t.admin.query(sql, params)).rows[0];
const code = async (promise) => promise.then(() => 'OK', (err) => err.code ?? err.message);
const tokenOf = (link) => link.match(/^https:\/\/nvr\.example\.test\/app\/#\/setup\?token=([\w-]{43})$/)?.[1];
const PASSWORD = 'correct horse battery staple 42';
/** The user's role key in the org with this slug, or null. */
const ownerKeyIn = async (slug, userId) => (await one(`select r.key from app.memberships m join app.roles r on r.id = m.role_id
  join app.orgs o on o.id = m.org_id where o.slug = $1 and m.user_id = $2 and m.status = 'active'`, [slug, userId]))?.key ?? null;

test('prepare: the platform org requiring 2FA, a pending user and a 30-minute setup link; a rerun replaces it', async () => {
  await t.admin.query(`insert into app.users (email, display_name) values ('taken@x.test', 'Taken')`);
  assert.equal(await code(bootstrap.prepare({ email: 'taken@x.test', name: 'Taken' })), 'EMAIL_TAKEN');
  assert.equal(await code(bootstrap.prepare({ email: 'not an email', name: 'X' })), 'VALIDATION');

  assert.equal(await code(bootstrap.prepare({ email: 'founder@x.test', name: 'N'.repeat(101) })), 'VALIDATION');
  const first = await bootstrap.prepare({ email: 'founder@x.test', name: 'N'.repeat(100) });
  assert.ok(tokenOf(first.link), first.link);
  assert.equal(Date.parse(first.expiresAt), clock + SETUP_MS);
  const org = await one(`select slug, plan_key, security from app.orgs where kind = 'platform'`);
  assert.deepEqual([org.slug, org.plan_key, org.security.require2fa], ['platform', 'internal', true]);
  assert.equal((await one('select status from app.users where id = $1', [first.userId])).status, 'pending');
  const platformKeys = async () => (await one(`select count(*)::int as n from app.org_keys k join app.orgs o on o.id = k.org_id
    where o.kind = 'platform'`)).n;
  assert.equal(await platformKeys(), 1, 'the platform org has its data key');

  const second = await bootstrap.prepare({ email: 'founder@x.test', name: 'The Founder' });
  assert.equal(await platformKeys(), 1, 'a rerun keeps the one key');
  assert.equal(second.userId, first.userId);
  assert.equal(await bootstrap.peek(tokenOf(first.link)), null, 'the older link stops working');
  assert.deepEqual(await bootstrap.peek(tokenOf(second.link)), { email: 'founder@x.test', name: 'The Founder' });
  assert.equal(await bootstrap.peek('short'), null);
  assert.equal(await code(bootstrap.complete({ token: tokenOf(first.link), password: PASSWORD })), 'TOKEN_INVALID');
  clock += SETUP_MS + 1;
  assert.equal(await code(bootstrap.complete({ token: tokenOf(second.link), password: PASSWORD })), 'TOKEN_INVALID', 'expired');
});

test('an expired link: a rerun issues a fresh one and replaces every live setup token, whoever it was for', async () => {
  const late = await bootstrap.prepare({ email: 'founder@x.test', name: 'Founder' });
  assert.ok(await bootstrap.peek(tokenOf(late.link)), 'a fresh link after the old one expired');
  const other = await bootstrap.prepare({ email: 'other@x.test', name: 'Other' });
  assert.notEqual(other.userId, late.userId);
  assert.equal(await bootstrap.peek(tokenOf(late.link)), null, 'the link for another email stops working too');
  assert.equal(await code(bootstrap.complete({ token: tokenOf(late.link), password: PASSWORD })), 'TOKEN_INVALID');
  const live = await one(`select count(*)::int as n from app.email_tokens where purpose = 'setup' and used_at is null
    and expires_at > $1::timestamptz`, [new Date(clock).toISOString()]);
  assert.equal(live.n, 1, 'one live setup link at a time');
});

test('complete: password, active, Owner of the platform org, Super Admin; a setup session that may only enrol TOTP', async () => {
  // migrate:json (rollout stage S2) ran before bootstrap (S3): MoreYeahs exists with no Owner.
  await t.admin.query(`insert into app.orgs (slug, name, kind, plan_key) values ('moreyeahs', 'MoreYeahs', 'business', 'enterprise')`);
  const { link, userId } = await bootstrap.prepare({ email: 'founder@x.test', name: 'Founder' });
  const token = tokenOf(link);
  const weak = await bootstrap.complete({ token, password: 'short' }).catch((err) => err);
  assert.deepEqual([weak.code, weak.details?.issues?.[0]?.path], ['VALIDATION', 'password']);
  assert.equal(await code(bootstrap.complete({ token, password: PASSWORD, displayName: '   ' })), 'VALIDATION', 'a blank name');
  const done = await bootstrap.complete({ token, password: PASSWORD, ip: '203.0.113.7' });
  assert.deepEqual([done.userId, done.next, done.token], [userId, 'mfa_setup', 'setup-cookie']);
  assert.deepEqual([created[0].kind, created[0].amr, created[0].activeOrgId], ['setup', ['pwd'], done.orgId]);
  const u = await one('select status, is_platform_staff, email_verified_at from app.users where id = $1', [userId]);
  assert.deepEqual([u.status, u.is_platform_staff, u.email_verified_at !== null], ['active', true, true]);
  const owner = await one(`select r.key from app.memberships m join app.roles r on r.id = m.role_id
    where m.user_id = $1 and m.org_id = $2`, [userId, done.orgId]);
  assert.equal(owner.key, 'owner');
  assert.equal(await ownerKeyIn('moreyeahs', userId), 'owner', 'and Owner of MoreYeahs, which had none');
  const staff = await one(`select r.key, ps.org_scope from app.platform_staff ps join app.roles r on r.id = ps.platform_role_id
    where ps.user_id = $1`, [userId]);
  assert.deepEqual([staff.key, staff.org_scope], ['super_admin', 'all']);
  assert.ok((await one('select phc from app.password_credentials where user_id = $1', [userId])).phc.startsWith('$argon2id$'));
  assert.equal((await secondFactors(t.admin, userId)).required, true, 'TOTP is forced: the platform org requires 2FA');
  assert.ok(audit.some((e) => e.action === 'platform.bootstrap' && e.actorUserId === userId));

  assert.equal(await code(bootstrap.complete({ token, password: PASSWORD })), 'TOKEN_INVALID', 'spent');
  assert.equal(await code(bootstrap.prepare({ email: 'second@x.test', name: 'Second' })), 'ALREADY_BOOTSTRAPPED', 'one-time');
});

test('the script prints the link to its own output only, and explains bad usage', async () => {
  const out = [];
  const err = [];
  const io = { stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => err.push(s) } };
  const fake = { prepare: async ({ email }) => {
    if (email === 'x@x.test') throw Object.assign(new Error('The platform already has its first Super Admin.'), { code: 'ALREADY_BOOTSTRAPPED' });
    return { link: 'https://nvr.example.test/#/setup?token=abc', expiresAt: '2026-12-22T09:30:00.000Z' };
  } };
  assert.equal(await runBootstrapCli({ argv: ['--email', 'a@x.test'], bootstrap: fake, ...io }), 2);
  assert.equal(await runBootstrapCli({ argv: ['--bogus'], bootstrap: fake, ...io }), 2);
  assert.equal(out.length, 0);
  assert.equal(await runBootstrapCli({ argv: ['--email', 'a@x.test', '--name', 'A'], bootstrap: fake, ...io }), 0);
  assert.match(out.join(''), /https:\/\/nvr\.example\.test\/#\/setup\?token=abc/);
  assert.ok(!err.join('').includes('token='), 'the link never goes to stderr');
  assert.equal(await runBootstrapCli({ argv: ['--email', 'x@x.test', '--name', 'X'], bootstrap: fake, ...io }), 1);
  assert.match(err.at(-1), /^ALREADY_BOOTSTRAPPED/);
});

test('the migration\'s MoreYeahs setup leaves an org that already has an active Owner as it is, and reruns change nothing', async () => {
  // (MoreYeahs with no Owner gets the Super Admin: the complete test above, and migrate-json.test.js. The DB
  // keeps every org with at least one active Owner once it has one, so that state is not made again here.)
  const sa = (await one(`select ps.user_id from app.platform_staff ps where ps.note = 'bootstrap'`)).user_id;
  const my = (await one(`select id from app.orgs where slug = 'moreyeahs'`)).id;
  const keys = { createForOrg: async () => { throw new Error('MoreYeahs exists: no new key'); } };
  const ownerRole = (await one(`select id from app.roles where org_id is null and key = 'owner'`)).id;
  const someone = (await one(`insert into app.users (email, display_name, status) values ('my-owner@x.test', 'MY Owner', 'active')
    returning id`)).id;
  await t.admin.query('insert into app.memberships (org_id, user_id, role_id) values ($1, $2, $3)', [my, someone, ownerRole]);
  await t.admin.query('delete from app.memberships where org_id = $1 and user_id = $2', [my, sa]);
  const members = async () => (await one('select count(*)::int as n from app.memberships where org_id = $1', [my])).n;
  const out = await ensureTargetOrg(t.admin, keys);
  assert.equal(out.ownerUserId, sa, 'the first Super Admin is found');
  assert.equal(await ownerKeyIn('moreyeahs', sa), null, 'MoreYeahs has an Owner: the Super Admin is not added');
  assert.equal(await members(), 1);
  await ensureTargetOrg(t.admin, keys);
  assert.equal(await members(), 1, 'a rerun changes nothing');
});
