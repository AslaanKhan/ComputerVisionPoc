// Guest link routes (spec §9.8, §12.3, T6.6). The service is src/tenancy/share-links.js.
//   GET    /api/orgs/:org/share-links      -> [link]                       (shareLinks.manage)
//   POST   /api/orgs/:org/share-links {resource: {type, id}, permissions, validUntil, validFrom?, password?,
//          maxUses?, ipAllow?, playbackFrom?, playbackTo?, label?} -> 201 {id, url} (the URL is shown once)
//   DELETE /api/orgs/:org/share-links/:id  -> 204                          (its guests end at once)
//   GET    /s/:token   public: opens the link (guest cookie, 302 to #/guest), or the password page
//   POST   /s/:token {password} public: -> {next} + the guest cookie; 401 BAD_PASSWORD
// The guest cookie is its own (…nvr_guest), next to the session cookie: a guest link never signs a user
// out. guestSource() is the principal source context.js takes (auth.sources); it gives way to a user
// session cookie, so a signed-in user who opens a link in the same browser stays themselves.
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { ok, fail } from './http-utils.js';
import { PUBLIC } from './access-constants.js';
import { ORG } from './resolvers.js';
import { noContent, parseBody, userAgentOf } from './auth-http.js';
import { actorOf, orgRoute, sendTenancyError } from './tenancy-route-kit.js';
import { readToken, setCookies } from '../identity/cookies.js';
import { checkPublicUrl } from '../identity/email/links.js';
import { TenancyError } from '../tenancy/errors.js';

const MANAGE = Object.freeze({ perm: 'shareLinks.manage', resource: ORG });
const LIST = /^\/api\/orgs\/(?<org>[^/]+)\/share-links$/;
const ONE = /^\/api\/orgs\/(?<org>[^/]+)\/share-links\/(?<id>[^/]+)$/;
const OPEN = /^\/s\/(?<token>[^/?]+)$/;
const Create = z.object({}).passthrough();
const Password = z.object({ password: z.string().min(1).max(128) }).strict();

/**
 * The guest cookie for the app's cookie settings (src/identity/cookies.js): the session cookie's name
 * with nvr_guest for nvr_sid, the same attributes.
 * @param {import('../identity/cookies.js').CookieSettings} settings
 */
export function createGuestCookies(settings) {
  const name = settings.names.session.replace('nvr_sid', 'nvr_guest');
  const cookie = (value, maxAge) => [`${name}=${value}`, 'Path=/', `Max-Age=${Math.max(0, Math.floor(maxAge))}`,
    'HttpOnly', 'SameSite=Lax', ...(settings.secure ? ['Secure'] : [])].join('; ');
  return Object.freeze({
    name,
    /** @param {string} token @param {number} maxAgeSeconds */
    set: (token, maxAgeSeconds) => cookie(token, maxAgeSeconds),
    clear: () => cookie('', 0),
    /** @param {import('node:http').IncomingMessage} req */
    token: (req) => readToken(req, name),
  });
}

/**
 * The guest principal source for context.js (spec §9.1): a guest cookie with a live guest session, and
 * no user session cookie.
 * @param {{ shareLinks: { guestFor: (token: string|null) => Promise<object|null> },
 *   guestCookies: ReturnType<typeof createGuestCookies>,
 *   sessionCookies: { sessionToken: (req: import('node:http').IncomingMessage) => string|null } }} deps
 * @returns {(req: import('node:http').IncomingMessage) => Promise<object|null>}
 */
export function guestSource({ shareLinks, guestCookies, sessionCookies }) {
  return async (req) => {
    if (sessionCookies.sessionToken(req)) return null;
    const token = guestCookies.token(req);
    return token ? shareLinks.guestFor(token) : null;
  };
}

const PAGE_TEXT = Object.freeze({
  TOKEN_INVALID: 'This link has expired or was withdrawn. Ask the person who sent it for a new one.',
  IP_NOT_ALLOWED: 'This link cannot be opened from your network.',
  RATE_LIMITED: 'Too many tries. Wait a minute, then open the link again.',
});

/** A small page of our own, with a strict CSP; only its nonce'd script and style run. */
function sendPage(res, status, { title, body, script = '' }, extraHeaders = {}) {
  const nonce = randomBytes(16).toString('base64');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style nonce="${nonce}">body{font-family:system-ui,sans-serif;max-width:26rem;margin:4rem auto;padding:0 1rem;color:#1b1f24}
input,button{font:inherit;padding:.5rem;width:100%;box-sizing:border-box;margin:.25rem 0}p.e{color:#b42318}</style>
</head><body>${body}${script ? `<script nonce="${nonce}">${script}</script>` : ''}</body></html>`;
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`,
    ...extraHeaders,
  });
  res.end(html);
}

// The password form posts JSON to this same address (the request guard accepts only JSON bodies).
const PASSWORD_SCRIPT = `const f=document.getElementById('f'),m=document.getElementById('m');
f.addEventListener('submit',async(e)=>{e.preventDefault();m.textContent='';
const r=await fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json'},credentials:'same-origin',
body:JSON.stringify({password:f.elements.password.value})});const j=await r.json().catch(()=>({}));
if(r.ok&&j.data&&j.data.next){location.replace(j.data.next);return;}m.textContent=j.error||'That did not work. Try again.';});`;

const PASSWORD_PAGE = Object.freeze({
  title: 'Shared video',
  body: `<h1>Shared video</h1><p>This link is protected by a password.</p>
<form id="f"><label for="p">Password</label><input id="p" name="password" type="password" autocomplete="off" required autofocus>
<button type="submit">Open</button></form><p class="e" id="m" role="alert"></p>`,
  script: PASSWORD_SCRIPT,
});

/** The page for a refusal; rethrows anything that is not a TenancyError. */
function sendRefusalPage(res, err) {
  if (!(err instanceof TenancyError) || !PAGE_TEXT[err.code]) throw err;
  const headers = err.code === 'RATE_LIMITED' ? { 'Retry-After': String(Math.max(1, Math.ceil(err.details?.retryAfter ?? 60))) } : {};
  return sendPage(res, err.status, { title: 'Shared video', body: `<h1>Shared video</h1><p>${PAGE_TEXT[err.code]}</p>` }, headers);
}

/**
 * @param {{
 *   shareLinks: ReturnType<typeof import('../tenancy/share-links.js').createShareLinks>,
 *   guestCookies: ReturnType<typeof createGuestCookies>,
 *   publicUrl: string, now?: () => number,
 * }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function shareRoutes({ shareLinks, guestCookies, publicUrl, now = Date.now }) {
  const guestPage = `${checkPublicUrl(publicUrl)}/#/guest`;
  const cookieFor = (made) => guestCookies.set(made.token, (made.expiresAt - now()) / 1000);
  const openArgs = (req, params, context) => ({ token: params.token, ip: context.ip, userAgent: userAgentOf(req) });

  const openPage = async ({ req, res, params, context }) => {
    let made;
    try {
      made = await shareLinks.open(openArgs(req, params, context));
    } catch (err) {
      return sendRefusalPage(res, err);
    }
    if (made.status === 'password') return sendPage(res, 200, PASSWORD_PAGE);
    setCookies(res, cookieFor(made));
    res.writeHead(302, { Location: guestPage, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    return res.end();
  };

  const openWithPassword = async ({ req, res, params, context }) => {
    const body = await parseBody(req, res, Password);
    if (!body) return undefined;
    try {
      const made = await shareLinks.open({ ...openArgs(req, params, context), password: body.password });
      if (made.status !== 'done') return fail(res, 401, 'Type the password.', { code: 'BAD_PASSWORD' });
      setCookies(res, cookieFor(made));
      return ok(res, { next: guestPage });
    } catch (err) {
      return sendTenancyError(res, err);
    }
  };

  return [
    { method: 'GET', pattern: LIST, access: MANAGE,
      handler: orgRoute(async ({ res, context }) => ok(res, await shareLinks.list(actorOf(context)))) },
    { method: 'POST', pattern: LIST, access: MANAGE,
      handler: orgRoute(async ({ req, res, context }) => {
        const body = await parseBody(req, res, Create);
        if (!body) return undefined;
        return ok(res, await shareLinks.create(actorOf(context), body), 201);
      }) },
    { method: 'DELETE', pattern: ONE, access: MANAGE,
      handler: orgRoute(async ({ res, params, context }) => {
        await shareLinks.revoke(actorOf(context), params.id);
        return noContent(res);
      }) },
    { method: 'GET', pattern: OPEN, access: PUBLIC, handler: openPage },
    { method: 'POST', pattern: OPEN, access: PUBLIC, handler: openWithPassword },
  ];
}
