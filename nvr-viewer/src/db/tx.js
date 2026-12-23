// The database interface the rest of the app sees (spec §2.1, §4.2).
//
// createDatabase() is called once, by the composition root (src/server.js). It returns:
//   - db: { query, tenant }, the object handed around the app. It has NO system(): holding db never
//     lets code bypass row-level security;
//   - systemFor(caller): a capability { system(reason, fn) } for one module of SYSTEM_CALLERS, limited at
//     run time to that module's reasons. Only the composition root calls it, and passes the result to
//     that module alone;
//   - close().
// Only src/db talks to pg or PGlite; callbacks receive a `q` with one method, query().
//
// Every transaction starts by switching role with set_config('role', …, true), the function form of
// SET LOCAL ROLE. In production that is a no-op (the login role already is that role); in the PGlite
// tests, which use one superuser connection, it gives the same row-level security as production.
// Role, timeout, context and a guard nonce go in ONE parameterised statement, so nothing is spliced into
// SQL text. tx-guard.js keeps the callback inside that transaction and context.
import { randomUUID } from 'node:crypto';
import { tenantSettings, EMPTY_CONTEXT } from './tenant-context.js';
import { refuse, verify, READ_STATE } from './tx-guard.js';

/** Why privileged (RLS-bypassing) work is being done. Frozen; see SYSTEM_CALLERS. */
export const SYSTEM_REASONS = Object.freeze([
  'auth', 'throttle', 'crypto', 'policy-load', 'device-lookup', 'scheduler', 'share-link',
  'platform-console', 'outbox', 'retention', 'bootstrap', 'migrate-json',
]);

/**
 * The only modules that may use system(), each with only the reasons it uses (paths relative to the app
 * root, one file each: no folders). systemFor(caller) enforces this at run time, and
 * test/db-system-callers.test.js greps the source as well: every file listed calls system() with each of its
 * reasons, itself or through a module it imports. Add a line here only after a review.
 */
export const SYSTEM_CALLERS = Object.freeze({
  'src/identity/sessions.js': Object.freeze(['auth']),
  'src/identity/sign-in.js': Object.freeze(['auth']),
  // The user's own account, 2FA and step-up: credentials, recovery codes and memberships are nvr_system only.
  'src/identity/account.js': Object.freeze(['auth']),
  'src/identity/mfa.js': Object.freeze(['auth']),
  'src/identity/step-up.js': Object.freeze(['auth']),
  'src/identity/throttle.js': Object.freeze(['throttle']),
  'src/identity/recovery.js': Object.freeze(['auth']), // reset and email-change tokens, setting a reset password
  'src/identity/webauthn.js': Object.freeze(['auth']), // passkey credentials and their challenges
  'src/identity/mfa-summary.js': Object.freeze(['auth']), // members page: 2FA yes/no and passkey counts, members only
  'src/identity/invitations.js': Object.freeze(['auth']), // show and accept by token; the invitation email
  'src/identity/api-keys.js': Object.freeze(['auth']), // finding the key behind a Bearer header (no org yet)
  'src/identity/oidc/oidc.js': Object.freeze(['auth']), // linked Google / Microsoft identities, their sign-in
  'src/identity/passkey-hooks.js': Object.freeze(['auth']), // a passkey as the second step: the pending sign-in
  'src/identity/close-account.js': Object.freeze(['auth']), // an account that belongs to nothing is closed; its sessions and credentials go
  'src/identity/share-email.js': Object.freeze(['auth']), // share by email: the account by address; the sharer's snapshot on accept
  'src/audit/audit.js': Object.freeze(['auth']), // audit rows of no org (sign-in events): the platform log only
  'src/crypto/org-keys.js': Object.freeze(['crypto']),
  'src/policy/snapshot.js': Object.freeze(['policy-load']),
  'src/repos/recorders.pg.js': Object.freeze(['device-lookup', 'scheduler']),
  'src/repos/live-alerts.pg.js': Object.freeze(['device-lookup']), // enabledAcrossOrgs: the alert hub, no request
  'src/repos/cameras.pg.js': Object.freeze(['device-lookup']), // seenForDevice: cameras a recorder listed, no request
  'src/repos/recorder-transfer.js': Object.freeze(['platform-console']), // a recorder moved to another org (T7.7)
  // where it may go (read only): another org's sites are not visible to the source org's scope
  'src/repos/recorder-transfer-targets.js': Object.freeze(['platform-console']),
  'src/tenancy/share-links.js': Object.freeze(['share-link']),
  'src/identity/email/worker.js': Object.freeze(['outbox']), // the outbox worker: claims, marks and erases rows
  'src/server.js': Object.freeze(['policy-load']), // the startup catalogue sync (src/features/sync.js, src/policy/sync.js)
  // The platform console (§7): each service has its own capability. break-glass.js needs none (its check runs
  // in the transaction approvals.js's gate gives it).
  'src/platform/approvals.js': Object.freeze(['platform-console']),
  'src/platform/features.js': Object.freeze(['platform-console']),
  'src/platform/fleet.js': Object.freeze(['platform-console']),
  'src/platform/integrators.js': Object.freeze(['platform-console']),
  'src/platform/org-deletion.js': Object.freeze(['platform-console']),
  'src/platform/org-support.js': Object.freeze(['platform-console']),
  'src/platform/orgs.js': Object.freeze(['platform-console']),
  'src/platform/platform-audit.js': Object.freeze(['platform-console']),
  'src/platform/staff.js': Object.freeze(['platform-console']),
  'src/platform/support-sessions.js': Object.freeze(['platform-console']),
  'src/platform/bootstrap.js': Object.freeze(['bootstrap']), // the first platform admin, once (§7.1)
  'scripts/migrate-json-to-pg.js': Object.freeze(['migrate-json']),
});

const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const DEFAULT_ROLES = Object.freeze({ tenant: 'nvr_app', system: 'nvr_system' });
const DEFAULT_TIMEOUTS = Object.freeze({ tenant: '5s', system: '30s' });

const SET_CONTEXT = `select set_config('role', $1, true), set_config('statement_timeout', $2, true),
  set_config('app.user_id', $3, true), set_config('app.org_ids', $4, true),
  set_config('app.org_id', $5, true), set_config('app.request_id', $6, true),
  set_config('app.tx_guard', $7, true)`;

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
 * }} Db
 * @typedef {{ system: <T>(reason: string, fn: (q: Queryable) => Promise<T>) => Promise<T> }} SystemDb
 * @typedef {{ db: Db, systemFor: (caller: string) => SystemDb, close: () => Promise<void> }} Database
 */

/** @param {{ tenant: string, system: string }} roles */
function checkRoles(roles) {
  for (const name of [roles.tenant, roles.system]) {
    if (typeof name !== 'string' || !ROLE_NAME.test(name)) throw new TypeError('database role names must be plain identifiers');
  }
}

/**
 * The reasons SYSTEM_CALLERS gives a module, or null when it may not use system() at all.
 * @param {string} caller an app-root-relative path such as 'src/crypto/org-keys.js'
 * @returns {readonly string[]|null}
 */
export function allowedReasons(caller) {
  if (typeof caller !== 'string') return null;
  return Object.hasOwn(SYSTEM_CALLERS, caller) ? SYSTEM_CALLERS[caller] : null;
}

/** Only query() reaches the callback, and every statement passes the guard first. */
const narrow = (q) => Object.freeze({ query: (sql, params) => { refuse(sql); return q.query(sql, params); } });

/** Runs fn in a transaction of `driver` with the given role and settings, then checks nothing moved. */
function guarded(driver, settings, fn) {
  const nonce = randomUUID();
  const { role, timeout, userId, orgIds, writeOrgId, requestId } = settings;
  return driver.transaction(async (q) => {
    await q.query(SET_CONTEXT, [role, timeout, userId, orgIds, writeOrgId, requestId, nonce]);
    const out = await fn(narrow(q));
    verify((await q.query(READ_STATE)).rows[0], { role, timeout, userId, orgIds, writeOrgId, nonce });
    return out;
  });
}

/**
 * @param {{ app: Driver, system?: Driver, roles?: { tenant: string, system: string },
 *   timeouts?: { tenant: string, system: string }, log?: { debug?: (message: string) => void } }} options
 *   app: the pool of role nvr_app; system: the pool of role nvr_system (the same driver under PGlite).
 * @returns {Database}
 */
export function createDatabase({ app, system = app, roles = DEFAULT_ROLES, timeouts = DEFAULT_TIMEOUTS, log } = /** @type {any} */ ({})) {
  if (!app || typeof app.transaction !== 'function' || !system || typeof system.transaction !== 'function') {
    throw new TypeError('createDatabase needs an app driver (and optionally a system driver)');
  }
  checkRoles(roles);

  const tenant = (ctx, fn) => {
    let s;
    try { s = tenantSettings(ctx); } catch (err) { return Promise.reject(err); }
    return guarded(app, { role: roles.tenant, timeout: timeouts.tenant, ...s }, fn);
  };

  const runSystem = (reason, fn) => {
    log?.debug?.(`db.system: ${reason}`);
    const none = { userId: '', orgIds: '', writeOrgId: '', requestId: '' };
    return guarded(system, { role: roles.system, timeout: timeouts.system, ...none }, fn);
  };

  const systemFor = (caller) => {
    const reasons = allowedReasons(caller);
    if (!reasons) throw new TypeError(`${caller} is not in SYSTEM_CALLERS`);
    return Object.freeze({
      system: (reason, fn) => (SYSTEM_REASONS.includes(reason) && reasons.includes(reason)
        ? runSystem(reason, fn)
        : Promise.reject(new TypeError(`system reason "${reason}" is not allowed for ${caller}`))),
    });
  };

  const close = async () => {
    await app.close();
    if (system !== app) await system.close();
  };

  const db = Object.freeze({ query: (sql, params) => tenant(EMPTY_CONTEXT, (q) => q.query(sql, params)), tenant });
  return Object.freeze({ db, systemFor, close });
}
