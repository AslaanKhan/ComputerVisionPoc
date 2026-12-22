// access.js: anyOf, noImpersonation/noSupport, owner.isOwner, anyCamera and the audit row (spec §9.1, §9.3, §11.3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withAccess } from '../src/web/access.js';
import { PUBLIC, SIGNED_IN } from '../src/web/access-constants.js';

const req = { socket: { remoteAddress: '127.0.0.1' }, headers: { 'user-agent': 'test' } };
const DENIED = Object.freeze({ allow: false, code: 'PERMISSION_DENIED', status: 403 });

function fakeRes() {
  return {
    statusCode: 0, body: null, headersSent: false,
    writeHead(status) { this.statusCode = status; this.headersSent = true; },
    end(text) { if (!this.headersSent) this.writeHead(200); this.body = text ? JSON.parse(text) : null; },
  };
}

async function call(route, params = {}) {
  const res = fakeRes();
  await route.handler({ req, res, params, url: new URL('http://localhost/x') });
  return res;
}

const spyRoute = (access) => {
  const seen = [];
  const route = { method: 'GET', pattern: /^\/x$/, access, handler: async (arg) => { seen.push(arg); arg.res.end(); } };
  return { route, seen };
};

/** A user's contexts: `allowed(perm, ref)` stands in for can(). */
const userContexts = ({ allowed, principal = { kind: 'user', userId: 'u1', sessionId: 's1' }, snap = { org: { id: 'o1' } } }) => ({
  forRequest: () => Object.freeze({
    principal, snap, requestId: 'r1', ip: '127.0.0.1',
    can: (perm, ref) => (allowed(perm, ref) ? { allow: true } : DENIED),
  }),
});

test('anyOf: the first alternative permission that allows wins when the main one is refused', async () => {
  const { route, seen } = spyRoute({ perm: 'platform.orgs.read', anyOf: ['platform.diagnostics'], resource: null });
  const res = await call(withAccess(route, { contexts: userContexts({ allowed: (p) => p === 'platform.diagnostics' }) }));
  assert.equal(seen.length, 1);
  assert.notEqual(res.statusCode, 403);

  const none = spyRoute({ perm: 'platform.orgs.read', anyOf: ['platform.diagnostics'], resource: null });
  const refused = await call(withAccess(none.route, { contexts: userContexts({ allowed: () => false }) }));
  assert.equal(none.seen.length, 0);
  assert.equal(refused.statusCode, 403);
});

test('anyOf names must be real permissions', () => {
  const { route } = spyRoute({ perm: 'exports.read', anyOf: ['no.such'], resource: null });
  assert.throws(() => withAccess(route, { contexts: userContexts({ allowed: () => true }) }), /unknown permission/);
});

test('noImpersonation refuses an impersonating support session, and lets staff viewing as themselves through', async () => {
  const access = { ...SIGNED_IN, noImpersonation: true };
  const impersonating = { kind: 'user', userId: 'u1', support: { id: 'ss1', mode: 'impersonate' } };
  const { route, seen } = spyRoute(access);
  const res = await call(withAccess(route, { contexts: userContexts({ allowed: () => true, principal: impersonating }) }));
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'PERMISSION_DENIED');
  assert.equal(seen.length, 0);

  const viewing = { kind: 'user', userId: 'u1', support: { id: 'ss1', mode: 'read' } };
  const other = spyRoute(access);
  await call(withAccess(other.route, { contexts: userContexts({ allowed: () => true, principal: viewing }) }));
  assert.equal(other.seen.length, 1);
});

test('noSupport refuses any support session; a PUBLIC route can carry the flag too', async () => {
  const viewing = { kind: 'user', userId: 'u1', support: { id: 'ss1', mode: 'read' } };
  for (const access of [{ ...SIGNED_IN, noSupport: true }, { ...PUBLIC, noImpersonation: true, noSupport: true }]) {
    const { route, seen } = spyRoute(access);
    const res = await call(withAccess(route, { contexts: userContexts({ allowed: () => true, principal: viewing }) }));
    assert.equal(res.statusCode, 403, JSON.stringify(access));
    assert.equal(seen.length, 0);
  }
});

test('owner.isOwner: the maker of the row needs no manage permission; anyone else does', async () => {
  const owner = { orPerm: 'exports.manage', isOwner: ({ context }) => context.principal.userId === 'u1' };
  const allowed = (p) => p === 'exports.read';
  const mine = spyRoute({ perm: 'exports.read', resource: () => null, owner });
  await call(withAccess(mine.route, { contexts: userContexts({ allowed }) }));
  assert.equal(mine.seen.length, 1);

  const theirs = spyRoute({ perm: 'exports.read', resource: () => null, owner });
  const res = await call(withAccess(theirs.route, { contexts: userContexts({ allowed, principal: { kind: 'user', userId: 'u2' } }) }));
  assert.equal(res.statusCode, 403);
  assert.equal(theirs.seen.length, 0);
});

test('anyCamera: refused on the recorder, allowed when one camera under it allows', async () => {
  const tree = {
    recorders: [{ id: 'R1', publicId: 'ab12cd34' }, { id: 'R2', publicId: 'ffffffff' }],
    cameras: [{ id: 'C1', recorderId: 'R1', cameraNo: 1 }, { id: 'C2', recorderId: 'R1', cameraNo: 2 }, { id: 'C9', recorderId: 'R2', cameraNo: 1 }],
  };
  const snap = { org: { id: 'o1' }, tree };
  const allowed = (perm, ref) => perm === 'talk.use' && ref?.type === 'camera' && ref.cameraId === 'C2';
  const ref = (recorderId) => () => ({ type: 'recorder', orgId: 'o1', recorderId });

  const ok = spyRoute({ perm: 'talk.use', resource: ref('ab12cd34'), anyCamera: true });
  await call(withAccess(ok.route, { contexts: userContexts({ allowed, snap }) }));
  assert.equal(ok.seen.length, 1);

  const other = spyRoute({ perm: 'talk.use', resource: ref('ffffffff'), anyCamera: true });
  assert.equal((await call(withAccess(other.route, { contexts: userContexts({ allowed, snap }) }))).statusCode, 403);

  const flagless = spyRoute({ perm: 'talk.use', resource: ref('ab12cd34') });
  assert.equal((await call(withAccess(flagless.route, { contexts: userContexts({ allowed, snap }) }))).statusCode, 403);

  const org = spyRoute({ perm: 'talk.use', resource: () => ({ type: 'org', orgId: 'o1' }), anyCamera: true });
  await call(withAccess(org.route, { contexts: userContexts({ allowed, snap }) }));
  assert.equal(org.seen.length, 1, 'an org resource looks at every camera');
});

test('a write writes one audit row, a denial too; a read and the legacy principal write none', async () => {
  const rows = [];
  const audit = { write: async (entry) => { rows.push(entry); } };
  const ref = { type: 'recorder', orgId: 'o1', recorderId: 'ab12cd34' };
  const write = spyRoute({ perm: 'recorders.manage', resource: () => ref });
  await call(withAccess(write.route, { contexts: userContexts({ allowed: () => true }), audit }));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, 'recorders.manage');
  assert.equal(rows[0].outcome, 'success');
  assert.equal(rows[0].orgId, 'o1');
  assert.equal(rows[0].resourceType, 'recorder');
  assert.equal(rows[0].resourceId, 'ab12cd34');

  const refused = spyRoute({ perm: 'recorders.manage', resource: () => ref });
  await call(withAccess(refused.route, { contexts: userContexts({ allowed: () => false }), audit }));
  assert.equal(rows.at(-1).outcome, 'denied');

  const read = spyRoute({ perm: 'recorders.read', resource: () => ref });
  await call(withAccess(read.route, { contexts: userContexts({ allowed: () => true }), audit }));
  const legacy = spyRoute({ perm: 'recorders.manage', resource: () => ref });
  await call(withAccess(legacy.route, { contexts: userContexts({ allowed: () => true, principal: { kind: 'legacy' } }), audit }));
  const self = spyRoute({ perm: 'recorders.manage', resource: () => ref, selfAudit: true });
  await call(withAccess(self.route, { contexts: userContexts({ allowed: () => true }), audit }));
  assert.equal(rows.length, 2);
});

test('a failed audit write is logged and the request still answers', async () => {
  const errors = [];
  const audit = { write: async () => { throw Object.assign(new Error('down'), { code: 'X' }); } };
  const { route, seen } = spyRoute({ perm: 'recorders.manage', resource: () => null });
  await call(withAccess(route, { contexts: userContexts({ allowed: () => true }), audit, logger: { error: (m) => errors.push(m) } }));
  assert.equal(seen.length, 1);
  assert.match(errors[0], /audit write failed/);
});

test('the routes of the user\'s own sign-in are closed to impersonation (§11.3)', async () => {
  const { meRoutes } = await import('../src/web/me-routes.js');
  const { authMfaRoutes } = await import('../src/web/auth-mfa-routes.js');
  const { authPasskeyRoutes } = await import('../src/web/auth-passkey-routes.js');
  const { authRecoveryRoutes } = await import('../src/web/auth-recovery-routes.js');
  const routes = [...meRoutes({}), ...authMfaRoutes({}), ...authPasskeyRoutes({}), ...authRecoveryRoutes({})];
  const own = [
    ['PATCH', '/api/me'], ['POST', '/api/me/password'], ['POST', '/api/me/email'], ['POST', '/api/me/mfa/totp'], ['POST', '/api/me/mfa/totp/confirm'],
    ['DELETE', '/api/me/mfa/totp'], ['POST', '/api/me/recovery-codes'], ['GET', '/api/me/passkeys'], ['POST', '/api/me/passkeys'],
    ['POST', '/api/me/passkeys/options'], ['PATCH', '/api/me/passkeys/p1'], ['DELETE', '/api/me/passkeys/p1'],
    ['GET', '/api/me/sessions'], ['DELETE', '/api/me/sessions/s1'], ['POST', '/api/me/sessions/revoke-all'],
  ];
  for (const [method, path] of own) {
    const route = routes.find((r) => r.method === method && r.pattern.test(path));
    assert.ok(route, `${method} ${path}`);
    assert.equal(route.access.noImpersonation, true, `${method} ${path}`);
  }
  assert.notEqual(routes.find((r) => r.method === 'GET' && r.pattern.test('/api/me')).access.noImpersonation, true);
});

test('a principal source over its rate answers 429 with Retry-After, before any handler', async () => {
  const contexts = { forRequest: async () => { throw Object.assign(new Error('slow down'), { code: 'RATE_LIMITED', retryAfter: 7 }); } };
  const { route, seen } = spyRoute(SIGNED_IN);
  const res = fakeRes();
  const headers = {};
  res.setHeader = (k, v) => { headers[k] = v; };
  await withAccess(route, { contexts }).handler({ req, res, params: {}, url: new URL('http://localhost/x') });
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.code, 'RATE_LIMITED');
  assert.equal(headers['Retry-After'], '7');
  assert.equal(seen.length, 0);
});

test('audit names an action for a route that is not a write permission: a signed-in route and a read one', async () => {
  const rows = [];
  const audit = { write: async (entry) => { rows.push(entry); } };
  const own = { method: 'POST', pattern: /^\/x$/, access: { ...SIGNED_IN, audit: 'account.password_change' },
    handler: async ({ res }) => res.end() };
  await call(withAccess(own, { contexts: userContexts({ allowed: () => true }), audit }));
  assert.deepEqual(rows.map((r) => [r.action, r.outcome]), [['account.password_change', 'success']]);

  const rpc = { method: 'POST', pattern: /^\/x$/, access: { perm: 'platform.diagnostics', resource: () => null, audit: 'recorder.rpc' },
    handler: async ({ res, context }) => { context.noteAudit({ method: 'magicBox.getDeviceType' }); res.end(); } };
  await call(withAccess(rpc, { contexts: userContexts({ allowed: () => true }), audit }));
  assert.equal(rows[1].action, 'recorder.rpc');
  assert.deepEqual(rows[1].details, { method: 'magicBox.getDeviceType' });

  const nobody = { method: 'POST', pattern: /^\/x$/, access: { ...PUBLIC, audit: 'account.recovery_codes' }, handler: async ({ res }) => res.end() };
  await call(withAccess(nobody, { contexts: userContexts({ allowed: () => true, principal: { kind: 'anonymous' } }), audit }));
  assert.equal(rows.length, 2, 'nobody signed in: no row');
});
