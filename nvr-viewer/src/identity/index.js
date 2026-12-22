// Builds the identity services and the `identity` object createApp mounts (NVR_APP_AUTH=required).
// The composition root (src/server.js) hands each module its own system() capability, so no module
// holds another's: `systems.sessions` is the capability of 'src/identity/sessions.js', and so on.
import { createSessions } from './sessions.js';
import { createThrottle } from './throttle.js';
import { createSignIn, NO_AUDIT } from './sign-in.js';
import { createAccount } from './account.js';
import { createCookieJar } from './cookies.js';
import { createPasswordHasher } from './passwords.js';
import { createMfa } from './mfa.js';
import { createStepUp } from './step-up.js';

/**
 * @typedef {{ sessions: import('../db/tx.js').SystemDb, signIn: import('../db/tx.js').SystemDb,
 *   account: import('../db/tx.js').SystemDb, throttle: import('../db/tx.js').SystemDb,
 *   mfa?: import('../db/tx.js').SystemDb, stepUp?: import('../db/tx.js').SystemDb }} IdentitySystems
 */

/**
 * @param {{ systems: IdentitySystems, cookieSettings: import('./cookies.js').CookieSettings,
 *   orgKeys?: Pick<import('../crypto/org-keys.js').OrgKeys, 'encryptField'|'decryptField'>|null,
 *   hasher?: ReturnType<typeof createPasswordHasher>, passkeysOn?: () => boolean, totpForPasskey?: boolean,
 *   policy?: import('../web/context.js').PolicyDeps|null, audit?: import('./sign-in.js').AuditSink,
 *   notify?: (event: { kind: string, userId: string }) => Promise<void>|void, outbox?: object|null, now?: () => number,
 *   extend?: (core: object) => { routes?: import('../web/http-utils.js').Route[], passkeyMfa?: Function, passkeyStepUp?: Function,
 *     ssoRequiredFor?: (userId: string) => Promise<boolean>, oidcProviders?: () => string[] } }} options
 *   orgKeys: encrypts TOTP secrets (with systems.mfa, 2FA is on); outbox: emails account notices when no
 *   notify is given;
 *   extend: adds the parts built on the core (2FA, step-up, passkeys, recovery) and their routes
 * @returns {import('../web/identity-routes.js').Identity & { throttle: ReturnType<typeof createThrottle>,
 *   hasher: ReturnType<typeof createPasswordHasher> }}
 */
export function createIdentity({
  systems, cookieSettings, orgKeys = null, hasher = createPasswordHasher(), passkeysOn = () => false, totpForPasskey = true,
  policy = null, audit = NO_AUDIT, notify: given = null, outbox = null, now = Date.now, extend,
}) {
  // Without a notify of its own, account events are emailed through the outbox (account.notice).
  const notify = given ?? ((event) => account.notice(event));
  const sessions = createSessions({ sys: systems.sessions, now });
  const throttle = createThrottle({ db: systems.throttle, now });
  // ssoRequiredFor comes from the parts extend adds (OIDC), so it is looked up when a sign-in asks.
  let extra = {};
  // Refused only when a provider is set up to sign in with: with none (no domain yet) nobody is locked out.
  const ssoRequiredFor = async (userId) => {
    const answer = extra.ssoRequiredFor ? await extra.ssoRequiredFor(userId) : false;
    return answer === true || (answer?.required === true && (answer.providers?.length ?? 0) > 0);
  };
  const signIn = createSignIn({ sys: systems.signIn, sessions, throttle, hasher, passkeysOn, audit, notify, now, ssoRequiredFor });
  const account = createAccount({ sys: systems.account, sessions, hasher, throttle, notify, audit, outbox });
  const cookies = createCookieJar(cookieSettings);
  const mfa = systems.mfa && orgKeys ? createMfa({ sys: systems.mfa, orgKeys, sessions, throttle, audit, notify, now }) : null;
  const stepUp = systems.stepUp ? createStepUp({ sys: systems.stepUp, sessions, throttle, hasher, mfa, audit, notify }) : null;
  const core = { sessions, throttle, signIn, account, mfa, stepUp, cookies, hasher, passkeysOn, totpForPasskey, policy, audit, notify, now };
  extra = extend ? extend(Object.freeze({ ...core, systems })) : {};
  return Object.freeze({
    ...core, passkeyMfa: extra.passkeyMfa ?? null, passkeyStepUp: extra.passkeyStepUp ?? null, extraRoutes: extra.routes ?? [],
    oidcProviders: extra.oidcProviders ?? (() => []),
  });
}
