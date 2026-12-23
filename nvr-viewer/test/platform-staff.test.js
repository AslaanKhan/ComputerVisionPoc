// T5.1: the staff service on the real schema, with the tenancy world's staff.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTestDb } from './helpers/test-db.js';
import { buildTenancy } from './fixtures/tenancy.js';
import { createStaffService } from '../src/platform/staff.js';

let t;
let world;
let service;
let withPasskeys;
const audit = [];
const NOW = Date.now();

before(async () => {
  t = await openTestDb();
  world = await buildTenancy(t);
  const deps = { sys: t.systemFor('src/platform/staff.js'), audit: { write: (e) => { audit.push(e); } } };
  service = createStaffService(deps);
  withPasskeys = createStaffService({ ...deps, passkeysAvailable: true });
  // Staff must use a second factor: the people these tests make (or change) staff have TOTP on.
  for (const name of ['my-admin', 'my-installer', 'sec-owner', 'support', 'padmin']) {
    await t.admin.query(`insert into app.totp_credentials (user_id, secret_ciphertext, confirmed_at) values ($1, '\\x00', now())`,
      [world.ids.users[name]]);
  }
});
after(async () => { await t?.close(); });

/** Staff changes need a passkey step-up; the tests use the TOTP fallback flag unless told otherwise. */
const actor = async (name, { totp = true } = {}) => ({ principal: await world.principal(name, { at: NOW }),
  ctx: { now: NOW, ip: '203.0.113.7', totpForPasskey: totp } });
const code = async (promise) => promise.then(() => 'OK', (err) => err.code ?? err.message);
const one = async (sql, params) => (await t.admin.query(sql, params)).rows[0];
const user = (name) => world.ids.users[name];
const platformVersion = async () => Number((await one('select version from app.platform_state')).version);
const orgVersion = async (key) => Number((await one('select policy_version from app.orgs where id = $1', [world.ids.orgs[key]])).policy_version);

test('roles and the staff list need platform.staff.manage held (no step-up to read); the Super Admin check', async () => {
  const sup = await actor('super', { totp: false });
  assert.deepEqual(service.roles(sup).map((r) => r.key), ['super_admin', 'platform_admin', 'support', 'billing', 'auditor']);
  assert.throws(() => service.roles({}), /a staff actor is required/);
  assert.equal(await code(service.list(await actor('padmin'))), 'PERMISSION_DENIED');
  const { items, health } = await service.list(sup);
  assert.deepEqual(items.map((s) => s.displayName), ['auditor', 'billing', 'padmin', 'super', 'support']);
  const padmin = items.find((s) => s.displayName === 'padmin');
  assert.deepEqual([padmin.roleKey, padmin.orgScope, padmin.orgs.map((o) => [o.name, o.includeChildren])],
    ['platform_admin', 'list', [['SecureCo', true]]]);
  assert.equal(health.ok, false);
  assert.deepEqual(health.warnings.map((w) => w.code), ['TOO_FEW_SUPER_ADMINS', 'SUPER_ADMIN_WITHOUT_TOTP', 'PASSKEYS_UNAVAILABLE']);
});

test('grant: an active user becomes staff; sessions end; the scope is bumped; refusals', async () => {
  const sup = await actor('super');
  assert.equal(await code(service.grant(await actor('super', { totp: false }), { email: 'my-admin@x.test',
    roleKey: 'super_admin', orgScope: 'all' })), 'STEP_UP_REQUIRED');
  const sv = Number((await one('select security_version from app.users where id = $1', [user('my-admin')])).security_version);
  const p0 = await platformVersion();
  const granted = await service.grant(sup, { email: 'my-admin@x.test', roleKey: 'super_admin', orgScope: 'all' });
  assert.deepEqual([granted.roleKey, granted.orgScope, granted.grantedBy], ['super_admin', 'all', user('super')]);
  const row = await one('select is_platform_staff, security_version from app.users where id = $1', [user('my-admin')]);
  assert.deepEqual([row.is_platform_staff, Number(row.security_version)], [true, sv + 1]);
  assert.ok(await platformVersion() > p0);
  const v0 = await orgVersion('moreyeahs');
  const listed = await service.grant(sup, { email: 'my-installer@x.test', roleKey: 'support', orgScope: 'list',
    orgs: [{ orgId: world.ids.orgs.moreyeahs }] });
  assert.deepEqual(listed.orgs.map((o) => [o.name, o.includeChildren]), [['MoreYeahs', true]]);
  assert.ok(await orgVersion('moreyeahs') > v0);
  assert.ok(audit.some((e) => e.action === 'platform.staff.grant' && e.resourceId === user('my-installer') && e.orgId === null));

  const base = { email: 'acme-owner@x.test', roleKey: 'support', orgScope: 'all' };
  const cases = [
    ['an unknown email', { ...base, email: 'ghost@x.test' }, 'NOT_FOUND'],
    ['already staff', { ...base, email: 'padmin@x.test' }, 'ALREADY_STAFF'],
    ['oneself', { ...base, email: 'super@x.test' }, 'PERMISSION_DENIED'],
    ['a Super Admin on a list', { ...base, roleKey: 'super_admin', orgScope: 'list', orgs: [{ orgId: world.ids.orgs.acme }] }, 'VALIDATION'],
    ['a list without orgs', { ...base, orgScope: 'list' }, 'VALIDATION'],
    ['an unknown org', { ...base, orgScope: 'list', orgs: [{ orgId: '00000000-0000-7000-8000-000000000000' }] }, 'VALIDATION'],
    ['an org role key', { ...base, roleKey: 'owner' }, 'VALIDATION'],
  ];
  for (const [name, input, want] of cases) assert.equal(await code(service.grant(sup, input)), want, name);
  assert.equal(await code(service.grant(await actor('padmin'), base)), 'PERMISSION_DENIED');
});

test('with passkeys available, a Super Admin needs a passkey', async () => {
  const sup = await actor('super');
  const input = { email: 'sec-owner@x.test', roleKey: 'super_admin', orgScope: 'all' };
  assert.equal(await code(withPasskeys.grant(sup, input)), 'PASSKEY_REQUIRED');
  assert.equal(await code(service.grant(sup, { ...input, roleKey: 'billing' })), 'OK', 'other roles do not');
  assert.equal(await code(withPasskeys.update(sup, user('sec-owner'), { roleKey: 'super_admin' })), 'PASSKEY_REQUIRED');
  await t.admin.query(`insert into app.webauthn_credentials (user_id, credential_id, public_key, device_type, backed_up)
    values ($1, 'cred-sec-owner', '\\x00', 'multiDevice', true)`, [user('sec-owner')]);
  assert.equal((await withPasskeys.update(sup, user('sec-owner'), { roleKey: 'super_admin' })).roleKey, 'super_admin');
  const { health } = await withPasskeys.list(sup);
  assert.deepEqual(health.warnings.map((w) => w.code), ['SUPER_ADMIN_WITHOUT_PASSKEY']);
  assert.deepEqual(health.warnings[0].userIds.sort(), [user('my-admin'), user('super')].sort());
});

test('update and revoke: scope changes, the two-Super-Admin floor, ending live support sessions', async () => {
  const sup = await actor('super');
  const p0 = await platformVersion();
  const all = await service.update(sup, user('my-installer'), { orgScope: 'all' });
  assert.deepEqual([all.orgScope, all.orgs], ['all', []]);
  assert.ok(await platformVersion() > p0);
  assert.equal(await code(service.update(sup, user('my-installer'), { orgScope: 'list' })), 'VALIDATION');
  assert.equal(await code(service.update(sup, user('super'), { roleKey: 'support' })), 'PERMISSION_DENIED', 'oneself');
  assert.equal(await code(service.update(sup, user('nobody'), { roleKey: 'support' })), 'NOT_FOUND');

  // Super Admins now: super, my-admin, sec-owner. Two may go down to... two.
  await service.update(sup, user('sec-owner'), { roleKey: 'billing' });
  assert.equal(await code(service.update(sup, user('my-admin'), { roleKey: 'support' })), 'LAST_SUPER_ADMINS');
  assert.equal(await code(service.revoke(sup, user('my-admin'), { reason: 'left the company' })), 'LAST_SUPER_ADMINS');

  const live = `select count(*)::int as n from app.support_sessions where staff_user_id = $1 and ended_at is null`;
  assert.ok((await one(live, [user('support')])).n > 0);
  // Review item 16: the reason is 3–500 characters (spec §12.4), as the staff page asks for.
  assert.equal(await code(service.revoke(sup, user('support'), { reason: 'x'.repeat(501) })), 'VALIDATION');
  await service.revoke(sup, user('support'), { reason: `left the company ${'.'.repeat(400)}` });
  assert.equal((await one(live, [user('support')])).n, 0);
  assert.equal((await one(`select count(*)::int as n from app.support_sessions where staff_user_id = $1
    and ended_reason = 'revoked_by_platform'`, [user('support')])).n > 0, true);
  assert.equal((await world.principal('support', { at: NOW })).staff, undefined);
  assert.equal((await one('select is_platform_staff from app.users where id = $1', [user('support')])).is_platform_staff, false);
  assert.equal(await code(service.revoke(sup, user('support'), { reason: 'again' })), 'NOT_FOUND');
  const back = await service.grant(sup, { email: 'support@x.test', roleKey: 'auditor', orgScope: 'all' });
  assert.equal(back.roleKey, 'auditor', 'a former staff member can be granted again');
  assert.ok(audit.some((e) => e.action === 'platform.staff.revoke' && e.details.reason.startsWith('left the company')));
});

test('one\'s own id in capitals is still oneself', async () => {
  const sup = await actor('super');
  const self = user('super').toUpperCase();
  assert.equal(await code(service.update(sup, self, { note: 'mine' })), 'PERMISSION_DENIED');
  assert.equal(await code(service.revoke(sup, self, { reason: 'leaving' })), 'PERMISSION_DENIED');
});
