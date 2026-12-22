// Passkeys (spec §10.5, WebAuthn with @simplewebauthn/server 14.2.1).
//
// OFF unless configured: WebAuthn needs a real domain (a bare IP is not a valid RP ID), and there is
// none yet. NVR_APP_WEBAUTHN_RP_ID names the domain; the expected origin is NVR_APP_WEBAUTHN_ORIGIN, or
// the origin of NVR_APP_PUBLIC_URL. Unset: passkeys are unavailable (the routes answer
// PASSKEYS_UNAVAILABLE and GET /api/auth/methods says {passkeys: false}); set but wrong: the app
// refuses to start, so a typo is never silently "off". Listing, renaming and removing passkeys keep
// working either way.
//
// - Algorithms are passed explicitly ([-8, -7, -257]): v14's default list adds ML-DSA-44, whose probe
//   prints ExperimentalWarnings on Node 24.
// - Registration needs a resident key and user verification; usernameless sign-in sends an empty
//   allowCredentials. A passkey counts as both factors.
// - Challenges live in app.auth_challenges (5 minutes, single use: spent before the answer is checked).
// - The WebAuthn user handle is the 16 bytes of the user's uuid: stable per user, no personal data.
// - Counter regression is logged and audited but not refused (synced passkeys report 0); the library's
//   own counter check is bypassed for that reason and done here instead.
// Uses db.system('auth') (SYSTEM_CALLERS: src/identity/webauthn.js).
import { isIP } from 'node:net';
import { randomBytes } from 'node:crypto';
import {
  generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import { NO_AUDIT, secondFactors } from './sign-in.js';
import { mapRow, challengeOf, toBytes } from './webauthn-rows.js';

export const SUPPORTED_ALGORITHM_IDS = Object.freeze([-8, -7, -257]);
export const CHALLENGE_MS = 5 * 60_000;
export const MAX_PASSKEYS = 20;
export const NAME_MAX = 60;
const RP_NAME = 'NVR Viewer';
const DOMAIN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A refusal: PASSKEYS_UNAVAILABLE, PASSKEY_FAILED, PASSKEY_EXISTS, PASSKEY_LIMIT. Never carries the response. */
export class PasskeyError extends Error {
  /** @param {'PASSKEYS_UNAVAILABLE'|'PASSKEY_FAILED'|'PASSKEY_EXISTS'|'PASSKEY_LIMIT'|'MFA_REQUIRED'} code @param {string} message */
  constructor(code, message) { super(message); this.name = 'PasskeyError'; this.code = code; }
}
const failed = () => new PasskeyError('PASSKEY_FAILED', 'Your passkey didn\'t work here.');
const lastFactor = () => new PasskeyError('MFA_REQUIRED',
  'An organisation you belong to, or your staff role, requires two-step sign-in. Add another passkey or an authenticator app first.');
const unavailable = () => new PasskeyError('PASSKEYS_UNAVAILABLE', 'Passkeys are not available on this server yet.');

/**
 * @typedef {Readonly<{ available: boolean, rpID: string, origin: string }>} WebAuthnConfig
 */

/** @param {string} raw @returns {URL|null} */
const parseUrl = (raw) => { try { return new URL(raw); } catch { return null; } };

/**
 * The passkey settings from the environment.
 * @param {Record<string, string|undefined>} env
 * @returns {WebAuthnConfig}
 * @throws {Error} when an RP ID is set but it, or the origin, is not usable
 */
export function readWebAuthnConfig(env) {
  const rpID = String(env.NVR_APP_WEBAUTHN_RP_ID ?? '').trim().toLowerCase();
  if (!rpID) return Object.freeze({ available: false, rpID: '', origin: '' });
  if (!DOMAIN.test(rpID) || isIP(rpID)) throw new Error('NVR_APP_WEBAUTHN_RP_ID must be a domain name (an IP address cannot be used for passkeys).');
  const rawOrigin = String(env.NVR_APP_WEBAUTHN_ORIGIN ?? '').trim() || String(env.NVR_APP_PUBLIC_URL ?? '').trim();
  const url = parseUrl(rawOrigin);
  const secure = url && (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === 'localhost'));
  if (!secure) throw new Error('Passkeys need an https:// origin: set NVR_APP_WEBAUTHN_ORIGIN or NVR_APP_PUBLIC_URL.');
  if (url.hostname !== rpID && !url.hostname.endsWith(`.${rpID}`)) {
    throw new Error('The passkey origin\'s host must be NVR_APP_WEBAUTHN_RP_ID or a subdomain of it.');
  }
  return Object.freeze({ available: true, rpID, origin: url.origin });
}

/** The WebAuthn user handle of a user: the uuid's 16 bytes. @param {string} userId @returns {Uint8Array} */
export const userHandleOf = (userId) => new Uint8Array(Buffer.from(userId.replace(/-/g, ''), 'hex'));

/**
 * @param {{
 *   sys: import('../db/tx.js').SystemDb,  // systemFor('src/identity/webauthn.js')
 *   config: WebAuthnConfig,
 *   sessions?: { endOthers: Function },   // removing a passkey ends the user's other sessions
 *   outbox?: { compose: Function, enqueue: Function },  // "sign-in protection changed" emails
 *   audit?: import('./sign-in.js').AuditSink,
 *   log?: { warn?: (m: string) => void },
 *   now?: () => number,
 *   newChallenge?: () => Uint8Array,       // injectable for recorded responses
 * }} deps
 */
export function createPasskeys({ sys, config, sessions, outbox, audit = NO_AUDIT, log, now = Date.now, newChallenge = () => randomBytes(32) }) {
  if (!sys || typeof sys.system !== 'function') throw new TypeError('passkeys need the system capability');
  const auth = (fn) => sys.system('auth', fn);
  const available = config?.available === true;
  const need = () => { if (!available) throw unavailable(); };
  const at = () => new Date(now()).toISOString();

  const storeChallenge = (q, kind, userId, challenge) => q.query(
    `insert into app.auth_challenges (kind, user_id, challenge, expires_at) values ($1, $2, $3, $4::timestamptz)`,
    [kind, userId, challenge, new Date(now() + CHALLENGE_MS).toISOString()],
  );

  /** Spends a challenge; true only once. userId null: only a usernameless challenge. */
  const spendChallenge = async (q, kind, challenge, userId, { anyUser = false } = {}) => (await q.query(
    `update app.auth_challenges set used_at = $4::timestamptz
      where id = (select id from app.auth_challenges where kind = $1 and challenge = $2 and used_at is null
        and expires_at > $4::timestamptz and (user_id is not distinct from $3::uuid or ($5 and user_id is null))
        limit 1 for update)
      returning id`, [kind, challenge, userId, at(), anyUser],
  )).rowCount === 1;

  /** A "sign-in protection changed" email, composed before the transaction (or null without an outbox). */
  const composeNotice = async (email, change) => (outbox && email
    ? outbox.compose({ to: email, template: 'mfa_changed', params: { change } }) : null);

  /** @param {{ userId: string }} input @returns {Promise<object>} PublicKeyCredentialCreationOptionsJSON */
  const registrationOptions = async ({ userId }) => {
    need();
    const { user, creds } = await auth(async (q) => ({
      user: (await q.query("select email::text as email, display_name from app.users where id = $1 and status = 'active'", [userId])).rows[0],
      creds: (await q.query('select credential_id, transports from app.webauthn_credentials where user_id = $1', [userId])).rows,
    }));
    if (!user) throw failed();
    if (creds.length >= MAX_PASSKEYS) throw new PasskeyError('PASSKEY_LIMIT', `You can have at most ${MAX_PASSKEYS} passkeys.`);
    const options = await generateRegistrationOptions({
      rpName: RP_NAME, rpID: config.rpID, userName: user.email, userID: userHandleOf(userId), userDisplayName: user.display_name,
      challenge: newChallenge(), attestationType: 'none',
      excludeCredentials: creds.map((c) => ({ id: c.credential_id, transports: c.transports })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      supportedAlgorithmIDs: [...SUPPORTED_ALGORITHM_IDS],
    });
    await auth((q) => storeChallenge(q, 'webauthn_register', userId, options.challenge));
    return options;
  };

  /** Checks a registration answer against its (already spent) challenge; the credential or a refusal. */
  const verifyRegistration = async (response, challenge) => {
    let result;
    try {
      result = await verifyRegistrationResponse({
        response, expectedChallenge: challenge, expectedOrigin: config.origin, expectedRPID: config.rpID,
        requireUserVerification: true, supportedAlgorithmIDs: [...SUPPORTED_ALGORITHM_IDS],
      });
    } catch {
      throw failed();
    }
    if (!result.verified || !result.registrationInfo) throw failed();
    return result.registrationInfo;
  };

  /**
   * Saves a new passkey from the browser's answer to registrationOptions().
   * @param {{ userId: string, response: object, name?: string }} input
   * @returns {Promise<ReturnType<typeof mapRow>>}
   */
  const register = async ({ userId, response, name = 'Passkey' }) => {
    need();
    const challenge = challengeOf(response, 'webauthn.create');
    if (!challenge || !(await auth((q) => spendChallenge(q, 'webauthn_register', challenge, userId)))) throw failed();
    const info = await verifyRegistration(response, challenge);
    const email = await auth(async (q) => (await q.query('select email::text as e from app.users where id = $1', [userId])).rows[0]?.e);
    const notice = await composeNotice(email, 'a passkey was added');
    const row = await auth(async (q) => {
      const { rows: [{ n }] } = await q.query('select count(*)::int n from app.webauthn_credentials where user_id = $1', [userId]);
      if (n >= MAX_PASSKEYS) throw new PasskeyError('PASSKEY_LIMIT', `You can have at most ${MAX_PASSKEYS} passkeys.`);
      const { rows } = await q.query(`insert into app.webauthn_credentials
          (user_id, credential_id, public_key, counter, transports, device_type, backed_up, name, created_at)
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz)
        on conflict (credential_id) do nothing
        returning id, name, created_at, last_used_at, device_type, backed_up`,
      [userId, info.credential.id, Buffer.from(info.credential.publicKey), info.credential.counter,
        info.credential.transports ?? [], info.credentialDeviceType, info.credentialBackedUp, cleanName(name), at()]);
      if (!rows[0]) throw new PasskeyError('PASSKEY_EXISTS', 'This passkey is already saved.');
      if (notice) await outbox.enqueue(q, notice);
      return rows[0];
    });
    await audit.write({ action: 'auth.passkey_added', userId, passkeyId: row.id });
    return mapRow(row);
  };

  /** @param {string} userId */
  const list = (userId) => auth(async (q) => (await q.query(`select id, name, created_at, last_used_at, device_type, backed_up
    from app.webauthn_credentials where user_id = $1 order by created_at, id`, [userId])).rows.map(mapRow));

  /** @param {string} userId @param {string} id @param {string} name @returns {Promise<object|null>} */
  const rename = async (userId, id, name) => {
    if (!UUID.test(String(id))) return null;
    const row = await auth(async (q) => (await q.query(`update app.webauthn_credentials set name = $3 where id = $1 and user_id = $2
      returning id, name, created_at, last_used_at, device_type, backed_up`, [id, userId, cleanName(name)])).rows[0]);
    return row ? mapRow(row) : null;
  };

  /**
   * Removes a passkey; the user's other sessions end (a 2FA change), and they get an email. Refused (MFA_REQUIRED,
   * nothing removed) when it was the last second factor of someone an org or a staff role requires it of, as
   * removing TOTP is (mfa.js removeTotp).
   * @param {{ userId: string, id: string, sessionId?: string|null }} input @returns {Promise<boolean>}
   */
  const remove = async ({ userId, id, sessionId = null }) => {
    if (!UUID.test(String(id))) return false;
    const email = await auth(async (q) => (await q.query('select email::text as e from app.users where id = $1', [userId])).rows[0]?.e);
    const notice = await composeNotice(email, 'a passkey was removed');
    const removed = await auth(async (q) => {
      const { rowCount } = await q.query('delete from app.webauthn_credentials where id = $1 and user_id = $2', [id, userId]);
      if (rowCount === 0) return false;
      const left = await secondFactors(q, userId);
      if (left.required && !left.totp && left.passkeys === 0) throw lastFactor();
      if (sessions) await sessions.endOthers(userId, { keepSessionId: sessionId, reason: 'passkey_removed' }, q);
      if (notice) await outbox.enqueue(q, notice);
      return true;
    });
    if (removed) await audit.write({ action: 'auth.passkey_removed', userId, passkeyId: id });
    return removed;
  };

  /**
   * Sign-in options. Without a user: usernameless (any passkey of this site); with one: only theirs
   * (a second factor or a step-up).
   * @param {{ userId?: string|null }} [input] @returns {Promise<object>} PublicKeyCredentialRequestOptionsJSON
   */
  const authenticationOptions = async ({ userId = null } = {}) => {
    need();
    const allow = userId
      ? await auth(async (q) => (await q.query('select credential_id, transports from app.webauthn_credentials where user_id = $1', [userId])).rows)
      : [];
    const options = await generateAuthenticationOptions({
      rpID: config.rpID, challenge: newChallenge(), userVerification: 'required',
      allowCredentials: allow.map((c) => ({ id: c.credential_id, transports: c.transports })),
    });
    await auth((q) => storeChallenge(q, 'webauthn_auth', userId, options.challenge));
    return options;
  };

  /** Checks an assertion with the library (counter check bypassed: see the header), and the user handle. */
  const verifyAssertion = async (response, challenge, cred) => {
    let result;
    try {
      result = await verifyAuthenticationResponse({
        response, expectedChallenge: challenge, expectedOrigin: config.origin, expectedRPID: config.rpID,
        credential: { id: cred.credential_id, publicKey: toBytes(cred.public_key), counter: 0, transports: cred.transports },
        requireUserVerification: true,
      });
    } catch {
      throw failed();
    }
    if (!result.verified) throw failed();
    const handle = response.response?.userHandle;
    if (handle && handle !== Buffer.from(userHandleOf(cred.user_id)).toString('base64url')) throw failed();
    return result.authenticationInfo.newCounter;
  };

  /** Keeps the highest counter seen; a regression is logged and audited, not refused. */
  const recordUse = async (cred, newCounter) => {
    const old = Number(cred.counter);
    await auth((q) => q.query(`update app.webauthn_credentials set counter = greatest(counter, $2), last_used_at = $3::timestamptz
      where id = $1`, [cred.id, newCounter, at()]));
    if ((old > 0 || newCounter > 0) && newCounter <= old) {
      log?.warn?.(`passkey counter went back for a credential of user ${cred.user_id}`);
      await audit.write({ action: 'auth.passkey_counter_regression', userId: cred.user_id, passkeyId: cred.id });
    }
  };

  /**
   * Checks the browser's answer to authenticationOptions(). With userId (a second factor or step-up),
   * the passkey must be that user's.
   * @param {{ response: any, userId?: string|null }} input
   * @returns {Promise<{ userId: string, passkeyId: string }>} @throws {PasskeyError} PASSKEY_FAILED
   */
  const authenticate = async ({ response, userId = null }) => {
    need();
    const challenge = challengeOf(response, 'webauthn.get');
    if (!challenge || typeof response.id !== 'string' || response.rawId !== response.id) throw failed();
    const cred = await auth(async (q) => {
      if (!(await spendChallenge(q, 'webauthn_auth', challenge, userId, { anyUser: Boolean(userId) }))) return null;
      return (await q.query(`select c.id, c.user_id, c.credential_id, c.public_key, c.counter, c.transports
        from app.webauthn_credentials c join app.users u on u.id = c.user_id
        where c.credential_id = $1 and u.status = 'active'`, [response.id])).rows[0] ?? null;
    });
    if (!cred || (userId && cred.user_id !== userId)) throw failed();
    const newCounter = await verifyAssertion(response, challenge, cred);
    await recordUse(cred, newCounter);
    return { userId: cred.user_id, passkeyId: cred.id };
  };

  /** Deletes spent and expired WebAuthn challenges (the daily job). @returns {Promise<number>} */
  const pruneChallenges = () => auth(async (q) => (await q.query(`delete from app.auth_challenges
    where kind in ('webauthn_register', 'webauthn_auth') and (used_at is not null or expires_at < $1::timestamptz)`, [at()])).rowCount);

  return Object.freeze({
    available, registrationOptions, register, list, rename, remove, authenticationOptions, authenticate, pruneChallenges,
  });
}

/** A passkey's name: trimmed, control characters out, 1-60 characters, 'Passkey' when empty. */
function cleanName(name) {
  const text = String(name ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, NAME_MAX);
  return text || 'Passkey';
}
