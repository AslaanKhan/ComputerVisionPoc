// OIDC routes (spec §10.9, T7.4). The service is src/identity/oidc/oidc.js; off unless configured.
//   GET    /api/auth/oidc                          -> {providers: ['google', …]} (empty when off)
//   GET    /api/auth/oidc/:provider/start?intent=sign-in|link -> 302 to the provider + the round-trip cookie
//          (409 OIDC_NOT_SET_UP when that provider is off; link needs a recent sign-in: 401)
//   GET    /api/auth/oidc/:provider/callback       -> 302 to a page of the app:
//          #/ (signed in), #/sign-in?sso=mfa&methods=totp,recovery,passkey | mfa_setup | not_linked | failed | rate_limited | not_set_up,
//          #/account?sso=linked | link_failed&reason=email_unverified|email_mismatch|taken|already_linked|step_up|not_signed_in
//   GET    /api/me/oidc                            -> {items: [{provider, email, linkedAt}]}
//   DELETE /api/me/oidc/:provider                  -> 204 (step-up)
// The round-trip cookie (…nvr_oidc: state, nonce, PKCE verifier) lives 10 minutes and is SameSite=Lax so
// the provider's redirect back (a top-level GET) carries it.
import { ok, fail } from './http-utils.js';
import { PUBLIC, SIGNED_IN_SELF } from './access-constants.js';
import { noContent, userAgentOf } from './auth-http.js';
import { startSession, endPresentedSession } from './auth-routes.js';
import { userOr401 } from './auth-route-kit.js';
import { namedCookie } from './extra-cookies.js';
import { setCookies } from '../identity/cookies.js';
import { checkPublicUrl } from '../identity/email/links.js';
import { OidcError } from '../identity/oidc/oidc.js';

const ROUND_TRIP_SECONDS = 600;
const PROVIDER = '(?<provider>[a-z]{1,20})';
const START = new RegExp(`^\\/api\\/auth\\/oidc\\/${PROVIDER}\\/start$`);
const CALLBACK = new RegExp(`^\\/api\\/auth\\/oidc\\/${PROVIDER}\\/callback$`);
const MINE = new RegExp(`^\\/api\\/me\\/oidc\\/${PROVIDER}$`);

/** Answers an OidcError as JSON; rethrows anything else. */
function sendOidcError(res, err) {
  if (!(err instanceof OidcError)) throw err;
  if (err.retryAfter) res.setHeader('Retry-After', String(Math.max(1, Math.ceil(err.retryAfter))));
  return fail(res, err.status, err.message, { code: err.code });
}

/** The sso reason the sign-in page shows for a refusal the callback throws. */
const CALLBACK_REASON = Object.freeze({ RATE_LIMITED: 'rate_limited', OIDC_NOT_SET_UP: 'not_set_up' });

/** The account's second-step methods for the sign-in page ("totp,recovery,passkey"), known words only. */
const MFA_METHODS = new Set(['totp', 'recovery', 'passkey']);
const methodsParam = (methods) => (Array.isArray(methods) ? methods : []).filter((m) => MFA_METHODS.has(m)).join(',');

const redirect = (res, location, ...cookieValues) => {
  if (cookieValues.length > 0) setCookies(res, ...cookieValues);
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  res.end();
};

/**
 * @param {{
 *   oidc: ReturnType<typeof import('../identity/oidc/oidc.js').createOidc>,
 *   sessions: ReturnType<typeof import('../identity/sessions.js').createSessions>,
 *   cookies: ReturnType<typeof import('../identity/cookies.js').createCookieJar>,
 *   cookieSettings: import('../identity/cookies.js').CookieSettings,
 *   publicUrl: string, now?: () => number,
 * }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function authOidcRoutes(deps) {
  const { oidc, cookies, now = Date.now } = deps;
  const trip = namedCookie(deps.cookieSettings, 'nvr_oidc');
  const app = checkPublicUrl(deps.publicUrl);
  const page = (hash) => `${app}/#/${hash}`;

  const start = async ({ res, params, url, context }) => {
    try {
      const intent = url.searchParams.get('intent') ?? 'sign-in';
      const { url: to, bundle } = await oidc.start({ provider: params.provider, intent, principal: context.principal, ip: context.ip });
      return redirect(res, to, trip.set(bundle, ROUND_TRIP_SECONDS));
    } catch (err) {
      return sendOidcError(res, err);
    }
  };

  /** Where the callback lands, and the cookies it sets. */
  async function land(req, res, out) {
    const clear = trip.clear();
    switch (out.status) {
      case 'done':
      case 'mfa_setup':
        await endPresentedSession(req, deps, 'signed_in_again');
        startSession(res, cookies, out.made, now());
        return redirect(res, page(out.status === 'done' ? '' : 'sign-in?sso=mfa_setup'), clear);
      case 'mfa':
        await endPresentedSession(req, deps, 'signed_in_again');
        return redirect(res, page(`sign-in?sso=mfa&methods=${methodsParam(out.methods)}`), clear, cookies.mfa(out.mfaToken), cookies.clearSession());
      case 'linked': return redirect(res, page('account?sso=linked'), clear);
      case 'link_failed': return redirect(res, page(`account?sso=link_failed&reason=${encodeURIComponent(out.reason)}`), clear);
      case 'not_linked': return redirect(res, page('sign-in?sso=not_linked'), clear);
      default: return redirect(res, page('sign-in?sso=failed'), clear);
    }
  }

  const callback = async ({ req, res, params, url, context }) => {
    let out;
    try {
      out = await oidc.finish({ provider: params.provider, query: url.searchParams, bundle: trip.raw(req),
        principal: context.principal, ip: context.ip, userAgent: userAgentOf(req) });
    } catch (err) {
      // The browser came here from the provider: any refusal is a page of the app with the reason, not JSON.
      if (!(err instanceof OidcError)) throw err;
      return redirect(res, page(`sign-in?sso=${CALLBACK_REASON[err.code] ?? 'failed'}`), trip.clear());
    }
    return land(req, res, out);
  };

  return [
    { method: 'GET', pattern: /^\/api\/auth\/oidc$/, access: PUBLIC, handler: async ({ res }) => ok(res, { providers: [...oidc.enabled] }) },
    { method: 'GET', pattern: START, access: PUBLIC, handler: start },
    { method: 'GET', pattern: CALLBACK, access: PUBLIC, handler: callback },
    { method: 'GET', pattern: /^\/api\/me\/oidc$/, access: SIGNED_IN_SELF,
      handler: async ({ res, context }) => {
        const userId = userOr401(context, res);
        return userId ? ok(res, { items: await oidc.identities(userId) }) : undefined;
      } },
    { method: 'DELETE', pattern: MINE, access: { ...SIGNED_IN_SELF, selfAudit: true }, // oidc.unlink writes auth.sso_unlinked
      handler: async ({ res, params, context }) => {
        const userId = userOr401(context, res, { fresh: true });
        if (!userId) return undefined;
        if (!(await oidc.unlink(userId, params.provider))) return fail(res, 404, 'Not found.', { code: 'NOT_FOUND' });
        return noContent(res);
      } },
  ];
}
