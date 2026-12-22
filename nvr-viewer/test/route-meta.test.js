// T3.19 / T6.8 (spec §14.4): rules every route must keep, checked over the whole table the Postgres-mode
// server serves: the app's routes plus every identity, org and platform route the stack mounts.
//   1. every route declares `access`, of exactly one kind, naming permissions that exist;
//   2. every write (any method but GET/HEAD) is audited: access.js writes the row (a write permission, an
//      audited read, or a guest/impersonated caller) or the route says selfAudit (its service writes it);
//      writes that need no permission are on the reviewed list below, each with its reason;
//   3. every `filter: true` route judges its items one by one with ctx.can: each names the test that proves
//      it with a principal holding part of the list (a new filtered route fails here until it has one). The
//      handlers delegate (guarded(), repositories), so their source text proves nothing; the named tests run them.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, createSecretKey } from 'node:crypto';
import { openTestDb } from './helpers/test-db.js';
import { CAPABILITY_MODULES } from '../src/server.js';
import { createPostgresStack } from '../src/compose/postgres-stack.js';
import { createOrgKeys } from '../src/crypto/org-keys.js';
import { createPasswordHasher } from '../src/identity/passwords.js';
import { appRoutes } from '../src/web/app-routes.js';
import { identityRoutes } from '../src/web/identity-routes.js';
import { getPermission } from '../src/policy/permissions.js';
import { shouldAudit } from '../src/audit/audit.js';
import { syncCatalogue } from '../src/policy/sync.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} };
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * Writes that run without the access layer's audit row, reviewed one by one. Key: `METHOD pattern`.
 * A new unaudited write fails test 2 until it is either audited or added here with its reason.
 */
const UNAUDITED_WRITES = Object.freeze({
  // The service writes the audit row itself (checked by its own tests).
  'POST ^\\/api\\/auth\\/sign-in$': 'auth.sign_in (sign-in.js)',
  'POST ^\\/api\\/auth\\/mfa$': 'auth.mfa / auth.sign_in (mfa.js)',
  'POST ^\\/api\\/auth\\/step-up$': 'auth.step_up (step-up.js)',
  'POST ^\\/api\\/auth\\/forgot$': 'auth.reset_link_issued (recovery.js)',
  'POST ^\\/api\\/auth\\/reset$': 'auth.password_reset (recovery.js)',
  'POST ^\\/api\\/auth\\/verify-email$': 'auth.email_verified / auth.email_changed (recovery.js)',
  'POST ^\\/api\\/me\\/email$': 'auth.email_change_requested (recovery.js)',
  'POST ^\\/api\\/me\\/mfa\\/totp\\/confirm$': 'auth.totp_enabled (mfa.js)',
  'DELETE ^\\/api\\/me\\/mfa\\/totp$': 'auth.totp_removed (mfa.js)',
  'POST ^\\/api\\/auth\\/passkey\\/verify$': 'auth.sign_in / auth.mfa / auth.step_up (passkey-hooks.js)',
  'POST ^\\/api\\/me\\/passkeys$': 'auth.passkey_added (webauthn.js)',
  'DELETE ^\\/api\\/me\\/passkeys\\/(?<id>[^/]+)$': 'auth.passkey_removed (webauthn.js)',
  'POST ^\\/api\\/invitations\\/(?<token>[^/]+)\\/accept$': 'invitation.accept (invitations.js)',
  'POST ^\\/s\\/(?<token>[^/?]+)$': 'share_link.open (share-links.js)',
  'DELETE ^\\/api\\/orgs\\/(?<org>[^/]+)\\/members\\/(?<userId>[^/]+)$': 'member.remove / member.leave (members.js)',
  'POST ^\\/api\\/platform\\/support\\-sessions\\/(?<id>[^/]+)\\/elevate$': 'support.session.elevate (support-sessions.js)',
  'POST ^\\/api\\/platform\\/support\\-sessions\\/(?<id>[^/]+)\\/end$': 'support.session.end (support-sessions.js)',
  // No state worth a row: a challenge, the caller's own view of things, or player telemetry.
  'POST ^\\/api\\/auth\\/sign-out$': 'ends the caller\'s own session',
  'POST ^\\/api\\/me\\/mfa\\/totp$': 'starts TOTP enrolment (a secret to confirm; confirm is audited)',
  'POST ^\\/api\\/auth\\/passkey\\/options$': 'a WebAuthn challenge',
  'POST ^\\/api\\/me\\/passkeys\\/options$': 'a WebAuthn challenge',
  'PATCH ^\\/api\\/me\\/passkeys\\/(?<id>[^/]+)$': 'renames the caller\'s own passkey',
  'PATCH ^\\/api\\/me$': 'the caller\'s own name, language and time zone',
  'PUT ^\\/api\\/me\\/active-org$': 'which of the caller\'s orgs the UI opens in',
  'POST ^\\/api\\/live-stats$': 'player telemetry: how a tile is doing',
  'POST ^\\/api\\/live-presence$': 'player telemetry: which tiles are on screen',
  'POST ^\\/api\\/nvrs\\/(?<id>[a-f0-9]{8})\\/playback$': 'opens a playback stream (a read: playback.view)',
  'DELETE ^\\/api\\/nvrs\\/(?<id>[a-f0-9]{8})\\/playback\\/(?<stream>[A-Za-z0-9_]{1,64})$': 'closes a playback stream',
  'POST ^\\/api\\/nvrs\\/(?<id>[a-f0-9]{8})\\/playback\\/(?<stream>[A-Za-z0-9_]{1,64})\\/control$': 'pause or seek',
});

/** Writes that should be audited and are not yet (the todo test below lists them until they are). */
const AUDIT_GAPS = Object.freeze({
  'POST ^\\/api\\/nvrs\\/(?<id>[a-f0-9]{8})\\/rpc$': 'raw RPC to a recorder (platform.diagnostics, the staff console): a write',
  'POST ^\\/api\\/clips\\/(?<clip>(?:live|rec)_[a-f0-9]{8}_\\d{1,5}_\\d{8}T\\d{6}_[a-f0-9]{6})\\/stop$': 'stops a recording (exports.read + owner)',
  'DELETE ^\\/api\\/clips\\/(?<clip>(?:live|rec)_[a-f0-9]{8}_\\d{1,5}_\\d{8}T\\d{6}_[a-f0-9]{6})$': 'deletes a clip (exports.read + owner)',
  'POST ^\\/api\\/me\\/password$': 'password change: a security event (no auth.password_changed row)',
  'DELETE ^\\/api\\/me\\/sessions\\/(?<id>[^/]+)$': 'signs a session out: a security event',
  'POST ^\\/api\\/me\\/sessions\\/revoke-all$': 'signs every other session out: a security event',
  'POST ^\\/api\\/me\\/recovery-codes$': 'new recovery codes: a security event',
});

/**
 * Each filtered list and the test that proves it filters item by item: [test file, words from the test title].
 */
const FILTER_PROOF = Object.freeze({
  'GET ^\\/api\\/nvrs$': ['web-partial-rights.test.js', 'the recorder list shows only the recorders the user may read'],
  'GET ^\\/api\\/nvrs\\/(?<id>[a-f0-9]{8})\\/ptz$': ['web-partial-rights.test.js', 'PTZ answers only for the cameras the user may move'],
  'GET ^\\/api\\/nvrs\\/(?<id>[a-f0-9]{8})\\/recordings$': ['web-partial-rights.test.js', 'a recordings search asks only for allowed cameras'],
  'GET ^\\/api\\/nvrs\\/(?<id>[a-f0-9]{8})\\/events$': ['web-partial-rights.test.js', 'events list only the allowed camera'],
  'GET ^\\/api\\/bookmarks$': ['web-partial-rights.test.js', 'bookmarks and evidence packs are filtered by camera'],
  'GET ^\\/api\\/evidence$': ['web-partial-rights.test.js', 'bookmarks and evidence packs are filtered by camera'],
  'GET ^\\/api\\/alerts\\/stream$': ['web-partial-rights.test.js', 'the alert stream sends each listener only the alerts it may see'],
  'GET ^\\/api\\/nvrs\\/(?<id>[a-f0-9]{8})\\/cameras$': ['tenancy-leak-routes.test.js', 'lists show the shared camera (spec §9.3 F routes)'],
  'GET ^\\/api\\/views$': ['tenancy-leak-routes.test.js', 'within Acme, views null the tiles and tours drop the steps'],
  'GET ^\\/api\\/tours$': ['tenancy-leak-routes.test.js', 'within Acme, views null the tiles and tours drop the steps'],
  'GET ^\\/api\\/clips$': ['tenancy-leak-routes.test.js', 'within Acme, filtered lists show a partial-rights person only their part'],
  'GET ^\\/api\\/alerts$': ['tenancy-leak-routes.test.js', 'within Acme, filtered lists show a partial-rights person only their part'],
});


let t; let routes; let dataDir;

before(async () => {
  t = await openTestDb();
  const orgKeys = createOrgKeys({ db: t.systemFor('src/crypto/org-keys.js'),
    masterKey: { kekId: 'file:v1', version: 1, key: createSecretKey(randomBytes(32)) } });
  dataDir = await mkdtemp(path.join(tmpdir(), 'nvr-meta-'));
  await t.systemFor('src/server.js').system('policy-load', (q) => syncCatalogue(q));
  const platformOrgId = (await t.admin.query(`insert into app.orgs (slug, name, kind, plan_key)
    values ('platform', 'Platform', 'platform', 'internal') returning id`)).rows[0].id;
  const caps = Object.freeze(Object.fromEntries(CAPABILITY_MODULES.map((m) => [m, t.systemFor(m)])));
  const stack = createPostgresStack({ db: t.db, caps, orgKeys, env: { NVR_APP_PUBLIC_URL: 'http://localhost:8787' }, dataDir,
    platformOrgId, authRequired: true, totpForPasskey: true, logger: silent, hasher: createPasswordHasher() });
  const { recorders, views, tours, bookmarks, exportNotes } = stack.repos;
  routes = [...identityRoutes(stack.identity), ...appRoutes({ store: recorders, service: {}, media: {}, views, tours, bookmarks,
    exportNotes, findNvr: () => null, playback: { closeRecorder: async () => {} }, ensureStream: async () => null,
    live: { stats: { summary: () => [] }, keeper: null } })];
});
after(async () => {
  await t?.close();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

const keyOf = (route) => `${route.method} ${route.pattern.source}`;
const isWrite = (route) => route.method !== 'GET' && route.method !== 'HEAD';
const kindsOf = (access) => ['public', 'signedIn', 'legacyAny', 'perm'].filter((k) => access?.[k]);
const permsOf = (access) => [access.perm, ...(access.anyOf ?? []), ...(Array.isArray(access.also) ? access.also : [])]
  .filter((p) => typeof p === 'string');
const knownPerm = (perm) => { try { getPermission(perm); return true; } catch { return false; } };

test('the table is the whole server: identity, org, platform and app routes, no duplicates', () => {
  assert.ok(routes.length > 150, `${routes.length} routes`);
  for (const p of ['/api/auth/sign-in', '/api/platform/orgs', '/api/nvrs', '/api/me/shared']) {
    assert.ok(routes.some((r) => r.pattern.test(p)), p);
  }
  const seen = new Map();
  for (const r of routes) seen.set(keyOf(r), (seen.get(keyOf(r)) ?? 0) + 1);
  assert.deepEqual([...seen].filter(([, n]) => n > 1).map(([k]) => k), []);
});

test('1: every route declares access, of exactly one kind, naming permissions that exist; none is legacy-only', () => {
  const problems = [];
  for (const r of routes) {
    const kinds = kindsOf(r.access);
    if (kinds.length !== 1) problems.push(`${keyOf(r)}: access kinds [${kinds}]`);
    else if (kinds[0] === 'legacyAny') problems.push(`${keyOf(r)}: still LEGACY_ANY`);
    if (r.access?.perm && !('resource' in r.access)) problems.push(`${keyOf(r)}: perm without resource`);
    for (const p of r.access ? permsOf(r.access) : []) if (!knownPerm(p)) problems.push(`${keyOf(r)}: unknown permission ${p}`);
  }
  assert.deepEqual(problems, []);
});

test('2: every write is audited by access.js or its own service, or is on the reviewed list with a reason', () => {
  const unaudited = routes.filter(isWrite).filter((r) => {
    const a = r.access ?? {};
    if (a.selfAudit) return false;
    return !(a.perm && shouldAudit({ perm: a.perm }));
  }).map(keyOf);
  const unreviewed = unaudited.filter((k) => !UNAUDITED_WRITES[k] && !AUDIT_GAPS[k]);
  assert.deepEqual(unreviewed, [], 'audit these writes (a write permission or selfAudit), or review them into UNAUDITED_WRITES');
  const stale = Object.keys(UNAUDITED_WRITES).filter((k) => !unaudited.includes(k));
  assert.deepEqual(stale, [], 'these are audited now or gone: take them off UNAUDITED_WRITES');
});

test('2b: the known audit gaps are closed', {
  todo: 'raw RPC, clip stop/delete and the user\'s own password, sessions and recovery codes write no audit row yet '
    + '(lane A: selfAudit with a service row, or a write permission); see AUDIT_GAPS',
}, () => {
  const open = routes.filter(isWrite).filter((r) => AUDIT_GAPS[keyOf(r)] && !r.access?.selfAudit
    && !(r.access?.perm && shouldAudit({ perm: r.access.perm }))).map(keyOf);
  assert.deepEqual(open, []);
});

test('3: every filtered list names the test that proves it filters item by item', async () => {
  const filtered = routes.filter((r) => r.access?.filter);
  const missing = filtered.map(keyOf).filter((k) => !FILTER_PROOF[k]);
  assert.deepEqual(missing, [], 'name the test that proves these lists filter item by item');
  const problems = [];
  for (const [key, [file, title]] of Object.entries(FILTER_PROOF)) {
    if (!filtered.some((r) => keyOf(r) === key)) problems.push(`${key}: not a filtered route any more`);
    const text = await readFile(path.join(TEST_DIR, file), 'utf8').catch(() => '');
    if (!text.includes(title)) problems.push(`${key}: no test "${title}" in ${file}`);
  }
  assert.deepEqual(problems, []);
});
