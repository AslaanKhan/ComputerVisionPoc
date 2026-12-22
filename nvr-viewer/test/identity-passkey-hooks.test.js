// The passkey hooks identity lane A's routes call (auth-mfa-routes.js passkeyMfa, step-up-routes.js
// passkeyStepUp): a passkey as the second step of a password sign-in, and as a step-up.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { openIdentityWorld } from './helpers/identity-world.js';
import { createVirtualAuthenticator } from './helpers/virtual-authenticator.js';
import { createPasskeys } from '../src/identity/webauthn.js';
import { createPasskeyHooks } from '../src/identity/passkey-hooks.js';
import { MfaError } from '../src/identity/mfa.js';

const RP = 'nvr.example.com';
const ORIGIN = 'https://nvr.example.com';
let w; let passkeys; let hooks; let ann; let annAuth; let bo;
const sha = (s) => createHash('sha256').update(s, 'utf8').digest();

before(async () => {
  w = await openIdentityWorld();
  passkeys = createPasskeys({ sys: w.t.systemFor('src/identity/webauthn.js'), config: { available: true, rpID: RP, origin: ORIGIN },
    sessions: w.sessions, now: w.clock.now });
  hooks = createPasskeyHooks({ sys: w.t.systemFor('src/identity/passkey-hooks.js'), passkeys, sessions: w.sessions, now: w.clock.now });
  ann = await w.user('ann@example.com');
  bo = await w.user('bo@example.com');
  annAuth = createVirtualAuthenticator({ rpId: RP, origin: ORIGIN });
  await passkeys.register({ userId: ann, response: annAuth.create(await passkeys.registrationOptions({ userId: ann })) });
});
after(() => w.t.close());

/** A pending password sign-in, as sign-in.js leaves it. */
async function pending(userId) {
  const token = randomBytes(32).toString('base64url');
  await w.t.admin.query(`insert into app.auth_challenges (kind, user_id, token_hash, expires_at) values ('mfa_pending', $1, $2, $3)`,
    [userId, sha(token), new Date(w.clock.now() + 300e3)]);
  return token;
}
const assertion = async () => annAuth.get(await passkeys.authenticationOptions());

test('step-up: true for the account\'s own passkey, false otherwise', async () => {
  assert.equal(await hooks.passkeyStepUp({ userId: ann, webauthn: await assertion(), ip: '203.0.113.1' }), true);
  assert.equal(await hooks.passkeyStepUp({ userId: bo, webauthn: await assertion(), ip: '203.0.113.1' }), false);
  assert.equal(await hooks.passkeyStepUp({ userId: ann, webauthn: { id: 'x' }, ip: '203.0.113.1' }), false);
});

test('second step: a passkey finishes the pending sign-in with amr pwd + webauthn, once', async () => {
  const mfaToken = await pending(ann);
  const made = await hooks.passkeyMfa({ mfaToken, webauthn: await assertion(), ip: '203.0.113.2', userAgent: 'test' });
  assert.equal(made.userId, ann);
  assert.deepEqual([...made.session.amr], ['pwd', 'webauthn']);
  await assert.rejects(hooks.passkeyMfa({ mfaToken, webauthn: await assertion(), ip: '203.0.113.2' }),
    (err) => err instanceof MfaError && err.code === 'MFA_EXPIRED');
});

test('second step: another account\'s passkey or a bad one is refused; no token is MFA_EXPIRED', async () => {
  const mfaToken = await pending(bo);
  await assert.rejects(hooks.passkeyMfa({ mfaToken, webauthn: await assertion(), ip: '203.0.113.3' }),
    (err) => err instanceof MfaError && err.code === 'INVALID_CODE');
  await assert.rejects(hooks.passkeyMfa({ mfaToken: null, webauthn: await assertion() }), (err) => err.code === 'MFA_EXPIRED');
});
