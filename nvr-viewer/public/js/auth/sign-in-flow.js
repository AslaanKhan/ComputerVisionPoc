/**
 * The steps of signing in (spec §10.3), without any page: each call asks the server and says
 * which step comes next. The pages (sign-in-page.js) only draw the step they are told.
 *
 * @typedef {'password'|'mfa'|'mfa_setup'|'done'} Step
 * @typedef {{ step: Step, methods?: string[], error?: string }} Outcome
 */
import { CHALLENGE_EXPIRED, authErrorMessage } from './auth-copy.js';
import { getPasskey as browserGetPasskey } from './webauthn-client.js';

const DEFAULT_METHODS = Object.freeze(['totp', 'recovery']);
/** Answers that mean the 2FA step is over (too old, too many tries): back to the password. */
const DEAD_CHALLENGE = new Set(['MFA_EXPIRED', 'UNAUTHENTICATED']);

/** The person closed the browser's passkey window: not an error to show. */
const cancelled = (err) => err?.name === 'NotAllowedError' || err?.name === 'AbortError';
/** The browser's own passkey errors (SecurityError, InvalidStateError…) have a name and no code. */
const browserRefused = (err) => Boolean(err?.name) && err.name !== 'Error' && !err.code;

/** @param {any} answer @returns {Outcome} */
function nextFrom(answer) {
  if (answer?.next === 'mfa') return { step: 'mfa', methods: Array.isArray(answer.methods) ? answer.methods : [...DEFAULT_METHODS] };
  if (answer?.next === 'mfa_setup') return { step: 'mfa_setup' };
  return { step: 'done' };
}

/**
 * @param {{ authApi: ReturnType<typeof import('./auth-api.js').createAuthApi>,
 *   getPasskey?: (options: object) => Promise<object> }} deps
 */
export function createSignInFlow({ authApi, getPasskey = browserGetPasskey }) {
  let methods = [...DEFAULT_METHODS];

  /** @param {() => Promise<any>} ask @param {'code'|'recovery'} [kind] @returns {Promise<Outcome>} */
  async function secondFactor(ask, kind = 'code') {
    try {
      return nextFrom(await ask());
    } catch (err) {
      if (DEAD_CHALLENGE.has(err?.code)) return { step: 'password', error: CHALLENGE_EXPIRED };
      if (cancelled(err)) return { step: 'mfa', methods };
      if (browserRefused(err)) return { step: 'mfa', methods, error: authErrorMessage({ code: 'PASSKEY_FAILED' }) };
      return { step: 'mfa', methods, error: authErrorMessage(err, kind) };
    }
  }

  return Object.freeze({
    /** @param {string} email @param {string} password @returns {Promise<Outcome>} */
    async password(email, password) {
      const cleanEmail = String(email ?? '').trim();
      if (!cleanEmail || !password) return { step: 'password', error: 'Type your email and password.' };
      try {
        const outcome = nextFrom(await authApi.signIn(cleanEmail, password));
        if (outcome.methods) methods = outcome.methods;
        return outcome;
      } catch (err) {
        return { step: 'password', error: authErrorMessage(err, 'sign-in') };
      }
    },
    /** A 6-digit code from the authenticator app. @param {string} code */
    code(code) {
      const digits = String(code ?? '').replace(/\s+/g, '');
      if (!/^\d{6}$/.test(digits)) return Promise.resolve({ step: 'mfa', methods, error: 'Type the 6-digit code from your authenticator app.' });
      return secondFactor(() => authApi.mfa({ code: digits }));
    },
    /** One of the recovery codes saved at setup. @param {string} code */
    recovery(code) {
      const clean = String(code ?? '').trim();
      if (!clean) return Promise.resolve({ step: 'mfa', methods, error: 'Type one of your recovery codes.' });
      return secondFactor(() => authApi.mfa({ recoveryCode: clean }), 'recovery');
    },
    /** A passkey as the second factor. */
    passkeyAsSecondFactor() {
      return secondFactor(async () => authApi.mfa({ webauthn: await getPasskey(await authApi.passkeyOptions()) }));
    },
    /** A passkey alone (it counts as both factors). @returns {Promise<Outcome>} */
    async passkey() {
      try {
        const answer = await authApi.passkeyVerify(await getPasskey(await authApi.passkeyOptions()));
        return nextFrom(answer);
      } catch (err) {
        if (cancelled(err)) return { step: 'password' };
        return { step: 'password', error: authErrorMessage(browserRefused(err) ? { code: 'PASSKEY_FAILED' } : err) };
      }
    },
  });
}
