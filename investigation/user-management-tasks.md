# User management and multi-tenancy: task list

Written 2026-12-22. It goes with [user-management-spec.md](user-management-spec.md); section numbers (§) refer to
that spec.

## How to read this list

- Each task is about **half a day** for one engineer, done test-first:
  1. write the failing test named in the task;
  2. make it pass;
  3. refactor;
  4. `npm test` green.
- **Needs** lists the tasks that must be merged first.
- **Lane** says which area the task touches. Tasks in different lanes, whose needs are met, can run **in
  parallel** without editing the same files. The "Files" column is the contract: if two tasks list the same file,
  they are not parallel.
- Each **milestone** ends with the app working and deployable. In JSON mode nothing changes for users until M2.
  Each milestone ends with: the full test suite, a code review, a security review (from M2 on), and a deploy only
  with the user's approval, recorded in `vm-footprint.md`.

**Lanes:**

| Lane | Area |
|---|---|
| **POL** | `src/policy/`, `src/features/` |
| **DB** | `src/db/` and its migrations |
| **CRY** | `src/crypto/` |
| **REPO** | `src/repos/`, plus the stores they wrap |
| **ID** | `src/identity/` |
| **WEB** | `src/web/`, `src/app.js`, `src/server.js` |
| **MEDIA** | `src/web/media-proxy.js`, `src/media/`, `src/alerts/talk-proxy.js` |
| **PLAT** | `src/platform/` |
| **AUD** | `src/audit/` |
| **UI** | `public/` |
| **OPS** | `deploy/`, `scripts/`, the docs |

**Sizes** (tasks × half a day): M0 ≈ 8.5 days (17 tasks), M1 ≈ 7.5 (15), M2 ≈ 7.5 (15), M3 ≈ 10 (20),
M4 ≈ 3 (6), M5 ≈ 4.5 (9), M6 ≈ 4 (8), M7 ≈ 3.5+ (7). That is about 48
engineer-days, or roughly 4–5 calendar weeks with three engineers working the lanes in parallel.

---

## M0: Groundwork (no visible change; JSON mode)

The goal: every route is declared and checked by `can()` with the legacy principal; the database layer, crypto,
the pure policy engine and the repository seams exist; nothing the user sees changes.

| ID | Task (the test comes first) | Files | Needs | Lane |
|---|---|---|---|---|
| T0.1 | **Router requires `access`.** Test: `createRouter` throws on a route without `access`; `PUBLIC` and `LEGACY_ANY` constants exist. Give every route the placeholder `access: LEGACY_ANY` so the app still starts. | `src/web/http-utils.js`, `src/web/access-constants.js`, all `src/web/*routes*.js`, `src/web/rpc-route.js` (one mechanical edit each) | – | WEB (**serial:** touches every route file; merge before other WEB work) |
| T0.2 | **Permission catalogue** (§7.1, §7.2) and **role templates** (§7.3). Tests: every key unique; `feature` refers to a catalogue key or is null; templates ⊆ catalogue; Owner = all org perms; no platform perm in an org role. | `src/policy/permissions.js`, `src/policy/roles.js`, `test/policy-permissions.test.js` | – | POL |
| T0.3 | **Feature catalogue and plan presets** (§6.2). Tests: every plan has every key; limits have units; `platform_only` keys are on only in `internal`; `requires` keys exist; no cycles. | `src/features/catalogue.js`, `src/features/plans.js`, `test/features-catalogue.test.js` | – | POL |
| T0.4 | **Entitlements** (§6.1): kill switch → plan → override (with expiry) → parent ceiling → requires, with `source`. Table-driven tests, including a child above its parent and an expired override. | `src/features/entitlements.js`, test | T0.3 | POL |
| T0.5 | **`can()` core** (§8.2 steps 0–2): membership role + user/group/org grants, inheritance org→site→recorder→camera, `NOT_FOUND` vs `PERMISSION_DENIED`, feature layer. Pure; a hand-built snapshot fixture. | `src/policy/can.js`, `src/policy/tree.js`, `test/policy-can.test.js` | T0.2, T0.4 | POL |
| T0.6 | **`can()` constraints:** `valid_from`/`until`, weekly schedules in a time zone (a window over midnight), `ip_allow` (IPv4/IPv6 CIDR), `playbackMaxDays` with union semantics, the `until` obligation. Injected clock. | `src/policy/constraints.js`, `src/policy/can.js`, test | T0.5 | POL |
| T0.7 | **`can()` modes:** support enter/impersonate masks, `SUPPORT_READ_ONLY`, sensitive → `STEP_UP_REQUIRED`, `platformCan`, API-key and share-link sources. | `src/policy/can.js`, `src/policy/platform.js`, test | T0.5 | POL (after T0.6; same file) |
| T0.8 | **Request context and access enforcement, legacy only** (§9.1, §9.2). `context.js` returns the legacy principal and a synthetic snapshot from env flags; `access.js` wraps handlers; `app.js` wires both in. Tests: the whole existing suite is green; `POST /api/nvrs/:id/rpc` is refused when the legacy features say the RPC console is off. | `src/web/context.js`, `src/web/access.js`, `src/policy/legacy.js`, `src/app.js` | T0.1, T0.5 | WEB |
| T0.9 | **DB layer:** a `pg` pool and the PGlite adapter behind one tiny interface (`query`, `tenant`, `system`); `SYSTEM_REASONS`; a source-grep test that only the allowed modules call `system`. Add `pg` (runtime) and `@electric-sql/pglite` (dev). | `src/db/pool.js`, `src/db/pglite-adapter.js`, `src/db/tx.js`, `package.json`, tests | – | DB |
| T0.10 | **Migration runner:** ordered files, a transaction each, checksum table, advisory lock, refusing changed files; `npm run migrate`; a startup "schema matches" check. Test on PGlite with two sample migrations. | `src/db/migrate.js`, `scripts/migrate.js`, test | T0.9 | DB |
| T0.11 | **Test harness:** `withTestDb()` builds a template once per run (migrations applied, `dumpDataDir`), loads it per test file, opens `{extensions: {citext}}`, and makes `SET LOCAL ROLE` part of `tenant()` and `system()`. | `test/helpers/test-db.js` | T0.10 | DB |
| T0.12 | **Envelope crypto** (§3.10): master key file loader (checks 32 bytes and mode 0600 on Linux); DEK wrap and unwrap; AES-256-GCM with AAD; the versioned format; a 10-minute DEK cache. Tests: round trip, a wrong AAD fails, a tampered tag fails, an unknown version fails. | `src/crypto/*.js`, test | – | CRY |
| T0.13 | **Repository seam 1:** move `store.js`, `views.js` and `tours.js` behind `src/repos/{recorders,views,tours}.json.js`, keeping the same method names; callers import from `src/repos/index.js`. Existing tests unchanged and green. | `src/repos/*`, `src/store.js`, `src/views.js`, `src/tours.js`, `src/server.js` | – | REPO |
| T0.14 | **Repository seam 2:** bookmarks, clips + export notes, evidence records, settings backups, live-alert settings. | `src/repos/*`, `src/bookmarks/store.js`, `src/clips/export-notes.js`, `src/evidence/packs.js`, `src/settings-change/backup-store.js`, `src/alerts/alert-settings.js` | T0.13 (same index file) | REPO |
| T0.15 | **Repository contract suites**, one per repository, run against the JSON implementation. Each suite takes a factory, so the Postgres one plugs in later. | `test/contracts/*.js` | T0.14 | REPO |
| T0.16 | **Password hashing** (§10.2): argon2id PHC encode and decode, the RFC 9106 known-answer test, a concurrency semaphore, `needsRehash`, the common-password list and the policy check. | `src/identity/passwords.js`, `src/identity/common-passwords.txt.gz`, test | – | ID |
| T0.17 | **Route `access` declarations with real permissions**, still evaluated by the legacy principal (so no behaviour change): fill in `perm` and `resource` for every route per §9.3, with resolvers (`recorderParam`, `cameraFromStream`, …). The meta-test checks that every declared `perm` exists. | all `src/web/*routes*.js`, `src/web/resolvers.js` | T0.8, T0.2 | WEB (**serial** with other WEB tasks) |

**Parallel plan:**
- Day 1: T0.1 (WEB) ‖ T0.2 → T0.3 (POL) ‖ T0.9 (DB) ‖ T0.12 (CRY) ‖ T0.13 (REPO) ‖ T0.16 (ID).
- Then POL runs T0.4 → T0.5 → T0.6 → T0.7; DB runs T0.10 → T0.11; REPO runs T0.14 → T0.15; WEB runs T0.8
  → T0.17.

**Done when:** `npm test` is green in JSON mode, the app behaves the same, and the image deploys unchanged
(optional).

---

## M1: Postgres data mode (still the legacy principal; Caddy Basic Auth stays)

| ID | Task (the test comes first) | Files | Needs | Lane |
|---|---|---|---|---|
| T1.1 | **Migrations 0001–0003** (§3.2–§3.4, §3.10): helpers, `tenant_rls`, `policy_bump_triggers`, catalogue tables, orgs (depth trigger), sites, org keys, overrides, usage. Tests: the depth-2 rule; one platform org; the schema RLS check of §4.3. | `src/db/migrations/0001-0003*.sql`, `test/db-schema.test.js` | T0.11 | DB |
| T1.2 | **Migration 0004 identity** (§3.6, §3.7). Tests: the grants test (nvr_app has no access to credentials or tokens); a sessions RLS test (one's own rows only). | `0004_identity.sql`, test | T1.1 | DB |
| T1.3 | **Migrations 0005–0006**: access tables, the `users_read` policy, recorders, cameras, grants (composite FKs). Tests: a cross-org FK is refused; the device-ID uniqueness; the last-Owner trigger; policy-version bumps. | `0005_access.sql`, `0006_devices.sql`, test | T1.2 | DB |
| T1.4 | **Migrations 0007–0010**: resources, sharing, platform, audit. Tests: personal views are hidden from others; audit UPDATE/DELETE refused; the RLS backstop over all tenant tables. | `0007-0010*.sql`, test | T1.3 | DB |
| T1.5 | **Catalogue sync at startup:** features, plans, plan features, permissions, built-in roles (idempotent; bumps `platform_state` on change). | `src/features/sync.js`, `src/policy/sync.js`, test | T1.1, T0.2, T0.3 | POL |
| T1.6 | **Org keys service:** create the DEK with the org; cached unwrap; the `encryptField` and `decryptField` helpers with AAD by table, row and column. | `src/crypto/org-keys.js`, test | T0.12, T1.1 | CRY |
| T1.7 | **`recorders.pg.js` + camera upsert** + `byDevice`, `allForKeySync`, `allForScheduler`; `public_id` collision retry; secrets encrypted; the 5 s read cache. The contract suite passes on PGlite. | `src/repos/recorders.pg.js`, `src/repos/cameras.pg.js`, test | T1.3, T1.6, T0.15 | REPO |
| T1.8 | **`views.pg.js`, `tours.pg.js`** with list versions; routes accept `If-Match` and answer `409 STALE`, and a missing header is still accepted in legacy mode. The UI sends `If-Match` (`views.js`, `tours/`). | `src/repos/views.pg.js`, `src/repos/tours.pg.js`, `src/web/routes.js` (view part), `src/web/tour-routes.js`, `public/js/views.js`, `public/js/tours/tours.js` | T1.4, T0.15 | REPO + UI |
| T1.9 | **`bookmarks.pg.js`, `clips.pg.js`, `evidence.pg.js`** (export notes become clip columns). | `src/repos/*.pg.js`, test | T1.4, T0.15 | REPO |
| T1.10 | **`settings-backups.pg.js`** (encrypted records and snapshots) and **`live-alerts.pg.js`**. | `src/repos/*.pg.js`, test | T1.4, T1.6 | REPO |
| T1.11 | **Storage switch:** `NVR_APP_STORAGE`, `*_FILE` secrets, the startup checks of §15.3 (schema version, `nvr_app` is not superuser or owner and has no BYPASSRLS, the master key works); `server.js` builds the Postgres repositories. Test: a PGlite boot through `createApp` serves `/api/nvrs`. | `src/config.js`, `src/server.js`, `src/db/startup-checks.js`, test | T1.7–T1.10 | WEB |
| T1.12 | **JSON → Postgres migration script** (§5.3): idempotent, verifies field by field, prints counts only, writes the marker; the JSON-mode warning on the marker. Test with a fixture data dir covering every file kind. | `scripts/migrate-json-to-pg.js`, `src/migrate-json/*.js`, test | T1.7–T1.10 | OPS |
| T1.13 | **Docker test tier:** `npm run test:pg` runs the integration files against `postgres:18-alpine` (`test/compose.pg.yaml`, a random host port) plus the first race tests (limits, advisory lock). | `test/compose.pg.yaml`, `scripts/test-pg.js`, `package.json` | T1.4 | OPS |
| T1.14 | **Deploy files** (not applied): the compose `postgres` and `postgres-backup` services, `deploy/postgres/init.sql`, the secrets layout, and a `vm-footprint.md` plan section; a restore drill script, tested on the PC. | `deploy/nvr-platform/*`, `deploy/postgres/*` | T1.11 | OPS |
| T1.15 | **Deploy M1** (with approval): §15.2 steps 1–5; checks on the real recorders; footprint log. | VM, `investigation/vm-footprint.md` | T1.11–T1.14 | OPS |

**Parallel plan:**
- DB runs T1.1 → T1.2 → T1.3 → T1.4.
- Meanwhile CRY does T1.6 and POL does T1.5.
- After T1.4: REPO runs T1.7 ‖ T1.9 ‖ T1.10 (separate files; three engineers), then T1.8.
- OPS does T1.13 as soon as T1.4 lands.
- T1.11 → T1.12 → T1.14 → T1.15.

**Done when:** the VM runs `NVR_APP_STORAGE=postgres` with identical behaviour; backups run; a restore has been
drilled.

---

## M2: Identity (sign-in required in Postgres mode; Basic Auth still on)

| ID | Task (the test comes first) | Files | Needs | Lane |
|---|---|---|---|---|
| T2.1 | **Sessions:** create, look up by hash, idle and absolute expiry, `security_version`, rotate, revoke one or all; cookie set and clear (`__Host-nvr_sid` flags). | `src/identity/sessions.js`, `src/identity/cookies.js`, test | T1.2, T0.11 | ID |
| T2.2 | **Throttle and rate limits** (§10.7): per account, IP (/64), email; the backoff; `Retry-After`; a fixed-window helper for other routes. | `src/identity/throttle.js`, test | T1.2 | ID |
| T2.3 | **Proxy trust and client IP** (closes MEDIUM-1): `X-Nvr-Proxy-Secret` checked in constant time; the last `X-Forwarded-For` hop; a request without the secret is refused when `TRUST_PROXY` is on. | `src/web/guard.js`, `src/web/client-ip.js`, test | – | WEB |
| T2.4 | **Sign-in, sign-out, `/api/me`**; `context.js` builds real user principals from the cookie when `NVR_APP_AUTH=required`; dummy-hash timing equality; audit hooks (a stub until T3.10). | `src/web/auth-routes.js`, `src/web/me-routes.js`, `src/web/context.js`, `src/identity/sign-in.js`, test | T2.1, T2.2, T0.16, T0.8 | ID + WEB |
| T2.5 | **TOTP** (`otpauth`): setup, confirm, verify with the replay guard, recovery codes; the `mfa_pending` challenge flow, including `mfa_setup` when the org requires 2FA. | `src/identity/totp.js`, `src/identity/mfa.js`, routes, test | T2.4, T1.6 | ID |
| T2.6 | **Passkeys** (`@simplewebauthn/server`, explicit `supportedAlgorithmIDs`): register, list, rename, delete; usernameless sign-in; challenges in `auth_challenges`. Tests with recorded virtual-authenticator responses. | `src/identity/webauthn.js`, routes, test | T2.4 | ID (parallel with T2.5: separate files, except `auth-routes.js`; split that into `auth-mfa-routes.js` and `auth-passkey-routes.js`) |
| T2.7 | **Step-up:** `POST /api/auth/step-up`; `access.js` gives `401 STEP_UP_REQUIRED` for sensitive permissions; passkey-only step-up for the listed platform actions. | `src/identity/step-up.js`, `src/web/access.js`, test | T2.4, T0.7 | ID + WEB |
| T2.8 | **Email outbox:** `enqueue` in the caller's transaction; the worker with `skip locked` and backoff; the `dev` mailer (0600 file, no links in the log); templates. | `src/identity/email/*`, test | T1.6, T1.2 | ID |
| T2.9 | **Verify email, forgot and reset password, change email** (always `202`; tokens single-use; `security_version` bump; notification emails). | `src/identity/recovery.js`, routes, test | T2.8, T2.4 | ID |
| T2.10 | **Bootstrap** (§11.1): `scripts/bootstrap.js` (one-time, prints the link to the terminal only); `/api/setup/:token`; forced TOTP; becomes Super Admin of the platform org. | `scripts/bootstrap.js`, `src/platform/bootstrap.js`, test | T2.5, T1.5 | PLAT |
| T2.11 | **UI sign-in:** password, 2FA step, passkey button, forgot and reset pages, setup page; `api.js` sends to sign-in on 401 with a return hash. Built against a mocked API first. | `public/js/auth/*`, `public/js/api.js`, `public/index.html`, styles | (API contract from §12.1) | UI |
| T2.12 | **UI re-auth dialog** (on `STEP_UP_REQUIRED`, then retry once). | `public/js/auth/step-up-dialog.js`, `public/js/api.js` | T2.11 | UI |
| T2.13 | **UI account page:** profile, password, TOTP QR (`qr-draw.js`) and recovery codes, passkeys, sessions and "sign out everywhere". | `public/js/account/*`, `public/js/router.js` | T2.11 | UI |
| T2.14 | **Identity security tests** (§14.5): timing, fixation, expiry, throttling, TOTP replay, WebAuthn negatives, no secrets in logs. | `test/identity-security.test.js` | T2.4–T2.9 | ID |
| T2.15 | **Security review + deploy M2** (with approval): §15.2 step 6; `NVR_APP_AUTH=required`, Basic Auth still on; bootstrap the first super admin with the user. | VM, footprint | all of M2 | OPS |

**Parallel plan:**
- ID does T2.1 ‖ T2.2, then T2.4, then T2.5 ‖ T2.6 (two engineers), then T2.8 → T2.9.
- WEB does T2.3 straight away.
- UI does T2.11 → T2.12 ‖ T2.13 from day 1, against mocks.
- PLAT does T2.10 after T2.5.

**Done when:** signing in (with 2FA) is required on the VM, behind Basic Auth; everything else is as before (the
user is the platform org's Owner).

---

## M3: Orgs, roles, enforcement everywhere, audit (then Basic Auth goes)

| ID | Task (the test comes first) | Files | Needs | Lane |
|---|---|---|---|---|
| T3.1 | **Snapshot loader** (§8.4): org, entitlements (with the parent), the resource tree, membership, groups, grants, roles expanded; the subject orgs of org grants. Tests against fixture orgs on PGlite. | `src/policy/snapshot.js`, test | T1.4, T0.7 | POL |
| T3.2 | **Snapshot cache + version validation** (one query per request) and a test for each bump trigger (grant revoked → next request denied; plan change; kill switch). | `src/policy/cache.js`, test | T3.1 | POL |
| T3.3 | **Request context for real principals:** active org (session, or `X-Nvr-Org` validated), `ctx.can`, the DB scope from the decision (`orgIds`, `writeOrgId`); 401, 403 and 404 bodies with codes. | `src/web/context.js`, `src/web/access.js`, test | T3.2, T2.4 | WEB |
| T3.4 | **Tenancy fixtures** (§14.3) built through services, plus the hand-written "intended rights" table. Can start early, against the service interfaces. | `test/fixtures/tenancy.js`, `test/fixtures/intended-rights.js` | T1.4 (finishing needs T3.11) | POL/test |
| T3.5 | **Enforce group A** (core recorder routes in `routes.js`, `health-routes.js`, `rpc-route.js`, `certificate-routes.js`): list filtering, camera filtering, `live.hd` on snapshots, logs and diagnostics platform-only. | those files | T3.3, T0.17 | WEB (**one engineer per file group**) |
| T3.6 | **Enforce group B:** recordings, playback (the session-owner binding in `playback-streams.js`), events, previews, `playbackFrom` clamping. | `recording-routes.js`, `event-routes.js`, `preview-routes.js`, `src/recordings/playback-streams.js` | T3.3 | WEB |
| T3.7 | **Enforce group C:** clips, exports, evidence (`exportedBy` from the user, `created_by`), bookmarks (own vs manage). | `clip-routes.js`, `evidence-routes.js`, `bookmark-routes.js` | T3.3 | WEB |
| T3.8 | **Enforce group D:** views (null tiles, personal views), tours, alerts + the SSE per-subscriber filter, live-stats and presence, settings-change routes. | `routes.js` (views part), `tour-routes.js`, `alert-routes.js`, `src/alerts/event-feed.js`, `live-routes.js`, `settings-change-routes.js` | T3.3, T3.5 (shares `routes.js`) | WEB |
| T3.9 | **Media WebSocket enforcement** (§9.4 steps 1–5, 7): the principal on upgrade, stream parsing, live, HD and playback owner, leases + the 30 s re-check, the per-org stream counter, close codes 4401 and 4403. | `src/web/media-proxy.js`, `src/web/upgrade-auth.js`, `src/app.js` (upgrade wiring) | T3.3 | MEDIA |
| T3.10 | **Talk enforcement + WebRTC offer filter** (`live.lowLatency`): a client-frame parser in `ws-frames.js`. | `src/alerts/talk-proxy.js`, `src/media/ws-frames.js`, `src/web/media-proxy.js` | T3.9 | MEDIA |
| T3.11 | **Audit module:** `audit.write` (redaction), automatic audit of writes and denials in `access.js`, `GET /api/orgs/:org/audit` with cursor paging. | `src/audit/*`, `src/web/access.js`, `src/web/audit-routes.js`, test | T3.3 | AUD |
| T3.12 | **Orgs, members, roles API** (§12.2–§12.3): org get and patch, members list, patch and remove (no escalation, last Owner), roles CRUD (⊆ entitled ∩ caller), `GET /api/permissions`. | `src/tenancy/*`, `src/web/org-routes.js`, `member-routes.js`, `role-routes.js`, test | T3.3, T3.11 | WEB (new files: parallel with T3.5–T3.8) |
| T3.13 | **Invitations:** create, resend, revoke, show, accept (email match, sign-up path), `limit.members`, emails. | `src/identity/invitations.js`, `src/web/invitation-routes.js`, test | T3.12, T2.8 | ID |
| T3.14 | **Capability document** (§8.5) + the `X-Nvr-Policy` header + `PUT /api/me/active-org`. | `src/policy/capabilities.js`, `src/web/me-routes.js`, test | T3.3 | POL |
| T3.15 | **UI capabilities:** `caps.js`, `data-cap`/`data-perm` on the existing controls (nav, Live tile tools, recordings, settings, admin switch, write-gate reasons); the `api.js` error codes. | `public/js/caps.js`, many `public/js/*` (attribute edits), `public/js/admin.js`, `public/js/write-gate.js` | T3.14 | UI (**serial** among UI tasks that touch the same screens) |
| T3.16 | **UI org switcher + members page + invitations** (overflow-safe action menus). | `public/js/org/*`, `public/js/settings/members.js`, `public/js/sidebar.js` | T3.15, T3.12 | UI |
| T3.17 | **UI roles editor.** | `public/js/settings/roles.js` | T3.15, T3.12 | UI (parallel with T3.16) |
| T3.18 | **UI audit viewer.** | `public/js/settings/audit.js` | T3.11, T3.15 | UI (parallel) |
| T3.19 | **Cross-tenant leak suite** (§14.4 points 1–3, 8, 9) + the route meta-tests (`filter: true` calls `ctx.can`). | `test/tenancy-leak.test.js`, `test/route-meta.test.js` | T3.4–T3.10, T3.12 | test |
| T3.20 | **Security review + deploy M3** (with approval); 3-day soak; then **remove Caddy Basic Auth** (§15.2 steps 7–8). | VM, Caddyfile, footprint | all of M3 | OPS |

**Parallel plan:**
- POL: T3.1 → T3.2 → T3.14.
- WEB: T3.3, then four engineers can take T3.5 ‖ T3.6 ‖ T3.7 ‖ T3.12 (T3.8 after T3.5, because of
  `routes.js`).
- MEDIA: T3.9 → T3.10.
- AUD: T3.11.
- Tests: T3.4 is written from the start.
- UI: T3.15 → (T3.16 ‖ T3.17 ‖ T3.18).

**Done when:** every route and media path enforces `can()`; the leak suite is green on PGlite and Docker Postgres;
Basic Auth is removed after the soak.

---

## M4: Plans, entitlements and limits (platform side)

| ID | Task (the test comes first) | Files | Needs | Lane |
|---|---|---|---|---|
| T4.1 | **Counted limits** inside the creating transaction (recorders, members + invitations, views, links, keys) with `409 LIMIT_REACHED`; cameras over the limit marked not viewable. Race tests in the Docker tier. | `src/tenancy/limits.js`, the creating services, test | T3.12 | POL |
| T4.2 | **Metered limits:** export minutes and storage bytes counters (on completion and deletion); the export pre-check. | `src/tenancy/usage.js`, `src/web/clip-routes.js`, `src/evidence/packs.js` | T4.1 | POL |
| T4.3 | **Platform features API:** catalogue, plans and plan features, per-org overrides (reason, expiry), kill switches (passkey step-up); audit; `platform_state` bumps. | `src/platform/features.js`, `src/web/platform-routes.js`, test | T3.11, T2.7 | PLAT |
| T4.4 | **Platform orgs API:** list and search, create (with an owner invitation), change plan, status and parent; usage. | `src/platform/orgs.js`, `src/web/platform-routes.js` | T4.3 (same routes file) | PLAT |
| T4.5 | **UI platform console:** shell, orgs list and tree, the org page with the entitlements table (plan / override / effective / source). | `public/js/platform/*`, `public/js/router.js` | T4.4 | UI |
| T4.6 | **UI feature matrix editor + kill switches + "Not in your plan" hints + the usage page.** | `public/js/platform/features.js`, `public/js/settings/usage.js` | T4.5 | UI |

**Done when:** we can sell a customised plan: switch any feature per org with a reason, see the effect at once,
and limits hold under concurrency.

---

## M5: Platform staff and support access

| ID | Task (the test comes first) | Files | Needs | Lane |
|---|---|---|---|---|
| T5.1 | **Staff model:** platform roles, org scope (all or list, `include_children`), the staff API; the "2 Super Admins with passkeys" checks. | `src/platform/staff.js`, routes, test | T4.3 | PLAT |
| T5.2 | **"Enter organisation":** support session create, end and expiry (job), session rotation, read-only default, elevation with step-up; the snapshot uses staff rights. | `src/platform/support-sessions.js`, `src/policy/snapshot.js`, test | T5.1 | PLAT |
| T5.3 | **Impersonation:** the target's rights, masks (no sensitive actions, no account pages), the time limit, staff can't impersonate staff. | `src/platform/support-sessions.js`, `src/policy/can.js` | T5.2 | PLAT |
| T5.4 | **Dual-visibility audit** for support sessions; the email to org Owners at start; the org can end a session. | `src/audit/*`, `src/web/org-routes.js` | T5.2, T3.11 | AUD |
| T5.5 | **Approval workflow:** requests, approve, deny, expiry, "used"; the org setting gated by `support.approvalRequired`; emails. | `src/platform/approvals.js`, `src/web/approval-routes.js`, test | T5.2 | PLAT |
| T5.6 | **Break-glass:** passkey step-up, the reason, 60 minutes, notifications, the red banner flag. | `src/platform/break-glass.js`, test | T5.5 | PLAT |
| T5.7 | **UI support banner + "enter" and "view as" dialogs + staff page + support sessions list.** | `public/js/platform/support/*`, `public/js/shell.js` (banner slot) | T5.3 | UI |
| T5.8 | **UI org-side support access:** sessions, approval requests, the setting. | `public/js/settings/support-access.js` | T5.5 | UI |
| T5.9 | **Leak suite for staff** (§14.4 point 6); security review; deploy. | `test/tenancy-leak.test.js` | T5.1–T5.6 | test/OPS |

**Done when:** the super admin and staff can enter orgs and view as users within their scope, with banners, both
audit logs, approvals and break-glass.

---

## M6: Sharing (sites, groups, grants, cross-org, guest links)

| ID | Task (the test comes first) | Files | Needs | Lane |
|---|---|---|---|---|
| T6.1 | **Sites API + recorder site assignment** (`recorders.manage` on both sites); UI in org settings. | `src/tenancy/sites.js`, `src/web/site-routes.js`, `public/js/settings/sites.js` | T3.12 | WEB + UI |
| T6.2 | **Groups API + UI.** | `src/tenancy/groups.js`, `src/web/group-routes.js`, `public/js/settings/groups.js` | T3.12 | WEB + UI (parallel with T6.1) |
| T6.3 | **Grants API:** validation (zod), no escalation, schedules (time zones checked), IP lists, `playbackMaxDays`, the feature gates per field. | `src/tenancy/grants.js`, `src/web/grant-routes.js`, test | T3.12 | WEB |
| T6.4 | **Cross-org grants + share by email + "Shared with me"** (`GET /api/me/shared`, `GET /api/nvrs` including shared items with `org`). | `src/tenancy/grants.js`, `src/web/me-routes.js`, `src/web/routes.js` (list) | T6.3 | WEB |
| T6.5 | **UI share dialog** (who, what, when with a weekly grid, where, how far back) and "people with access", with inherited grants marked. | `public/js/share/*` | T6.3 | UI |
| T6.6 | **Guest links:** API, `/s/:token`, the password page, the guest session, revocation, `limit.guestLinks` and `limit.guestLinkDays`. | `src/tenancy/share-links.js`, `src/web/share-routes.js`, test | T6.3 | WEB |
| T6.7 | **UI guest view (`#/guest`) + the link management tab.** | `public/js/guest/*`, `public/js/share/links.js` | T6.6, T6.5 | UI |
| T6.8 | **Leak suite for sharing** (§14.4 points 4, 5, 8); e2e: share a camera with a schedule; a guest link. Security review; deploy. | tests | T6.1–T6.7 | test/OPS |

---

## M7: Integrators and machine access (later; order to be confirmed)

| ID | Task | Needs |
|---|---|---|
| T7.1 | Child orgs API (`customers.manage`, `limit.customerOrgs`), integrator entry into children, the reseller override API capped by the parent. | M4, M5 |
| T7.2 | Integrator fleet view across children (health summary). | T7.1 |
| T7.3 | API keys: API, bearer auth in `context.js`, rate limit, UI. | M3 |
| T7.4 | OIDC (Google, Microsoft) with `openid-client`; `security.sso` enforcement. | M2 |
| T7.5 | `live.audio` enforced on the server: a per-stream variant without audio in go2rtc. | M3 |
| T7.6 | Self-service sign-up (if decided, open question Q3) with the personal org and the Free plan. | M2, M4 |
| T7.7 | Recorder transfer between orgs (Phase 3 of the platform plan: issued IDs, per-recorder ISUP keys, QR setup). | M6 |

---

## Cross-cutting rules for every task

- A route added or changed must carry an `access` declaration; the leak suite covers it automatically.
- New SQL goes in a new migration file; an applied migration is never edited.
- No secrets in logs. Any new log line near identity code is checked by the "no secrets in logs" test.
- Keep the user-facing words in plain English, consistent with the app.
- Each milestone's deploy is recorded in `investigation/vm-footprint.md`, and is done only with the user's
  approval.

---

## Notes carried into M1 (from the M0 DB lane, 2026-12-22)

- **Migration runner owns the `app` schema.** The runner creates schema `app` and `app.schema_migrations` itself. Therefore:
  - T1.1's `0001_base.sql` must use `create schema if not exists app`, not `create schema app authorization nvr_owner`.
  - The prod `deploy/postgres/init.sql` must give `nvr_owner` CREATE on the database.
- **Role and settings switching.** The role switch is `set_config('role', $1, true)`. Role, `statement_timeout` (tenant 5 s, system 30 s) and the `app.*` settings are set in one parameterised statement. pg runs in extended protocol only.
- **`SYSTEM_CALLERS` placeholders.** It lists paths that don't exist yet: `src/identity/sign-in.js`, `src/tenancy/share-links.js` and `src/identity/email/outbox.js`. Adjust them when those modules land.
- **Password hashing when busy.** At most 4 hashes run at once and 256 can wait. Beyond that, hashing throws `PASSWORD_HASH_BUSY`, and the sign-in route must answer 503.
- **Today's data goes to the MoreYeahs org,** not the platform org (spec §16.3).
