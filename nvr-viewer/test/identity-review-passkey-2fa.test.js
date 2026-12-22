// Review fix (2026-12-22): removing a passkey honours "require two-step sign-in", as removing TOTP does
// (mfa.js removeTotp). The last second factor of someone an org (or a staff role) requires it of stays.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openIdentityWorld } from './helpers/identity-world.js';
import { createVirtualAuthenticator } from './helpers/virtual-authenticator.js';
import { createPasskeys, PasskeyError } from '../src/identity/webauthn.js';

const RP = 'nvr.example.com';
const ORIGIN = 'https://nvr.example.com';
let w; let passkeys;

before(async () => {
  w = await openIdentityWorld();
  passkeys = createPasskeys({ sys: w.t.systemFor('src/identity/webauthn.js'), config: { available: true, rpID: RP, origin: ORIGIN },
    sessions: w.sessions, now: w.clock.now });
});
after(() => w.t.close());

/** A passkey for the user; returns its id. */
async function addPasskey(userId) {
  const device = createVirtualAuthenticator({ rpId: RP, origin: ORIGIN });
  const item = await passkeys.register({ userId, response: device.create(await passkeys.registrationOptions({ userId })) });
  return item.id;
}
const count = async (userId) => (await w.t.admin.query('select count(*)::int as n from app.webauthn_credentials where user_id = $1',
  [userId])).rows[0].n;
const requireOf = (userId) => w.t.admin.query('update app.users set is_platform_staff = true where id = $1', [userId]);
const withTotp = (userId) => w.t.admin.query(`insert into app.totp_credentials (user_id, secret_ciphertext, confirmed_at)
  values ($1, '\\x00'::bytea, now())`, [userId]);

async function refusal(fn) {
  try { await fn(); } catch (err) { return err; }
  assert.fail('expected a refusal');
}

test('the last passkey of someone who must use two-step sign-in, with no TOTP, cannot be removed', async () => {
  const ann = await w.user('ann-2fa@example.com');
  await requireOf(ann);
  const only = await addPasskey(ann);
  const err = await refusal(() => passkeys.remove({ userId: ann, id: only }));
  assert.ok(err instanceof PasskeyError);
  assert.equal(err.code, 'MFA_REQUIRED');
  assert.equal(await count(ann), 1, 'nothing was removed');

  const second = await addPasskey(ann);
  assert.equal(await passkeys.remove({ userId: ann, id: only }), true, 'one of two may go');
  assert.equal((await refusal(() => passkeys.remove({ userId: ann, id: second }))).code, 'MFA_REQUIRED');
});

test('a passkey may go when TOTP stays, or when two-step sign-in is not required', async () => {
  const bo = await w.user('bo-2fa@example.com');
  await addPasskey(bo);
  const [{ id }] = await passkeys.list(bo);
  assert.equal(await passkeys.remove({ userId: bo, id }), true, 'not required: the last passkey may go');

  const cy = await w.user('cy-2fa@example.com');
  await requireOf(cy);
  const key = await addPasskey(cy);
  await withTotp(cy);
  assert.equal(await passkeys.remove({ userId: cy, id: key }), true, 'TOTP stays on, so the passkey may go');
});

test('another user\'s passkey id is still just not found', async () => {
  const di = await w.user('di-2fa@example.com');
  const ed = await w.user('ed-2fa@example.com');
  await requireOf(di);
  const key = await addPasskey(di);
  assert.equal(await passkeys.remove({ userId: ed, id: key }), false);
  assert.equal(await count(di), 1);
});
