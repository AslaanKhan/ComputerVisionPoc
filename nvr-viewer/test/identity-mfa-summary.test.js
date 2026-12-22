// The members page's 2FA column: TOTP yes/no and passkey count per member, read through a narrow
// system() reason, refused for anyone who is not a member of the org.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTestDb } from './helpers/test-db.js';
import { seedCatalogue, seedOrg, seedUser, seedMembership, ownerRole } from './helpers/db-seed.js';
import { createMfaSummary, MfaSummaryError, MAX_USERS } from '../src/identity/mfa-summary.js';

let t; let summary; let org; let other; let ann; let bob; let cy; let outsider;

before(async () => {
  t = await openTestDb();
  await seedCatalogue(t.admin);
  org = await seedOrg(t.admin, { slug: 'mfa-org' });
  other = await seedOrg(t.admin, { slug: 'mfa-other' });
  const owner = await ownerRole(t.admin);
  [ann, bob, cy, outsider] = await Promise.all(['ann', 'bob', 'cy', 'out'].map((n) => seedUser(t.admin, `${n}@example.com`)));
  await seedMembership(t.admin, org, ann, owner);
  await seedMembership(t.admin, org, bob, owner);
  await seedMembership(t.admin, org, cy, owner, 'suspended');
  await seedMembership(t.admin, other, outsider, owner);
  await t.admin.query("insert into app.totp_credentials (user_id, secret_ciphertext, confirmed_at) values ($1, '\\x01', now()), ($2, '\\x02', null)", [ann, bob]);
  for (const [user, id] of [[ann, 'cred-a1'], [ann, 'cred-a2'], [outsider, 'cred-o1']]) {
    await t.admin.query("insert into app.webauthn_credentials (user_id, credential_id, public_key, device_type, backed_up) values ($1, $2, '\\x00', 'multiDevice', true)", [user, id]);
  }
  summary = createMfaSummary({ sys: t.systemFor('src/identity/mfa-summary.js') });
});
after(() => t.close());

test('each member gets TOTP (confirmed only) and a passkey count; suspended members too', async () => {
  const out = await summary.mfaSummaryFor(org, [ann, bob, cy]);
  assert.deepEqual({ ...out }, {
    [ann]: { totp: true, passkeys: 2 },
    [bob]: { totp: false, passkeys: 0 },
    [cy]: { totp: false, passkeys: 0 },
  });
  assert.deepEqual({ ...(await summary.mfaSummaryFor(org, [])) }, {});
});

test('a user who is not a member of the org is refused, even mixed in with members', async () => {
  for (const ids of [[outsider], [ann, outsider], ['0190f0c0-0000-7000-8000-000000000999']]) {
    await assert.rejects(summary.mfaSummaryFor(org, ids), (err) => err instanceof MfaSummaryError && err.code === 'NOT_MEMBER');
  }
  assert.deepEqual({ ...(await summary.mfaSummaryFor(other, [outsider])) }, { [outsider]: { totp: false, passkeys: 1 } });
});

test('bad input is refused before any database work', async () => {
  const bad = (err) => err instanceof MfaSummaryError && err.code === 'BAD_INPUT';
  await assert.rejects(summary.mfaSummaryFor('nope', [ann]), bad);
  await assert.rejects(summary.mfaSummaryFor(org, 'not a list'), bad);
  await assert.rejects(summary.mfaSummaryFor(org, ["x' or 1=1"]), bad);
  await assert.rejects(summary.mfaSummaryFor(org, Array(MAX_USERS + 1).fill(ann)), bad);
});

test('this module may use only the auth reason', async () => {
  const sys = t.systemFor('src/identity/mfa-summary.js');
  await assert.rejects(sys.system('crypto', async () => {}), /not allowed/);
});
