// OIDC sign-in with Google and Microsoft (spec §10.9, T7.4), with openid-client: the authorization code
// flow with PKCE (S256), state and nonce. Off unless configured (config.js): every call then answers
// OIDC_NOT_SET_UP.
//
//   start()  -> the provider's authorization URL, and a bundle (state, nonce, PKCE verifier, intent) that
//               the route keeps in a short-lived HttpOnly cookie until the provider sends the person back.
//   finish() -> checks the provider's answer against the bundle (openid-client checks the ID token's
//               signature, issuer, audience, expiry and nonce), then:
//     link:    for a signed-in account confirmed in the last 10 minutes (the same account that started),
//              when the provider's verified email is the account's own -> the identity is linked;
//     sign-in: only with an identity linked before (never by matching an email) -> the account's second
//              factor if it has one (as after a password), a setup session when an org requires 2FA and it
//              has none, else a session with amr ['oidc'].
// security.sso (ssoRequiredFor): an active org of the person's has security.sso on and its plan includes
// it. Refusing password sign-in for them is the sign-in route's part (identity lane A).
//
// Every read and write uses db.system('auth') (SYSTEM_CALLERS: src/identity/oidc/oidc.js).
import { createHash, randomBytes } from 'node:crypto';
import * as client from 'openid-client';
import { isFreshAuth } from '../../policy/platform.js';
import { NO_AUDIT, MFA_CHALLENGE_MS, mfaMethods, secondFactors } from '../sign-in.js';
import { ipSubject } from '../throttle.js';

const BUNDLE_MS = 10 * 60_000;
const LIMIT = Object.freeze({ limit: 60, windowMs: 15 * 60_000 });
const INTENTS = new Set(['sign-in', 'link']);

const CODES = Object.freeze({
  OIDC_NOT_SET_UP: [409, 'Signing in with this provider is not set up on this server.'],
  UNAUTHENTICATED: [401, 'Sign in to continue.'],
  STEP_UP_REQUIRED: [401, 'Confirm it\'s you to continue.'],
  RATE_LIMITED: [429, 'Too many tries. Wait a little, then try again.'],
  VALIDATION: [400, 'Some of the details are missing or not valid.'],
});

export class OidcError extends Error {
  /** @param {keyof typeof CODES} code @param {number} [retryAfter] */
  constructor(code, retryAfter) {
    super(CODES[code][1]);
    this.name = 'OidcError';
    this.code = code;
    this.status = CODES[code][0];
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest();
const lower = (s) => (typeof s === 'string' ? s.trim().toLowerCase() : null);

/** The email a provider vouches for, or null. Microsoft is single-tenant here (config.js). */
function verifiedEmail(provider, claims) {
  if (provider === 'google') return claims.email_verified === true ? lower(claims.email) : null;
  return lower(claims.email ?? claims.preferred_username);
}

/**
 * @param {{
 *   sys: import('../../db/tx.js').SystemDb,                 // systemFor('src/identity/oidc/oidc.js')
 *   config: import('./config.js').OidcConfig,
 *   sessions: { create: Function }, throttle: { hit: Function },
 *   audit?: import('../sign-in.js').AuditSink, passkeysOn?: () => boolean,
 *   log?: { warn?: (m: string) => void }, now?: () => number,
 *   fetch?: (url: string, options?: object) => Promise<Response>,   // tests: an in-memory provider
 * }} deps
 */
export function createOidc({ sys, config, sessions, throttle, audit = NO_AUDIT, passkeysOn = () => false, log, now = Date.now, fetch }) {
  if (!sys || typeof sys.system !== 'function') throw new TypeError('OIDC needs the system capability');
  const auth = (fn) => sys.system('auth', fn);
  const discovered = new Map();
  const fetchOpts = fetch ? { [client.customFetch]: fetch } : undefined;

  const providerOf = (name) => {
    const p = Object.hasOwn(config.providers, name) ? config.providers[name] : null;
    if (!p) throw new OidcError('OIDC_NOT_SET_UP');
    return p;
  };

  /** The provider's metadata, discovered once (a failed discovery is tried again next time). */
  function configFor(p) {
    if (!discovered.has(p.name)) {
      const found = client.discovery(new URL(p.issuer), p.clientId, p.clientSecret, undefined, fetchOpts).then((c) => {
        if (fetch) c[client.customFetch] = fetch;
        return c;
      });
      found.catch(() => discovered.delete(p.name));
      discovered.set(p.name, found);
    }
    return discovered.get(p.name);
  }

  const limited = async (ip) => {
    const r = await throttle.hit({ key: `oidc:${ipSubject(ip)}`, ...LIMIT });
    if (!r.allowed) throw new OidcError('RATE_LIMITED', r.retryAfter ?? 1);
  };

  /**
   * @param {{ provider: string, intent: 'sign-in'|'link', principal?: { kind?: string, userId?: string, authAt?: number }, ip?: string }} input
   * @returns {Promise<{ url: string, bundle: string }>}
   */
  async function start({ provider, intent, principal, ip }) {
    const p = providerOf(provider);
    if (!INTENTS.has(intent)) throw new OidcError('VALIDATION');
    await limited(ip);
    const linkFor = intent === 'link' ? signedInUser(principal) : null;
    const v = client.randomPKCECodeVerifier();
    const s = client.randomState();
    const n = client.randomNonce();
    const url = client.buildAuthorizationUrl(await configFor(p), {
      redirect_uri: p.redirectUri, scope: 'openid email profile', state: s, nonce: n,
      code_challenge: await client.calculatePKCECodeChallenge(v), code_challenge_method: 'S256',
    });
    const bundle = Buffer.from(JSON.stringify({ p: p.name, s, n, v, i: intent, u: linkFor, at: now() })).toString('base64url');
    return { url: url.href, bundle };
  }

  /** The signed-in account confirmed in the last 10 minutes, for linking (never a support session, §11.3). */
  function signedInUser(principal) {
    if (principal?.kind !== 'user' || typeof principal.userId !== 'string' || principal.support) throw new OidcError('UNAUTHENTICATED');
    if (!isFreshAuth(principal, now())) throw new OidcError('STEP_UP_REQUIRED');
    return principal.userId;
  }

  function readBundle(raw, provider) {
    try {
      const b = JSON.parse(Buffer.from(String(raw ?? ''), 'base64url').toString('utf8'));
      const fresh = Number.isFinite(b.at) && now() - b.at >= 0 && now() - b.at <= BUNDLE_MS;
      return b.p === provider && INTENTS.has(b.i) && fresh && [b.s, b.n, b.v].every((x) => typeof x === 'string') ? b : null;
    } catch {
      return null;
    }
  }

  /** The provider's answer checked; its claims, or null. */
  async function claimsOf(p, query, b) {
    try {
      const current = new URL(p.redirectUri);
      current.search = new URLSearchParams(query).toString();
      const tokens = await client.authorizationCodeGrant(await configFor(p), current,
        { pkceCodeVerifier: b.v, expectedState: b.s, expectedNonce: b.n, idTokenExpected: true });
      const claims = tokens.claims();
      return typeof claims?.sub === 'string' && claims.sub ? claims : null;
    } catch (err) {
      log?.warn?.(`${p.name} sign-in answer refused: ${err?.code ?? err?.name ?? 'error'}`);
      return null;
    }
  }

  const linkFailed = (reason) => Object.freeze({ status: 'link_failed', reason });

  async function link(p, claims, b, principal, ip) {
    if (principal?.kind !== 'user' || principal.userId !== b.u || principal.support) return linkFailed('not_signed_in');
    if (!isFreshAuth(principal, now())) return linkFailed('step_up');
    const email = verifiedEmail(p.name, claims);
    if (!email) return linkFailed('email_unverified');
    const reason = await auth(async (q) => {
      const { rows: [me] } = await q.query("select email::text as email from app.users where id = $1 and status = 'active'", [b.u]);
      if (!me || lower(me.email) !== email) return 'email_mismatch';
      const has = await q.query('select 1 from app.oidc_identities where user_id = $1 and provider = $2', [b.u, p.name]);
      if (has.rows.length > 0) return 'already_linked';
      const ins = await q.query(`insert into app.oidc_identities (user_id, provider, subject, email) values ($1, $2, $3, $4)
        on conflict (provider, subject) do nothing`, [b.u, p.name, claims.sub, email]);
      return ins.rowCount === 1 ? null : 'taken';
    });
    if (reason) return linkFailed(reason);
    await audit.write({ action: 'auth.sso_linked', userId: b.u, provider: p.name, ip: ip ?? null });
    return Object.freeze({ status: 'linked' });
  }

  /** After the provider: the challenge, the setup session or the session (as sign-in.js does after a password). */
  const afterProvider = (q, userId, { ip, userAgent }) => (async () => {
    const factors = await secondFactors(q, userId);
    const methods = mfaMethods(factors, passkeysOn());
    if (methods.includes('totp') || methods.includes('passkey')) {
      const mfaToken = randomBytes(32).toString('base64url');
      // challenge 'oidc': the session made after the second factor says amr ['oidc', …] (mfa.js firstStepOf).
      await q.query(`insert into app.auth_challenges (kind, user_id, token_hash, expires_at, challenge)
        values ('mfa_pending', $1, $2, $3, 'oidc')`, [userId, sha256(mfaToken), new Date(now() + MFA_CHALLENGE_MS)]);
      return { status: 'mfa', mfaToken, methods };
    }
    const kind = factors.required ? 'setup' : 'user';
    const made = await sessions.create({ userId, amr: ['oidc'], kind, ip, userAgent }, q);
    if (kind === 'user') await q.query('update app.users set last_sign_in_at = $2 where id = $1', [userId, new Date(now())]);
    return { status: kind === 'user' ? 'done' : 'mfa_setup', made };
  })();

  async function signIn(p, claims, opts) {
    const out = await auth(async (q) => {
      const { rows: [row] } = await q.query(`select i.user_id from app.oidc_identities i join app.users u on u.id = i.user_id
        where i.provider = $1 and i.subject = $2 and u.status = 'active'`, [p.name, claims.sub]);
      if (!row) return { status: 'not_linked' };
      await q.query('update app.oidc_identities set email = coalesce($3, email) where provider = $1 and subject = $2',
        [p.name, claims.sub, verifiedEmail(p.name, claims)]);
      return { ...(await afterProvider(q, row.user_id, opts)), userId: row.user_id };
    });
    await audit.write({ action: 'auth.sign_in', outcome: out.status === 'not_linked' ? 'denied' : out.status === 'done' ? 'allowed' : out.status,
      userId: out.userId ?? null, method: 'oidc', provider: p.name, ip: opts.ip ?? null });
    const { userId, ...rest } = out;
    return Object.freeze(rest);
  }

  /**
   * @param {{ provider: string, query: URLSearchParams|Record<string, string>, bundle: string|null,
   *   principal?: object, ip?: string, userAgent?: string }} input
   * @returns {Promise<{ status: 'done'|'mfa_setup', made: object } | { status: 'mfa', mfaToken: string, methods: string[] }
   *   | { status: 'linked' } | { status: 'link_failed', reason: string } | { status: 'not_linked' } | { status: 'failed' }>}
   */
  async function finish({ provider, query, bundle, principal, ip, userAgent }) {
    const p = providerOf(provider);
    await limited(ip);
    const b = readBundle(bundle, p.name);
    const claims = b ? await claimsOf(p, query, b) : null;
    if (!claims) return Object.freeze({ status: 'failed' });
    return b.i === 'link' ? link(p, claims, b, principal, ip) : signIn(p, claims, { ip, userAgent });
  }

  /** @param {string} userId @returns {Promise<{ provider: string, email: string|null, linkedAt: string }[]>} */
  const identities = (userId) => auth(async (q) => {
    const { rows } = await q.query(`select provider, email::text as email, linked_at from app.oidc_identities
      where user_id = $1 order by provider`, [userId]);
    return Object.freeze(rows.map((r) => Object.freeze({ provider: r.provider, email: r.email, linkedAt: new Date(r.linked_at).toISOString() })));
  });

  /** @returns {Promise<boolean>} whether an identity was removed */
  const unlink = async (userId, provider) => {
    const { rowCount } = await auth((q) => q.query('delete from app.oidc_identities where user_id = $1 and provider = $2', [userId, provider]));
    if (rowCount > 0) await audit.write({ action: 'auth.sso_unlinked', userId, provider });
    return rowCount > 0;
  };

  /**
   * security.sso for this person: { required: true, providers } when an org of theirs enforces it. Never
   * while no provider is set up: a password is then the only way in, so requiring SSO would lock them out.
   */
  const ssoRequiredFor = async (userId) => (config.enabled.length === 0 ? Object.freeze({ required: false }) : auth(async (q) => {
    const { rows: [row] } = await q.query(`select exists (
        select 1 from app.memberships m join app.orgs o on o.id = m.org_id
        where m.user_id = $1 and m.status = 'active' and o.status = 'active' and (o.security->>'sso') = 'true'
          and coalesce((select s.enabled from app.platform_switches s where s.feature_key = 'security.sso'), true)
          and coalesce(
            (select ov.enabled from app.org_feature_overrides ov where ov.org_id = o.id and ov.feature_key = 'security.sso'
               and (ov.expires_at is null or ov.expires_at > now())),
            (select pf.enabled from app.plan_features pf where pf.plan_key = o.plan_key and pf.feature_key = 'security.sso'),
            false)) as required`, [userId]);
    return row.required ? Object.freeze({ required: true, providers: config.enabled }) : Object.freeze({ required: false });
  }));

  return Object.freeze({ enabled: config.enabled, start, finish, identities, unlink, ssoRequiredFor });
}
