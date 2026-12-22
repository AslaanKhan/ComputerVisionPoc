// The database interface the rest of the app sees (spec §2.1, §4.2): query, tenant and system.
// Only src/db talks to pg or PGlite; everything else receives a `q` with one method, query().
//
// Every transaction starts by switching role with set_config('role', …, true), the function form of
// SET LOCAL ROLE. In production that is a no-op (the login role already is that role); in the PGlite
// tests, which use one superuser connection, it gives the same row-level security as production.
// Role, timeout and context go in ONE parameterised statement, so the round trip stays single and
// nothing is spliced into SQL text.
import { tenantSettings, EMPTY_CONTEXT } from './tenant-context.js';

/** Why privileged (RLS-bypassing) work is being done. Frozen; see SYSTEM_CALLERS. */
export const SYSTEM_REASONS = Object.freeze([
  'auth', 'throttle', 'crypto', 'policy-load', 'device-lookup', 'scheduler', 'share-link',
  'platform-console', 'outbox', 'retention', 'bootstrap', 'migrate-json',
]);

/**
 * The only modules that may call db.system(), each with the reasons it may give (paths relative to
 * the app root; a trailing '/' allows a whole folder). test/db-system-callers.test.js greps the source
 * and fails on any other caller or reason. Add a line here only after a review.
 */
export const SYSTEM_CALLERS = Object.freeze({
  'src/identity/sessions.js': Object.freeze(['auth']),
  'src/identity/sign-in.js': Object.freeze(['auth']),
  'src/identity/throttle.js': Object.freeze(['throttle']),
  'src/crypto/org-keys.js': Object.freeze(['crypto']),
  'src/policy/snapshot.js': Object.freeze(['policy-load']),
  'src/repos/recorders.pg.js': Object.freeze(['device-lookup', 'scheduler']),
  'src/alerts/alert-hub.js': Object.freeze(['device-lookup']),
  'src/tenancy/share-links.js': Object.freeze(['share-link']),
  'src/identity/email/outbox.js': Object.freeze(['outbox']),
  'src/platform/': Object.freeze(['platform-console', 'bootstrap']),
  'src/jobs/': Object.freeze(['outbox', 'retention', 'scheduler']),
  'scripts/migrate-json-to-pg.js': Object.freeze(['migrate-json']),
});

const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const DEFAULT_ROLES = Object.freeze({ tenant: 'nvr_app', system: 'nvr_system' });
const DEFAULT_TIMEOUTS = Object.freeze({ tenant: '5s', system: '30s' });

const SET_CONTEXT = `select set_config('role', $1, true), set_config('statement_timeout', $2, true),
  set_config('app.user_id', $3, true), set_config('app.org_ids', $4, true),
  set_config('app.org_id', $5, true), set_config('app.request_id', $6, true)`;

/**
 * @typedef {{ rows: Record<string, any>[], rowCount: number }} QueryResult
 * @typedef {{ query: (sql: string, params?: unknown[]) => Promise<QueryResult> }} Queryable
 * @typedef {Queryable & {
 *   transaction: <T>(fn: (q: Queryable) => Promise<T>) => Promise<T>,
 *   session: <T>(fn: (s: Queryable & { exec: (sql: string) => Promise<void> }) => Promise<T>) => Promise<T>,
 *   close: () => Promise<void>,
 * }} Driver
 * @typedef {{
 *   query: (sql: string, params?: unknown[]) => Promise<QueryResult>,
 *   tenant: <T>(ctx: import('./tenant-context.js').TenantContext, fn: (q: Queryable) => Promise<T>) => Promise<T>,
 *   system: <T>(reason: string, fn: (q: Queryable) => Promise<T>) => Promise<T>,
 *   close: () => Promise<void>,
 * }} Db
 */

/** @param {{ tenant: string, system: string }} roles */
function checkRoles(roles) {
  for (const name of [roles.tenant, roles.system]) {
    if (typeof name !== 'string' || !ROLE_NAME.test(name)) throw new TypeError('database role names must be plain identifiers');
  }
}

/** Only query() reaches the callback: no exec, no access to the driver or the role switch. */
const narrow = (q) => Object.freeze({ query: (sql, params) => q.query(sql, params) });

/**
 * @param {{ app: Driver, system?: Driver, roles?: { tenant: string, system: string },
 *   timeouts?: { tenant: string, system: string }, log?: { debug?: (message: string) => void } }} options
 *   app: the pool of role nvr_app; system: the pool of role nvr_system (the same driver under PGlite).
 * @returns {Db}
 */
export function createDb({ app, system = app, roles = DEFAULT_ROLES, timeouts = DEFAULT_TIMEOUTS, log } = /** @type {any} */ ({})) {
  if (!app || typeof app.transaction !== 'function' || !system || typeof system.transaction !== 'function') {
    throw new TypeError('createDb needs an app driver (and optionally a system driver)');
  }
  checkRoles(roles);

  const tenant = (ctx, fn) => {
    let s;
    try { s = tenantSettings(ctx); } catch (err) { return Promise.reject(err); }
    return app.transaction(async (q) => {
      await q.query(SET_CONTEXT, [roles.tenant, timeouts.tenant, s.userId, s.orgIds, s.writeOrgId, s.requestId]);
      return fn(narrow(q));
    });
  };

  const systemTx = (reason, fn) => {
    if (!SYSTEM_REASONS.includes(reason)) return Promise.reject(new TypeError('unknown system reason'));
    log?.debug?.(`db.system: ${reason}`);
    return system.transaction(async (q) => {
      await q.query(SET_CONTEXT, [roles.system, timeouts.system, '', '', '', '']);
      return fn(narrow(q));
    });
  };

  const close = async () => {
    await app.close();
    if (system !== app) await system.close();
  };

  return Object.freeze({
    query: (sql, params) => tenant(EMPTY_CONTEXT, (q) => q.query(sql, params)),
    tenant,
    system: systemTx,
    close,
  });
}
