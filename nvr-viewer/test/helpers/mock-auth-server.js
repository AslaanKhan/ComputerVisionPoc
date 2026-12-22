// A stand-in for the identity API (user-management spec §12.1), for UI tests only. It never ships:
// nothing under public/ imports it. Answers use the app's envelope { success, data, error, code }.
// Valid second-factor code: GOOD_CODE. Recovery codes: RECOVERY_CODES. Passkeys: off unless asked.

export const GOOD_CODE = '123456';
export const RECOVERY_CODES = Object.freeze(['aaaa-bbbb-cccc', 'dddd-eeee-ffff']);
export const TOKENS = Object.freeze({ reset: 'reset_token_0123456789abc', setup: 'setup_token_0123456789abc', verify: 'verify_token_0123456789ab' });
const TOTP_URI = 'otpauth://totp/NVR%20Viewer:ana%40example.com?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=NVR%20Viewer';

const ok = (data, status = 200) => ({ status, body: { success: true, data } });
const fail = (status, code, error, headers = {}) => ({ status, body: { success: false, data: null, error, code }, headers });
/** 400 VALIDATION with details.issues, as src/web/auth-route-kit.js and parseBody answer (§12.9). */
const invalid = (issues) => ({ status: 400, body: { success: false, data: null, error: issues[0].message, code: 'VALIDATION', details: { issues } }, headers: {} });
/** The weak password the mock refuses, and the words the server gives for it (WEAK_TEXT.common). */
const WEAK = 'password password';
const weak = (path) => invalid([{ path, message: 'That password is too common. Choose another.' }]);

/**
 * @param {{ users?: object[], passkeys?: boolean, capabilities?: object|null, signedIn?: string|null, stepUpFresh?: boolean, lockedFor?: number,
 *   invites?: Record<string, { org: { id: string, name: string }, invitedBy: { name: string }, email: string,
 *   role: { id: string, name: string }, expiresAt: string, requireMfa?: boolean }>,
 *   oidc?: string[], linked?: { provider: string, email: string, linkedAt: string }[] }} [opts]
 *   oidc: the providers GET /api/auth/oidc names (none: the server has no Google / Microsoft sign-in);
 *   linked: the signed-in user's linked sign-ins (GET /api/me/oidc, auth-oidc-routes.js)
 *   users: { email, password, displayName, totp?: boolean, requireMfaSetup?: boolean }
 */
export function createMockAuthServer(opts = {}) {
  const state = {
    users: (opts.users ?? [{ email: 'ana@example.com', password: 'correct horse battery', displayName: 'Ana', totp: true }])
      .map((u) => ({ ...u })),
    signedIn: opts.signedIn ?? null, // the email of the signed-in user
    pending: null, // { email, kind: 'mfa'|'mfa_setup' }
    stepUpFresh: opts.stepUpFresh ?? false,
    lockedFor: opts.lockedFor ?? 0,
    totpPending: false,
    sessions: [
      { id: 's1', current: true, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0', ip: '203.0.113.5', lastSeenAt: '2026-12-22T10:00:00Z', createdAt: '2026-12-20T09:00:00Z' },
      { id: 's2', current: false, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1', ip: '198.51.100.7', lastSeenAt: '2026-12-21T18:30:00Z', createdAt: '2026-12-01T08:00:00Z' },
    ],
    passkeyList: [],
    // Invitations by token (§12.9): accepted ones are gone.
    invites: { ...(opts.invites ?? {}) },
    joined: [],
    linked: [...(opts.linked ?? [])],
  };
  const log = [];
  const NO_PASSKEYS = fail(409, 'PASSKEYS_UNAVAILABLE', 'Passkeys are not available on this server yet.');
  const user = (email) => state.users.find((u) => u.email === String(email ?? '').toLowerCase());
  const me = () => user(state.signedIn);
  const meDoc = (u) => ({
    user: { id: `u-${u.email}`, email: u.email, displayName: u.displayName, timezone: u.timezone ?? 'Asia/Kolkata', mfa: { totp: Boolean(u.totp), passkeys: state.passkeyList.length } },
    orgs: [{ id: 'o1', name: 'MoreYeahs', kind: 'platform', role: 'Owner', isActive: true }],
  });
  const needSession = () => (me() ? null : fail(401, 'UNAUTHENTICATED', 'Sign in to continue.'));
  const needStepUp = () => needSession() ?? (state.stepUpFresh ? null : fail(401, 'STEP_UP_REQUIRED', 'Confirm it\'s you to continue.'));
  const finish = (email) => { state.signedIn = email; state.pending = null; return ok({ next: 'done' }); };

  const routes = {
    // The real answer always carries `capabilities` (§8.5); null where the user reaches no org's document.
    'GET api/me': () => needSession() ?? ok({ ...meDoc(me()), capabilities: opts.capabilities ?? null }),
    'GET api/auth/methods': () => ok({ passkeys: Boolean(opts.passkeys), oidc: [] }),
    'POST api/auth/sign-in': ({ email, password }) => {
      if (state.lockedFor) return fail(429, 'RATE_LIMITED', 'Too many tries.', { 'Retry-After': String(state.lockedFor) });
      const u = user(email);
      if (!u || u.password !== password) return fail(401, 'INVALID_CREDENTIALS', 'That email and password don\'t match.');
      if (u.requireMfaSetup) { state.pending = { email: u.email, kind: 'mfa_setup' }; return ok({ next: 'mfa_setup' }); }
      if (u.totp) {
        state.pending = { email: u.email, kind: 'mfa' };
        return ok({ next: 'mfa', methods: ['totp', 'recovery', ...(opts.passkeys ? ['passkey'] : [])] });
      }
      return finish(u.email);
    },
    'POST api/auth/mfa': (body) => {
      if (state.pending?.kind !== 'mfa') return fail(401, 'MFA_EXPIRED', 'Sign in again.');
      if (body.code === GOOD_CODE || RECOVERY_CODES.includes(body.recoveryCode) || body.webauthn) return finish(state.pending.email);
      if (body.recoveryCode !== undefined) return fail(401, 'INVALID_RECOVERY_CODE', 'That recovery code didn\'t work. Each code works once.');
      return fail(401, 'INVALID_CODE', 'That code didn\'t work.');
    },
    // Without a domain the server answers 409 PASSKEYS_UNAVAILABLE (auth-passkey-routes.js).
    'POST api/auth/passkey/options': () => (opts.passkeys ? ok({ challenge: 'Y2hhbGxlbmdl', rpId: 'nvr.example.com', allowCredentials: [], userVerification: 'required' }) : NO_PASSKEYS),
    'POST api/auth/passkey/verify': () => (opts.passkeys ? finish(state.users[0].email) : NO_PASSKEYS),
    // {password, code?} or {webauthn} (step-up-routes.js): a passkey that does not verify is INVALID_CREDENTIALS too.
    'POST api/auth/step-up': ({ password, code, webauthn }) => {
      const u = me();
      if (!u) return fail(401, 'UNAUTHENTICATED', 'Sign in to continue.');
      const passed = webauthn !== undefined ? Boolean(opts.passkeys && webauthn?.id) : u.password === password && (!u.totp || code === GOOD_CODE);
      if (!passed) return fail(401, 'INVALID_CREDENTIALS', 'That didn\'t match. Check your password and code, then try again.');
      state.stepUpFresh = true;
      return ok({ authAt: '2026-12-22T10:05:00Z' });
    },
    'POST api/auth/forgot': () => ok({ sent: true }, 202),
    'POST api/auth/reset': ({ token, password }) => {
      if (token !== TOKENS.reset) return fail(400, 'TOKEN_INVALID', 'This link has expired or was already used.');
      if (password === WEAK) return weak('password');
      state.users[0].password = password;
      return ok({});
    },
    'POST api/auth/verify-email': ({ token }) => (token === TOKENS.verify ? ok({ verified: true }) : fail(400, 'TOKEN_INVALID', 'This link has expired or was already used.')),
    'POST api/auth/sign-out': () => { state.signedIn = null; return { status: 204, body: null }; },
    [`POST api/setup/${TOKENS.setup}`]: ({ password, displayName }) => {
      if (password === WEAK) return weak('password');
      state.users.push({ email: 'boss@example.com', password, displayName, totp: false });
      state.pending = { email: 'boss@example.com', kind: 'mfa_setup' };
      return ok({ next: 'mfa_setup' });
    },
    'PATCH api/me': (patch) => { const u = me(); if (!u) return needSession(); Object.assign(u, patch); return ok(meDoc(u).user); },
    'POST api/me/password': ({ current, next }) => {
      const u = me(); if (!u) return needSession();
      if (u.password !== current) return fail(400, 'INVALID_CREDENTIALS', 'Your current password isn\'t right.');
      if (next === WEAK) return weak('next');
      u.password = next; return ok({});
    },
    'POST api/me/email': () => needStepUp() ?? ok({ sent: true }, 202),
    'GET api/me/sessions': () => needSession() ?? ok({ items: state.sessions, nextCursor: null }),
    'POST api/me/sessions/revoke-all': () => { state.sessions = state.sessions.filter((s) => s.current); return needSession() ?? ok({ revoked: true }); },
    'POST api/me/mfa/totp': () => {
      const pendingSetup = state.pending?.kind === 'mfa_setup';
      if (!pendingSetup) { const no = needStepUp(); if (no) return no; }
      state.totpPending = true;
      return ok({ uri: TOTP_URI, secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP' });
    },
    'POST api/me/mfa/totp/confirm': ({ code }) => {
      if (!state.totpPending) return fail(409, 'NO_SETUP', 'Start again.');
      if (code !== GOOD_CODE) return fail(401, 'INVALID_CODE', 'That code didn\'t work. Check your authenticator app and try again.');
      const email = state.pending?.email ?? state.signedIn;
      user(email).totp = true;
      if (state.pending?.kind === 'mfa_setup') finish(email);
      return ok({ recoveryCodes: [...RECOVERY_CODES] });
    },
    'DELETE api/me/mfa/totp': () => { const no = needStepUp(); if (no) return no; me().totp = false; return ok({ removed: true }); },
    'POST api/me/recovery-codes': () => needStepUp() ?? ok({ recoveryCodes: ['gggg-hhhh-iiii'] }),
    'GET api/me/passkeys': () => needSession() ?? ok({ items: state.passkeyList }),
    'GET api/auth/oidc': () => ok({ providers: [...(opts.oidc ?? [])] }),
    'GET api/me/oidc': () => needSession() ?? ok({ items: state.linked }),
    'POST api/me/passkeys/options': () => needStepUp() ?? (opts.passkeys ? null : NO_PASSKEYS) ?? ok({ challenge: 'AQID', rp: { name: 'NVR Viewer', id: 'nvr.example.com' }, user: { id: 'AQIDBA', name: state.signedIn, displayName: 'Ana' }, pubKeyCredParams: [] }),
    'POST api/me/passkeys': ({ webauthn, name }) => {
      const no = needStepUp() ?? (opts.passkeys ? null : NO_PASSKEYS); if (no) return no;
      if (!webauthn?.id) return fail(400, 'VALIDATION', 'No passkey.');
      const key = { id: `pk${state.passkeyList.length + 1}`, name, createdAt: '2026-12-22T10:00:00Z', lastUsedAt: null };
      state.passkeyList = [...state.passkeyList, key];
      return ok(key, 201);
    },
  };
  const inviteRoute = (method, path, body) => {
    const m = /^api\/invitations\/([^/]+)(\/accept)?$/.exec(path);
    if (!m) return null;
    const inv = state.invites[decodeURIComponent(m[1])];
    if (!inv) return fail(404, 'TOKEN_INVALID', 'This invitation has expired or was already used.');
    if (method === 'GET' && !m[2]) return ok({ ...inv, accountExists: Boolean(user(inv.email)) });
    if (method !== 'POST' || !m[2]) return null;
    const current = me();
    if (current) {
      if (current.email !== inv.email.toLowerCase()) return fail(403, 'EMAIL_MISMATCH', 'This invitation is for another email address.');
    } else {
      if (user(inv.email)) return fail(409, 'ACCOUNT_EXISTS', 'There is already an account with this email.');
      // invitations.js: the name first, then the password rules (details.issues at each field).
      if (!String(body.displayName ?? '').trim()) return invalid([{ path: 'displayName', message: 'Type your name.' }]);
      if (String(body.password ?? '').length < 12) return invalid([{ path: 'password', message: 'Use at least 12 characters.' }]);
      if (body.password === WEAK) return weak('password');
      state.users.push({ email: inv.email.toLowerCase(), password: body.password, displayName: body.displayName, totp: false });
      state.signedIn = inv.email.toLowerCase();
      state.stepUpFresh = true; // just signed in, as the server's authAt
    }
    delete state.invites[decodeURIComponent(m[1])];
    const share = inv.kind === 'share'; // a share invitation gives access and joins nothing
    if (!share) state.joined.push(inv.org.id);
    const needsMfa = inv.requireMfa && !me().totp;
    return ok({ orgId: share ? null : inv.org.id, next: needsMfa ? 'mfa_setup' : 'done' });
  };
  const passkeyRoute = (method, path, body) => {
    const id = /^api\/me\/passkeys\/([^/]+)$/.exec(path)?.[1];
    if (!id || !['PATCH', 'DELETE'].includes(method)) return null;
    const no = needStepUp(); if (no) return no;
    if (method === 'DELETE') { state.passkeyList = state.passkeyList.filter((p) => p.id !== id); return { status: 204, body: null }; }
    state.passkeyList = state.passkeyList.map((p) => (p.id === id ? { ...p, name: body.name } : p));
    return ok(state.passkeyList.find((p) => p.id === id));
  };

  // DELETE /api/me/oidc/:provider as auth-oidc-routes.js: a fresh sign-in, 204, or 404 when not linked.
  const unlinkRoute = (method, path) => {
    const provider = /^api\/me\/oidc\/([a-z]{1,20})$/.exec(path)?.[1];
    if (method !== 'DELETE' || !provider) return null;
    const no = needStepUp(); if (no) return no;
    if (!state.linked.some((i) => i.provider === provider)) return fail(404, 'NOT_FOUND', 'Not found.');
    state.linked = state.linked.filter((i) => i.provider !== provider);
    return { status: 204, body: null };
  };

  async function fetchImpl(url, init = {}) {
    const { pathname } = new URL(url, 'http://nvr.test/');
    const path = pathname.replace(/^\//, '');
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : {};
    log.push({ method, path, body });
    // GET /api/setup/:token as src/web/setup-routes.js: {email, name}, or 404 TOKEN_INVALID once used or unknown.
    const setupPeek = (m, p) => {
      if (m !== 'GET' || !p.startsWith('api/setup/')) return null;
      const live = p === `api/setup/${TOKENS.setup}` && !state.users.some((u) => u.email === 'boss@example.com');
      return live ? ok({ email: 'boss@example.com', name: 'Boss Person' })
        : fail(404, 'TOKEN_INVALID', 'This setup link has expired or was already used.');
    };
    const sessionMatch = /^api\/me\/sessions\/([^/]+)$/.exec(path);
    let answer;
    if (method === 'DELETE' && sessionMatch) {
      state.sessions = state.sessions.filter((s) => s.id !== decodeURIComponent(sessionMatch[1]));
      answer = { status: 204, body: null };
    } else {
      const route = routes[`${method} ${path}`];
      answer = inviteRoute(method, path, body) ?? passkeyRoute(method, path, body) ?? unlinkRoute(method, path) ?? setupPeek(method, path)
        ?? (route ? route(body) : fail(404, 'NOT_FOUND', 'Not found.'));
    }
    return new Response(answer.body === null ? null : JSON.stringify(answer.body), {
      status: answer.status, headers: { 'Content-Type': 'application/json', ...(answer.headers ?? {}) },
    });
  }

  return { fetch: fetchImpl, state, log };
}
