// Passkeys (spec §10.5): off without a domain; register, list, rename, remove; usernameless sign-in;
// single-use challenges in auth_challenges; explicit algorithms; the negatives (wrong origin or RP ID,
// no user verification, a bad signature, a replayed or foreign challenge, someone else's passkey); and
// counter regression logged, not refused. Answers come from a software virtual authenticator.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { openIdentityWorld } from './helpers/identity-world.js';
import { createVirtualAuthenticator } from './helpers/virtual-authenticator.js';
import {
  createPasskeys, readWebAuthnConfig, PasskeyError, SUPPORTED_ALGORITHM_IDS, CHALLENGE_MS, userHandleOf,
} from '../src/identity/webauthn.js';

const RP = 'nvr.example.com';
const ORIGIN = 'https://nvr.example.com';
const CONFIG = Object.freeze({ available: true, rpID: RP, origin: ORIGIN });
let w; let passkeys; let audits; let warnings;

before(async () => {
  w = await openIdentityWorld();
  audits = [];
  warnings = [];
  passkeys = createPasskeys({
    sys: w.t.systemFor('src/identity/webauthn.js'), config: CONFIG, sessions: w.sessions, outbox: w.outbox,
    audit: { write: (e) => { audits.push(e); } }, log: { warn: (m) => warnings.push(m) }, now: w.clock.now,
  });
});
after(() => w.t.close());

const isCode = (code) => (err) => err instanceof PasskeyError && err.code === code;
const device = (opts = {}) => createVirtualAuthenticator({ rpId: RP, origin: ORIGIN, ...opts });

/** A user with one registered passkey on a fresh virtual authenticator. */
async function enrolled(email, opts) {
  const userId = await w.user(email);
  const auth = device(opts);
  const item = await passkeys.register({ userId, response: auth.create(await passkeys.registrationOptions({ userId })), name: 'Laptop' });
  return { userId, auth, item };
}

test('config: off without an RP ID; a bare IP or a foreign origin is refused at start', () => {
  assert.deepEqual({ ...readWebAuthnConfig({}) }, { available: false, rpID: '', origin: '' });
  assert.deepEqual({ ...readWebAuthnConfig({ NVR_APP_WEBAUTHN_RP_ID: 'Example.com', NVR_APP_PUBLIC_URL: 'https://nvr.example.com/nvr' }) },
    { available: true, rpID: 'example.com', origin: 'https://nvr.example.com' });
  assert.equal(readWebAuthnConfig({ NVR_APP_WEBAUTHN_RP_ID: 'localhost', NVR_APP_WEBAUTHN_ORIGIN: 'http://localhost:8080' }).origin, 'http://localhost:8080');
  assert.throws(() => readWebAuthnConfig({ NVR_APP_WEBAUTHN_RP_ID: '3.110.37.141', NVR_APP_PUBLIC_URL: 'https://3.110.37.141/nvr' }), /domain name/);
  assert.throws(() => readWebAuthnConfig({ NVR_APP_WEBAUTHN_RP_ID: 'example.com', NVR_APP_PUBLIC_URL: 'https://evil.test' }), /subdomain/);
  assert.throws(() => readWebAuthnConfig({ NVR_APP_WEBAUTHN_RP_ID: 'example.com', NVR_APP_PUBLIC_URL: 'http://example.com' }), /https/);
  assert.throws(() => readWebAuthnConfig({ NVR_APP_WEBAUTHN_RP_ID: 'example.com' }), /https/);
});

test('when off, options, register and sign-in answer PASSKEYS_UNAVAILABLE; the list still works', async () => {
  const off = createPasskeys({ sys: w.t.systemFor('src/identity/webauthn.js'), config: readWebAuthnConfig({}), now: w.clock.now });
  assert.equal(off.available, false);
  const userId = await w.user('off@example.com');
  await assert.rejects(off.registrationOptions({ userId }), isCode('PASSKEYS_UNAVAILABLE'));
  await assert.rejects(off.register({ userId, response: {} }), isCode('PASSKEYS_UNAVAILABLE'));
  await assert.rejects(off.authenticationOptions(), isCode('PASSKEYS_UNAVAILABLE'));
  await assert.rejects(off.authenticate({ response: {} }), isCode('PASSKEYS_UNAVAILABLE'));
  assert.deepEqual(await off.list(userId), []);
});

test('registration options: explicit algorithms, resident key and user verification required, one challenge stored', async () => {
  const userId = await w.user('opts@example.com');
  const options = await passkeys.registrationOptions({ userId });
  assert.deepEqual(options.pubKeyCredParams.map((p) => p.alg), [...SUPPORTED_ALGORITHM_IDS]);
  assert.equal(options.rp.id, RP);
  assert.equal(options.user.name, 'opts@example.com');
  assert.equal(options.user.id, Buffer.from(userHandleOf(userId)).toString('base64url'));
  assert.equal(options.authenticatorSelection.residentKey, 'required');
  assert.equal(options.authenticatorSelection.userVerification, 'required');
  assert.equal(options.attestation, 'none');
  const { rows } = await w.t.admin.query("select challenge, expires_at from app.auth_challenges where kind = 'webauthn_register' and user_id = $1", [userId]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].challenge, options.challenge);
  assert.equal(new Date(rows[0].expires_at).getTime(), w.clock.now() + CHALLENGE_MS);
});

test('register, list, rename and remove a passkey', async () => {
  await w.clearMail();
  const { userId, item } = await enrolled('reg@example.com');
  assert.equal(item.name, 'Laptop');
  assert.equal(item.lastUsedAt, null);
  assert.deepEqual(Object.keys(item).sort(), ['backedUp', 'createdAt', 'deviceType', 'id', 'lastUsedAt', 'name']);
  assert.deepEqual((await passkeys.list(userId)).map((p) => p.id), [item.id]);
  assert.equal((await passkeys.rename(userId, item.id, '  Work\u0007 phone  ')).name, 'Work phone');
  assert.equal(await passkeys.rename(userId, '0190f0c0-0000-7000-8000-000000000999', 'x'), null);
  assert.deepEqual((await w.mails()).map((m) => [m.to, m.template]), [['reg@example.com', 'mfa_changed']]);

  const { token: other } = await w.sessions.create({ userId, amr: ['pwd'] });
  const { session: mine } = await w.sessions.create({ userId, amr: ['pwd'] });
  assert.equal(await passkeys.remove({ userId, id: item.id, sessionId: mine.id }), true);
  assert.deepEqual(await passkeys.list(userId), []);
  assert.equal(await w.sessions.lookup(other), null, 'removing a passkey ends the other sessions');
  assert.equal(await passkeys.remove({ userId, id: item.id }), false);
  assert.ok(audits.some((a) => a.action === 'auth.passkey_removed'));
});

test('someone else cannot rename or remove my passkey', async () => {
  const { userId, item } = await enrolled('mine@example.com');
  const eve = await w.user('eve@example.com');
  assert.equal(await passkeys.rename(eve, item.id, 'stolen'), null);
  assert.equal(await passkeys.remove({ userId: eve, id: item.id }), false);
  assert.equal((await passkeys.list(userId)).length, 1);
});

test('usernameless sign-in with a registered passkey', async () => {
  const { userId, auth, item } = await enrolled('sign@example.com');
  const options = await passkeys.authenticationOptions();
  assert.deepEqual(options.allowCredentials, []);
  assert.equal(options.userVerification, 'required');
  assert.deepEqual(await passkeys.authenticate({ response: auth.get(options) }), { userId, passkeyId: item.id });
  assert.ok((await passkeys.list(userId))[0].lastUsedAt);
});

test('a challenge works once: a replayed answer is refused', async () => {
  const { auth } = await enrolled('replay@example.com');
  const answer = auth.get(await passkeys.authenticationOptions());
  await passkeys.authenticate({ response: answer });
  await assert.rejects(passkeys.authenticate({ response: answer }), isCode('PASSKEY_FAILED'));
});

test('an expired or made-up challenge is refused', async () => {
  const { auth } = await enrolled('expired@example.com');
  const options = await passkeys.authenticationOptions();
  w.clock.add(CHALLENGE_MS + 1);
  await assert.rejects(passkeys.authenticate({ response: auth.get(options) }), isCode('PASSKEY_FAILED'));
  await assert.rejects(passkeys.authenticate({ response: auth.get({ challenge: 'bWFkZS11cC1jaGFsbGVuZ2UtdmFsdWU' }) }), isCode('PASSKEY_FAILED'));
});

test('the wrong origin, RP ID, a missing user verification or a bad signature is refused', async () => {
  const { auth } = await enrolled('neg@example.com');
  for (const tamper of [{ origin: 'https://evil.example' }, { rpId: 'evil.example' }, { uv: false }, { badSignature: true }, { type: 'webauthn.create' }]) {
    const options = await passkeys.authenticationOptions();
    await assert.rejects(passkeys.authenticate({ response: auth.get(options, tamper) }), isCode('PASSKEY_FAILED'), JSON.stringify(tamper));
  }
  const options = await passkeys.authenticationOptions();
  await assert.rejects(passkeys.authenticate({ response: auth.get(options, { userHandle: 'AAAAAAAAAAAAAAAAAAAAAA' }) }), isCode('PASSKEY_FAILED'), 'a foreign user handle');
});

test('registration negatives: wrong origin, no user verification, a foreign challenge, a duplicate', async () => {
  const userId = await w.user('regneg@example.com');
  const auth = device();
  for (const tamper of [{ origin: 'https://evil.example' }, { uv: false }, { rpId: 'evil.example' }]) {
    const options = await passkeys.registrationOptions({ userId });
    await assert.rejects(passkeys.register({ userId, response: auth.create(options, tamper) }), isCode('PASSKEY_FAILED'), JSON.stringify(tamper));
  }
  const other = await w.user('other@example.com');
  const theirs = await passkeys.registrationOptions({ userId: other });
  await assert.rejects(passkeys.register({ userId, response: auth.create(theirs) }), isCode('PASSKEY_FAILED'), 'another user\'s challenge');
  const options = await passkeys.registrationOptions({ userId });
  const answer = auth.create(options);
  await passkeys.register({ userId, response: answer });
  const again = await passkeys.registrationOptions({ userId });
  const copied = { ...answer, response: { ...answer.response, clientDataJSON: Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: again.challenge, origin: ORIGIN })).toString('base64url') } };
  // "none" attestation signs nothing, so a re-sent credential passes the checks; the unique credential id stops it.
  await assert.rejects(passkeys.register({ userId, response: copied }), isCode('PASSKEY_EXISTS'));
  await assert.rejects(passkeys.register({ userId, response: { response: {} } }), isCode('PASSKEY_FAILED'));
  await assert.rejects(passkeys.register({ userId, response: null }), isCode('PASSKEY_FAILED'));
});

test('a second factor or step-up: the passkey must be that user\'s', async () => {
  const a = await enrolled('fa@example.com');
  const b = await enrolled('fb@example.com');
  const forA = await passkeys.authenticationOptions({ userId: a.userId });
  assert.equal(forA.allowCredentials.length, 1);
  await assert.rejects(passkeys.authenticate({ response: b.auth.get(forA), userId: a.userId }), isCode('PASSKEY_FAILED'));
  const usernameless = await passkeys.authenticationOptions();
  await assert.rejects(passkeys.authenticate({ response: b.auth.get(usernameless), userId: a.userId }), isCode('PASSKEY_FAILED'));
  assert.equal((await passkeys.authenticate({ response: a.auth.get(await passkeys.authenticationOptions()), userId: a.userId })).userId, a.userId);
  await assert.rejects(passkeys.authenticate({ response: a.auth.get(await passkeys.authenticationOptions({ userId: a.userId })) }), isCode('PASSKEY_FAILED'),
    'a challenge made for one user is not a usernameless one');
});

test('a disabled user cannot sign in with a passkey', async () => {
  const { userId, auth } = await enrolled('gone@example.com');
  await w.t.admin.query("update app.users set status = 'disabled' where id = $1", [userId]);
  await assert.rejects(passkeys.authenticate({ response: auth.get(await passkeys.authenticationOptions()) }), isCode('PASSKEY_FAILED'));
});

test('counter: synced passkeys at 0 pass; a regression is logged and audited, not refused', async () => {
  const synced = await enrolled('synced@example.com', { syncedCounter: true, backedUp: true });
  assert.equal((await passkeys.list(synced.userId))[0].deviceType, 'multiDevice');
  for (let i = 0; i < 2; i += 1) await passkeys.authenticate({ response: synced.auth.get(await passkeys.authenticationOptions()) });
  assert.equal(warnings.length, 0);

  const { userId, auth } = await enrolled('counter@example.com');
  await passkeys.authenticate({ response: auth.get(await passkeys.authenticationOptions()) });
  await passkeys.authenticate({ response: auth.get(await passkeys.authenticationOptions()) });
  audits.length = 0;
  const out = await passkeys.authenticate({ response: auth.get(await passkeys.authenticationOptions(), { counter: 1 }) });
  assert.equal(out.userId, userId);
  assert.equal(warnings.length, 1);
  assert.ok(!warnings[0].includes('@'));
  assert.deepEqual(audits.map((a) => a.action), ['auth.passkey_counter_regression']);
  const { rows: [{ counter }] } = await w.t.admin.query('select counter from app.webauthn_credentials where user_id = $1', [userId]);
  assert.equal(Number(counter), 2, 'the highest counter is kept');
});

test('pruning removes spent and expired challenges', async () => {
  await passkeys.authenticationOptions();
  w.clock.add(CHALLENGE_MS + 1);
  assert.ok(await passkeys.pruneChallenges() > 0);
  const { rows } = await w.t.admin.query("select count(*)::int n from app.auth_challenges where kind like 'webauthn%'");
  assert.equal(rows[0].n, 0);
});

test('a recorded registration and sign-in verify, with their recorded challenges', async () => {
  const recorded = JSON.parse(await readFile(new URL('./fixtures/webauthn-recorded.json', import.meta.url), 'utf8'));
  await w.t.admin.query("insert into app.users (id, email, display_name) values ($1, 'recorded@example.com', 'Recorded')", [recorded.userId]);
  const challenges = [Buffer.alloc(32, 0x11), Buffer.alloc(32, 0x22)];
  const fixed = createPasskeys({
    sys: w.t.systemFor('src/identity/webauthn.js'), config: { available: true, rpID: recorded.rpId, origin: recorded.origin },
    now: w.clock.now, newChallenge: () => new Uint8Array(challenges.shift()),
  });
  await fixed.registrationOptions({ userId: recorded.userId });
  const item = await fixed.register({ userId: recorded.userId, response: recorded.registration, name: 'Recorded' });
  await fixed.authenticationOptions();
  assert.deepEqual(await fixed.authenticate({ response: recorded.authentication }), { userId: recorded.userId, passkeyId: item.id });
  await assert.rejects(fixed.authenticate({ response: recorded.authentication }), isCode('PASSKEY_FAILED'), 'and only once');
});
