import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guardRoutes, withAccess } from '../src/web/access.js';
import { LEGACY_ANY, PUBLIC, SIGNED_IN } from '../src/web/access-constants.js';
import { createRequestContexts } from '../src/web/context.js';
import { buildRoutes } from '../src/web/routes.js';

const NOW = Date.parse('2026-12-22T10:00:00Z');
const req = { socket: { remoteAddress: '127.0.0.1' }, headers: {} };
const contextsWith = (features = {}) => createRequestContexts({ features, now: () => NOW });

/** A response double that keeps what was sent. */
function fakeRes() {
  return {
    statusCode: 0, body: null, headersSent: false,
    writeHead(status) { this.statusCode = status; this.headersSent = true; },
    end(text) { this.body = text ? JSON.parse(text) : null; },
  };
}

/** Runs a guarded route's handler as the router would. */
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

test('a LEGACY_ANY route runs with the request context of the legacy principal', async () => {
  // Arrange
  const { route, seen } = spyRoute(LEGACY_ANY);
  const guarded = withAccess(route, { contexts: contextsWith() });

  // Act
  await call(guarded);

  // Assert
  assert.equal(seen.length, 1);
  assert.equal(seen[0].context.principal.kind, 'legacy');
  assert.equal(typeof seen[0].context.can, 'function');
});

test('withAccess returns a new route and leaves the original as it was', () => {
  const { route } = spyRoute(LEGACY_ANY);
  const handler = route.handler;
  const guarded = withAccess(route, { contexts: contextsWith() });
  assert.notEqual(guarded, route);
  assert.equal(route.handler, handler);
  assert.equal(guarded.access, route.access);
  assert.equal(guarded.pattern, route.pattern);
});

test('PUBLIC and SIGNED_IN routes run too', async () => {
  for (const access of [PUBLIC, SIGNED_IN]) {
    const { route, seen } = spyRoute(access);
    await call(withAccess(route, { contexts: contextsWith() }));
    assert.equal(seen.length, 1);
  }
});

test('a permission route runs when can() allows; the legacy principal needs no resource', async () => {
  // Arrange
  const resolved = [];
  const { route, seen } = spyRoute({ perm: 'settings.read', resource: ({ params }) => { resolved.push(params.id); return null; } });

  // Act
  await call(withAccess(route, { contexts: contextsWith() }), { id: 'ab12cd34' });

  // Assert
  assert.deepEqual(resolved, [], 'nothing is read early for the legacy principal');
  assert.equal(seen[0].context.decision.allow, true);
});

/** Request contexts of a signed-in user whose rights are the given set (a stand-in for can()). */
function userContexts(perms) {
  const asked = [];
  const contexts = {
    forRequest: () => Object.freeze({
      principal: { kind: 'user', userId: 'u1' }, snap: { org: { id: 'o1' } },
      can: (perm, ref) => { asked.push([perm, ref]); return perms.has(perm) ? { allow: true } : { allow: false, code: 'PERMISSION_DENIED', status: 403 }; },
    }),
  };
  return { contexts, asked };
}

test('for a real principal the resource is resolved and judged with every extra permission', async () => {
  // Arrange
  const ref = { type: 'recorder', orgId: 'o1', recorderId: 'ab12cd34' };
  const { contexts, asked } = userContexts(new Set(['exports.create', 'playback.view']));
  const { route, seen } = spyRoute({ perm: 'exports.create', resource: () => ref, also: ['playback.view'] });

  // Act
  await call(withAccess(route, { contexts }));

  // Assert
  assert.equal(seen.length, 1);
  assert.deepEqual(asked, [['exports.create', ref], ['playback.view', ref]]);
});

test('a missing extra permission refuses the request', async () => {
  const { contexts } = userContexts(new Set(['exports.create']));
  const { route, seen } = spyRoute({ perm: 'exports.create', resource: () => null, also: () => ['playback.view'] });
  const res = await call(withAccess(route, { contexts }));
  assert.equal(seen.length, 0);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'PERMISSION_DENIED');
});

test('an owner route needs its manage permission until the creator check exists (fails closed)', async () => {
  const { contexts } = userContexts(new Set(['exports.read']));
  const { route, seen } = spyRoute({ perm: 'exports.read', resource: () => null, owner: { orPerm: 'exports.manage' } });
  const res = await call(withAccess(route, { contexts }));
  assert.equal(seen.length, 0);
  assert.equal(res.statusCode, 403);
});

test('a permission whose feature is off is refused before the handler runs', async () => {
  // Arrange: the AI lab follows NVR_APP_LAB; here it is off.
  const { route, seen } = spyRoute({ perm: 'lab.use', resource: null });

  // Act
  const res = await call(withAccess(route, { contexts: contextsWith({ lab: false }) }));

  // Assert
  assert.equal(seen.length, 0);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'NOT_IN_PLAN');
  assert.equal(res.body.success, false);
});

test('a feature gate that is off answers what the route asks for (whenOff)', async () => {
  // Arrange
  const whenOff = { status: 404, code: 'NOT_FOUND', error: 'The console is off.' };
  const { route, seen } = spyRoute({ ...LEGACY_ANY, feature: 'tools.rpcConsole', whenOff });

  // Act
  const off = await call(withAccess(route, { contexts: contextsWith({ rpcConsole: false }) }));
  const on = await call(withAccess(route, { contexts: contextsWith({ rpcConsole: true }) }));

  // Assert
  assert.equal(off.statusCode, 404);
  assert.deepEqual(off.body, { success: false, data: null, error: 'The console is off.', code: 'NOT_FOUND' });
  assert.equal(seen.length, 1, 'only the request with the console on reached the handler');
  assert.equal(on.statusCode, 0);
});

test('POST /api/nvrs/:id/rpc is refused when the legacy features say the RPC console is off', async () => {
  // Arrange: the route itself is switched on, so only the access layer can refuse.
  const looked = [];
  const store = { get: (id) => { looked.push(id); return null; }, list: () => [] };
  const routes = buildRoutes({ store, service: {}, media: { status: () => ({}) }, rpcConsole: true });
  const rpc = guardRoutes(routes, { contexts: contextsWith({ rpcConsole: false }) })
    .find((r) => r.method === 'POST' && r.pattern.test('/api/nvrs/ab12cd34/rpc'));

  // Act
  const res = await call(rpc, { id: 'ab12cd34' });

  // Assert
  assert.equal(res.statusCode, 404);
  assert.match(res.body.error, /NVR_APP_RPC_CONSOLE/);
  assert.deepEqual(looked, [], 'the recorder was never looked up');
});

test('an unknown permission or access shape is refused when the routes are built', () => {
  const contexts = contextsWith();
  assert.throws(() => withAccess(spyRoute({ perm: 'no.such' }).route, { contexts }), /unknown permission/);
  assert.throws(() => withAccess(spyRoute({ what: 1 }).route, { contexts }), /access/);
  assert.throws(() => withAccess(spyRoute({ ...LEGACY_ANY, feature: 'no.such.feature' }).route, { contexts }), /feature/);
  assert.throws(() => withAccess(spyRoute({ perm: 'exports.read', also: ['no.such'] }).route, { contexts }), /unknown permission/);
  assert.throws(() => withAccess(spyRoute({ perm: 'exports.read', owner: { orPerm: 'no.such' } }).route, { contexts }), /unknown permission/);
});

/** Request contexts whose principal is the given one (null: nobody signed in). */
const contextsOf = (principal) => ({
  forRequest: () => Object.freeze({ principal, snap: { org: { id: 'o1' } }, can: () => ({ allow: true }) }),
});

test('a SIGNED_IN route refuses a request with nobody signed in', async () => {
  for (const principal of [null, { kind: 'anonymous' }]) {
    // Arrange
    const { route, seen } = spyRoute(SIGNED_IN);

    // Act
    const res = await call(withAccess(route, { contexts: contextsOf(principal) }));

    // Assert
    assert.equal(seen.length, 0);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.code, 'UNAUTHENTICATED');
  }
});

test('a SIGNED_IN route runs for a user, a guest, an API key and the legacy principal (auth off)', async () => {
  for (const kind of ['user', 'guest', 'apiKey', 'legacy']) {
    const { route, seen } = spyRoute(SIGNED_IN);
    await call(withAccess(route, { contexts: contextsOf({ kind, userId: 'u1' }) }));
    assert.equal(seen.length, 1, kind);
  }
});

test('a LEGACY_ANY route runs only for the legacy principal', async () => {
  // Arrange
  const { route, seen } = spyRoute(LEGACY_ANY);

  // Act
  const res = await call(withAccess(route, { contexts: contextsOf({ kind: 'user', userId: 'u1' }) }));

  // Assert
  assert.equal(seen.length, 0);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'PERMISSION_DENIED');
});

test('a declaration of more than one kind is refused when the routes are built', () => {
  const contexts = contextsWith();
  for (const access of [
    { public: true, perm: 'platform.diagnostics' },
    { signedIn: true, perm: 'platform.diagnostics' },
    { public: true, legacyAny: true },
    { ...SIGNED_IN, ...PUBLIC },
  ]) {
    assert.throws(() => withAccess(spyRoute(access).route, { contexts }), /more than one kind/, JSON.stringify(access));
  }
});
