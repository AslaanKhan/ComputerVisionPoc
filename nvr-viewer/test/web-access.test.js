import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guardRoutes, withAccess } from '../src/web/access.js';
import { LEGACY_ANY, PUBLIC } from '../src/web/access-constants.js';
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

test('a PUBLIC route runs too', async () => {
  const { route, seen } = spyRoute(PUBLIC);
  await call(withAccess(route, { contexts: contextsWith() }));
  assert.equal(seen.length, 1);
});

test('a permission route runs when can() allows, with the decision', async () => {
  // Arrange
  const resolved = [];
  const { route, seen } = spyRoute({ perm: 'settings.read', resource: ({ params }) => { resolved.push(params.id); return null; } });

  // Act
  await call(withAccess(route, { contexts: contextsWith() }), { id: 'ab12cd34' });

  // Assert
  assert.deepEqual(resolved, ['ab12cd34']);
  assert.equal(seen[0].context.decision.allow, true);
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
});
