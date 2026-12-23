// The Postgres-mode services (T1.11, user-management spec §2.1, §15): the repositories, the policy cache,
// identity (with lane B's recovery, passkeys and email outbox), the audit sink and the background jobs.
// src/server.js opens the database and hands this file one system() capability per module, keyed by the
// module's path (`caps['src/identity/sessions.js']`); only server.js may make them
// (test/db-system-callers.test.js). JSON mode never loads this file.
import { createPgRepositories, REPOSITORY_METHODS } from '../repos/index.js';
import { scopedRepositories } from '../web/scoped-repos.js';
import { createSnapshotCache } from '../policy/cache.js';
import { loadSnapshot, fetchVersions } from '../policy/snapshot.js';
import { createIdentity } from '../identity/index.js';
import { createPasswordHasher } from '../identity/passwords.js';
import { readCookieSettings } from '../identity/cookies.js';
import { createOutbox, createOrgSealer } from '../identity/email/outbox.js';
import { createMailer, readMailConfig } from '../identity/email/mailers.js';
import { createOutboxWorker } from '../identity/email/worker.js';
import { createRecovery } from '../identity/recovery.js';
import { createPasskeys, readWebAuthnConfig } from '../identity/webauthn.js';
import { authRecoveryRoutes } from '../web/auth-recovery-routes.js';
import { authPasskeyRoutes } from '../web/auth-passkey-routes.js';
import { createPasskeyHooks } from '../identity/passkey-hooks.js';
import { createOidc } from '../identity/oidc/oidc.js';
import { readOidcConfig } from '../identity/oidc/config.js';
import { authOidcRoutes } from '../web/auth-oidc-routes.js';
import { createAudit } from '../audit/audit.js';
import { expireApprovals } from '../platform/approvals.js';
import { createOrgServices, createPlatformCore } from './org-services.js';
import { serverOffFeatures } from '../features/server-off.js';
import { createShareLinks } from '../tenancy/share-links.js';
import { createGuestCookies, guestSource, shareRoutes } from '../web/share-routes.js';
import { guestRoutes } from '../web/guest-routes.js';
import { createAccountCloser } from '../identity/close-account.js';
import { createJobs, JOB_EVERY_MS } from './jobs.js';
import { createRecorderTransfer } from '../repos/recorder-transfer.js';
import { createTransferTargets } from '../repos/recorder-transfer-targets.js';
import { transferRoutes } from '../web/transfer-routes.js';

/**
 * @typedef {Readonly<Record<string, import('../db/tx.js').SystemDb>>} Caps  one capability per module path
 * @typedef {{ db: import('../db/tx.js').Db, caps: Caps, orgKeys: import('../crypto/org-keys.js').OrgKeys,
 *   env: Record<string, string|undefined>, dataDir: string, platformOrgId: string|null, authRequired: boolean,
 *   totpForPasskey: boolean, logger: { info: Function, warn: Function, error: Function }, now?: () => number,
 *   hasher?: ReturnType<typeof createPasswordHasher>,
 *   fleetStatus?: ((publicIds: string[]) => Promise<Map<string, { online: boolean }>>)|null }} StackInput
 *   fleetStatus: whether each recorder is online now (server.js, src/compose/recorder-status.js), for the fleet view
 */

/** An audit sink for the identity services: a failed audit write is logged, never fails a sign-in. */
const forgiving = (audit, logger) => Object.freeze({
  write: (entry) => audit.write(entry).catch((err) => logger.error(`audit write failed: ${err?.code ?? err?.message}`)),
});

/** The policy cache on the snapshot module's capability (§8.4). */
export function createPolicyCache(caps, now = Date.now) {
  const sys = caps['src/policy/snapshot.js'];
  return createSnapshotCache({ load: (input) => loadSnapshot(sys, input), fetchVersions: (ids, user) => fetchVersions(sys, ids, user), clock: now });
}

/** The email outbox, sealed with the platform org's data key, and its worker. */
function createMail({ caps, orgKeys, env, dataDir, platformOrgId, logger, now }) {
  const sealer = createOrgSealer({ keys: orgKeys, orgId: platformOrgId });
  const outbox = createOutbox({ sealer, now });
  const config = readMailConfig(env, dataDir);
  const mailer = createMailer({ ...config, log: logger });
  const worker = createOutboxWorker({ db: caps['src/identity/email/worker.js'], sealer, mailer, from: config.from, now, log: logger });
  // delivers: a real provider sends the mail; with the dev mailer, links are also shown to the admin.
  return { outbox, worker, delivers: config.kind !== 'dev' };
}

/** Lane B's parts built on the identity core: recovery links, passkeys and their routes. */
function extendIdentity({ caps, outbox, env, webauthn, audit, logger, now, built }) {
  return (core) => {
    const recovery = createRecovery({ sys: caps['src/identity/recovery.js'], outbox, throttle: core.throttle, sessions: core.sessions,
      publicUrl: String(env.NVR_APP_PUBLIC_URL ?? ''), hasher: core.hasher, audit, now });
    const passkeys = createPasskeys({ sys: caps['src/identity/webauthn.js'], config: webauthn, sessions: core.sessions, outbox, audit, log: logger, now });
    // Passkeys as the second step and as step-up (spec §10.6): only once WebAuthn can run (a domain exists).
    const hooks = webauthn.available
      ? createPasskeyHooks({ sys: caps['src/identity/passkey-hooks.js'], passkeys, sessions: core.sessions, audit, now }) : null;
    // Google and Microsoft sign-in: off until NVR_APP_OIDC_* is set (readOidcConfig); security.sso uses it.
    const publicUrl = String(env.NVR_APP_PUBLIC_URL ?? '');
    const oidc = createOidc({ sys: caps['src/identity/oidc/oidc.js'], config: readOidcConfig(env, publicUrl), sessions: core.sessions,
      throttle: core.throttle, audit, passkeysOn: () => webauthn.available, log: logger, now });
    const routes = [
      ...authRecoveryRoutes({ recovery, throttle: core.throttle }),
      ...authPasskeyRoutes({ passkeys, sessions: core.sessions, cookies: core.cookies, throttle: core.throttle, audit, now }),
      ...authOidcRoutes({ oidc, sessions: core.sessions, cookies: core.cookies, cookieSettings: readCookieSettings(env), publicUrl, now }),
    ];
    built.passkeys = passkeys;
    built.recovery = recovery;
    return { routes, passkeyStepUp: hooks?.passkeyStepUp ?? null, passkeyMfa: hooks?.passkeyMfa ?? null, ssoRequiredFor: oidc.ssoRequiredFor,
      oidcProviders: () => [...oidc.enabled] };
  };
}

/** The identity services (NVR_APP_AUTH=required). */
function buildIdentity(input, { outbox, audit, policy, tenantAudit }) {
  const { caps, orgKeys, env, hasher, totpForPasskey, logger, now } = input;
  const webauthn = readWebAuthnConfig(env);
  const systems = {
    sessions: caps['src/identity/sessions.js'], signIn: caps['src/identity/sign-in.js'], account: caps['src/identity/account.js'],
    throttle: caps['src/identity/throttle.js'], mfa: caps['src/identity/mfa.js'], stepUp: caps['src/identity/step-up.js'],
  };
  const built = {};
  const identity = createIdentity({
    systems, orgKeys, cookieSettings: readCookieSettings(env), hasher, passkeysOn: () => webauthn.available, totpForPasskey,
    audit, outbox, now, extend: extendIdentity({ caps, outbox, env, webauthn, audit, logger, now, built }),
    policy: {
      ...policy,
      staffOf: (userId) => identity.account.staffScope(userId),
      supportOf: (id, at) => identity.account.supportOf(id, at),
    },
  });
  return { identity: withGuestLinks(input, identity, tenantAudit), passkeys: built.passkeys, recovery: built.recovery, webauthn };
}

/** Guest share links (T6.6): their routes, and guest sessions as a principal source (context.js). */
function withGuestLinks({ db, caps, env }, identity, audit) {
  const publicUrl = String(env.NVR_APP_PUBLIC_URL ?? '');
  const shareLinks = createShareLinks({ db, sys: caps['src/tenancy/share-links.js'], throttle: identity.throttle, audit, publicUrl });
  const guestCookies = createGuestCookies(readCookieSettings(env));
  return Object.freeze({
    ...identity,
    extraRoutes: [...identity.extraRoutes, ...shareRoutes({ shareLinks, guestCookies, publicUrl }), ...guestRoutes({ shareLinks })],
    principalSources: [guestSource({ shareLinks, guestCookies, sessionCookies: identity.cookies })],
  });
}

/** The org, platform and lane B org-side routes, and the API-key principal source, added to identity. */
function withOrgServices(built, input) {
  const { identity } = built;
  const org = createOrgServices({
    ...input, identity, recovery: built.recovery ?? null, passkeysAvailable: Boolean(built.webauthn?.available),
    fleetStatus: input.fleetStatus ?? null, offHere: serverOffFeatures(input.env ?? {}),
  });
  return Object.freeze({
    ...identity,
    extraRoutes: [...identity.extraRoutes, ...org.routes],
    principalSources: [...(identity.principalSources ?? []), ...org.sources],
  });
}

/**
 * POST /api/nvrs/:id/transfer (T7.7): a recorder moved to another org; GET …/transfer-targets: where it may
 * go (read only, with its own system capability). The target org's snapshot comes from
 * the policy cache; a move drops the recorders' read cache.
 */
function withTransfer(identity, { caps, orgKeys, audit, policy, roots }) {
  const transfer = createRecorderTransfer({
    sys: caps['src/repos/recorder-transfer.js'], orgKeys, audit, onMoved: () => roots.recorders.dropCache(),
  });
  const targetSnapshot = ({ orgId, userId }) => policy.cache.get({ principalKey: `user:${userId}`, orgId, userId });
  const targets = createTransferTargets({ sys: caps['src/repos/recorder-transfer-targets.js'] });
  return Object.freeze({ ...identity, extraRoutes: [...identity.extraRoutes, ...transferRoutes({ transfer, targetSnapshot, targets })] });
}

/** The jobs of §11, §10: throttle and challenge clean-up, support sessions and approvals that ran out. */
function buildJobs({ core, identity, passkeys, closer, logger, now }) {
  const jobs = [
    { name: 'support-expiry', everyMs: JOB_EVERY_MS.supportExpiry, run: () => core.sessions.expireDue(now()) },
    { name: 'approval-expiry', everyMs: JOB_EVERY_MS.approvalExpiry, run: () => expireApprovals(core.deps('approvals.js'), now()) },
    { name: 'org-purge', everyMs: JOB_EVERY_MS.orgPurge, run: () => core.deletion.purgeDue(now()) },
  ];
  if (identity) {
    jobs.push({ name: 'throttle-prune', everyMs: JOB_EVERY_MS.throttlePrune, run: () => identity.throttle.prune() });
    jobs.push({ name: 'challenge-prune', everyMs: JOB_EVERY_MS.challengePrune, run: () => passkeys.pruneChallenges() });
    jobs.push({ name: 'close-unused-accounts', everyMs: JOB_EVERY_MS.closeUnusedAccounts, run: () => closer.closeUnused() });
  }
  return createJobs({ jobs, log: logger });
}

/**
 * @param {StackInput} input
 */
export function createPostgresStack(input) {
  const { db, caps, orgKeys, platformOrgId, authRequired, logger } = input;
  const now = input.now ?? Date.now;
  const hasher = input.hasher ?? createPasswordHasher();
  const roots = createPgRepositories({
    db, system: caps['src/repos/recorders.pg.js'], liveAlertsSystem: caps['src/repos/live-alerts.pg.js'],
    camerasSystem: caps['src/repos/cameras.pg.js'], orgKeys, logger,
  });
  const repos = scopedRepositories(roots, { ...REPOSITORY_METHODS, cameras: ['seen', 'ensure', 'list'] }, { now });
  const audit = createAudit({ db, sys: caps['src/audit/audit.js'] });
  const identityAudit = forgiving(audit, logger);
  const policy = { cache: createPolicyCache(caps, now) };
  const mail = platformOrgId ? createMail({ ...input, now }) : null;
  if (authRequired && !mail) throw new Error('NVR_APP_AUTH=required needs the platform org: run scripts/bootstrap.js with auth off first.');
  const publicUrl = String(input.env.NVR_APP_PUBLIC_URL ?? '');
  const core = createPlatformCore({ caps, audit, outbox: mail?.outbox ?? undefined, orgKeys, publicUrl });
  const built = authRequired
    ? buildIdentity({ ...input, hasher, now }, { outbox: mail.outbox, audit: identityAudit, policy, tenantAudit: audit })
    : {};
  const closer = built.identity ? createAccountCloser({ sys: caps['src/identity/close-account.js'], sessions: built.identity.sessions, audit, now, log: logger }) : null;
  const identity = built.identity
    ? withOrgServices(built, { ...input, closer, audit, outbox: mail.outbox, delivers: mail.delivers, core, publicUrl, now }) : null;
  const routed = identity ? withTransfer(identity, { caps, orgKeys, audit, policy, roots }) : null;
  const jobs = buildJobs({ core, identity: routed, passkeys: built.passkeys ?? null, closer, logger, now });
  return Object.freeze({
    roots, repos, audit, policy, identity: routed, jobs,
    start() { mail?.worker.start(); jobs.start(); },
    stop() { mail?.worker.stop(); jobs.stop(); },
  });
}
