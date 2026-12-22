// OIDC sign-in configuration (spec §10.9, T7.4): Google and Microsoft. Off by default. A provider is on
// only when its client id and secret are set AND the app's public URL is a domain name: identity
// providers register redirect addresses by domain, and (like passkeys) nothing here is switched on
// before the app has one. A half-configured provider stops the app at start with a plain message.
//
//   NVR_APP_OIDC_GOOGLE_CLIENT_ID, NVR_APP_OIDC_GOOGLE_CLIENT_SECRET
//   NVR_APP_OIDC_MICROSOFT_CLIENT_ID, NVR_APP_OIDC_MICROSOFT_CLIENT_SECRET, NVR_APP_OIDC_MICROSOFT_TENANT
// Microsoft needs one tenant id (a uuid): "common" / "organizations" accounts carry per-tenant issuers
// and unverified email claims, which this app does not accept.
import { isIP } from 'node:net';
import { checkPublicUrl } from '../email/links.js';

export const OIDC_PROVIDERS = Object.freeze(['google', 'microsoft']);
const TENANT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @typedef {Readonly<{ name: string, issuer: string, clientId: string, clientSecret: string,
 *   redirectUri: string }>} ProviderConfig  clientSecret is not enumerable (never printed or serialised)
 * @typedef {Readonly<{ enabled: readonly string[], providers: Readonly<Record<string, ProviderConfig>>,
 *   publicUrl: string|null, reason: 'not_configured'|'no_domain'|null }>} OidcConfig
 */

/** Is the public URL's host a domain name (not an IP address or localhost)? */
function hasDomain(publicUrl) {
  if (!publicUrl) return false;
  const host = new URL(publicUrl).hostname.replace(/^\[|\]$/g, '');
  return !isIP(host) && host !== 'localhost' && host.includes('.');
}

function pair(env, prefix) {
  const id = (env[`${prefix}_CLIENT_ID`] ?? '').trim();
  const secret = (env[`${prefix}_CLIENT_SECRET`] ?? '').trim();
  if (!id && !secret) return null;
  if (!id) throw new Error(`${prefix}_CLIENT_ID is missing: set it, or remove ${prefix}_CLIENT_SECRET.`);
  if (!secret) throw new Error(`${prefix}_CLIENT_SECRET is missing: set it, or remove ${prefix}_CLIENT_ID.`);
  return { id, secret };
}

function provider(name, issuer, { id, secret }, base) {
  const p = { name, issuer, clientId: id, redirectUri: `${base}/api/auth/oidc/${name}/callback` };
  Object.defineProperty(p, 'clientSecret', { value: secret, enumerable: false });
  return Object.freeze(p);
}

/**
 * @param {Record<string, string|undefined>} env
 * @param {string|undefined} rawPublicUrl NVR_APP_PUBLIC_URL
 * @returns {OidcConfig}
 */
export function readOidcConfig(env, rawPublicUrl) {
  const google = pair(env, 'NVR_APP_OIDC_GOOGLE');
  const microsoft = pair(env, 'NVR_APP_OIDC_MICROSOFT');
  const tenant = (env.NVR_APP_OIDC_MICROSOFT_TENANT ?? '').trim();
  if (microsoft && !tenant) throw new Error('NVR_APP_OIDC_MICROSOFT_TENANT is missing: set your Microsoft Entra tenant id.');
  if (microsoft && !TENANT_RE.test(tenant)) throw new Error('NVR_APP_OIDC_MICROSOFT_TENANT must be a tenant id (a uuid), not "common" or a name.');
  const publicUrl = rawPublicUrl ? checkPublicUrl(rawPublicUrl) : null;
  const off = (reason) => Object.freeze({ enabled: Object.freeze([]), providers: Object.freeze({}), publicUrl, reason });
  if (!google && !microsoft) return off('not_configured');
  if (!hasDomain(publicUrl)) return off('no_domain');
  const providers = {
    ...(google ? { google: provider('google', 'https://accounts.google.com', google, publicUrl) } : {}),
    ...(microsoft ? { microsoft: provider('microsoft', `https://login.microsoftonline.com/${tenant}/v2.0`, microsoft, publicUrl) } : {}),
  };
  return Object.freeze({ enabled: Object.freeze(Object.keys(providers)), providers: Object.freeze(providers), publicUrl, reason: null });
}
