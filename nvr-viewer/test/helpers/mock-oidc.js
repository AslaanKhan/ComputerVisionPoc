// An identity provider in memory, for the OIDC tests: discovery, JWKS and the token endpoint answered
// through openid-client's customFetch (no sockets). authorize() plays the browser at the provider: it
// checks the authorization request and returns the code the provider would send back.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/**
 * @param {{ issuer: string, clientId: string, clientSecret: string }} options
 */
export function createMockIdp({ issuer, clientId, clientSecret }) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  const codes = new Map();
  const seen = { tokenRequests: 0 };
  const meta = {
    issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`,
    response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'],
    code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
  };

  const idToken = (claims, nonce) => {
    const now = Math.floor(Date.now() / 1000);
    const head = b64u(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' }));
    const body = b64u(JSON.stringify({ iss: issuer, aud: clientId, iat: now, exp: now + 300, nonce, ...claims }));
    return `${head}.${body}.${b64u(sign('sha256', Buffer.from(`${head}.${body}`), privateKey))}`;
  };

  async function token(options) {
    seen.tokenRequests += 1;
    const auth = new Headers(options.headers).get('authorization') ?? '';
    const basic = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64')}`;
    const form = new URLSearchParams(String(options.body));
    const posted = form.get('client_id') === clientId && form.get('client_secret') === clientSecret;
    if (auth !== basic && !posted) return json(401, { error: 'invalid_client' });
    const grant = codes.get(form.get('code'));
    codes.delete(form.get('code'));
    if (!grant || form.get('redirect_uri') !== grant.redirectUri) return json(400, { error: 'invalid_grant' });
    const challenge = b64u(createHash('sha256').update(form.get('code_verifier') ?? '').digest());
    if (challenge !== grant.challenge) return json(400, { error: 'invalid_grant', error_description: 'PKCE' });
    return json(200, { access_token: b64u(randomBytes(16)), token_type: 'Bearer', expires_in: 300, id_token: idToken(grant.claims, grant.nonce) });
  }

  /** @type {(url: string, options?: RequestInit) => Promise<Response>} */
  const fetch = async (url, options = {}) => {
    const u = String(url);
    if (u === `${issuer}/.well-known/openid-configuration`) return json(200, meta);
    if (u === `${issuer}/jwks`) return json(200, { keys: [jwk] });
    if (u === `${issuer}/token` && options.method === 'POST') return token(options);
    return json(404, { error: 'not_found' });
  };

  /**
   * The person approves at the provider: returns the redirect's query (code and state).
   * @param {string} authUrl @param {Record<string, unknown>} claims e.g. { sub, email, email_verified }
   */
  function authorize(authUrl, claims) {
    const u = new URL(authUrl);
    if (`${u.origin}${u.pathname}` !== `${issuer}/authorize`) throw new Error('not this provider');
    if (u.searchParams.get('client_id') !== clientId) throw new Error('wrong client');
    if (u.searchParams.get('code_challenge_method') !== 'S256') throw new Error('no PKCE');
    const code = b64u(randomBytes(16));
    codes.set(code, { claims, nonce: u.searchParams.get('nonce'), challenge: u.searchParams.get('code_challenge'),
      redirectUri: u.searchParams.get('redirect_uri') });
    return new URLSearchParams({ code, state: u.searchParams.get('state') ?? '' });
  }

  return { fetch, authorize, seen, idToken };
}
