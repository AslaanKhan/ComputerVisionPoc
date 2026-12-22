# User management: where we are (saved 2026-12-22)

**Working mode from now on (the user's instruction):**
- One thing at a time, with at most two streams: the main thread and one sub-agent.
- Dev work only for now.
- Each part of the module is tested once it is finished: that part's own test files, not the whole suite.
- The full `npm test` / `npm run test:pg` and the VM deploy come after all parts are done.

The build itself (M0–M7 in `user-management-tasks.md`) is finished. What follows are the fixes from the five independent reviews (code, security and screens-vs-server) and the screens the plan expects that were never built.

## Done (committed)

| Area | Done |
|---|---|
| Sign-in | Platform staff must use a second factor (`705bd14`). Require-2FA on every request, members and outsiders (`21156e4`). Password change counts against the sign-in throttle (`52ec259`). An org admin's reset link is refused for someone another org shares with (`118f599`). |
| Access and video | Exports, playback, previews and events keep to the playback window (`a751904`). Recorder connection details only for recorders.manage (`0ec25e7`). Previews list only the caller's recorders (`ddbd929`). Per-org caps on alert listeners and talk (`800cef7`). Evidence exporter named from the account (`32b13c2`). X-Nvr-Org can't move a support session (`5bef1a7`). |
| Platform and permissions | Only membership-held rights can be given; no self-grants; weakening and revoking need the rights (`3bf16d4`). Tighter recorder transfer (`dbb315d`). Every support-session read audited (`4a24233`). Only all-org staff change plans (`8d7ad0a`). Support session ends with its sign-in (`92ca1ad`). |
| Database | The JSON migration moves data only into the MoreYeahs org it made; slug reserved (`d46d584`). |
| Screens vs server | View as and break glass (`364ef7e`). View guest links by slug (`8bbd933`). SSO lock-out (`1b32a06`). OIDC second step (`540ea86`). Blocked-network notice (`7e337a2`). Sharing/groups pickers (`c9e1e60`). CIDR host bits (`873dd4a`). Groups ESCALATION (`18f6f00`). Views/tours VALIDATION issues (`e6830eb`). |
| New screens | New organisation (`5bbf6b5`), Move organisation (`fbf0b2a`), API keys (`143dcc1`), Platform audit log (`ca1de4b`). |
| Earlier today | PATCH /api/me refuses impersonation (`fbe1c17`). One-session deploy plan (`8db029b`, vm-footprint §15.4a). |

## In progress (uncommitted in the working tree; finish these first)

| Item | Files |
|---|---|
| Integrator customer pages | `public/js/org/org-api.js` (createChild, setChildOverride, clearChildOverride, fleet), new `customer-dialogs.js`, new `customers-model.js` |

## Remaining, in the proposed order (one part at a time)

1. **Platform and permissions**
   - ~~**HIGH:** a suspended member keeps camera access through group grants, and through direct grants when the org shares outside.~~ **Done:** the rule in `705bd14`, tests `review-policy-fixes.test.js` plus `12827f0` (removal revokes their grants; L4 updated).
   - ~~Members of a suspended or deleting org keep grants other orgs gave that org.~~ **Done:** rights.js plus SHARES_WITH_USER `so.status = 'active'`; tested in `review-policy-fixes.test.js`.
   - ~~Elevate must honour the org's approval.~~ **Done:** `12c983b` (202 until approved, then the approval is spent; banner handles it).
   - ~~The capability document only for live grants or members; break-glass notice for members only.~~ **Done:** `26cf0aa`.
   - ~~Integrator customer plans capped at the integrator's limits.~~ **Done:** `b27116c`. **Part 1 complete.**
2. **Sign-in**
   - ~~Email change cancelled on reset or sign-out-everywhere.~~ **Done:** `ea45cff` (also on a password change or a 2FA change).
   - ~~No control characters in names or email subjects.~~ **Done:** `c50a77b` (display, invitation, bootstrap, org, site, group, role, API key and passkey names; every subject made one line).
   - ~~Passkey removal honours require-2FA.~~ **Done:** `771156a` (409 MFA_REQUIRED; the account page explains it, for TOTP too).
   - ~~A removed member's API keys revoked.~~ **Done:** `7967621` (revoked on removal or leaving; paused while suspended; keys made by staff or an integrator unaffected; spec §12.3). Part 2 suites: 591 tests, 590 pass, 1 skipped. **Part 2 complete.**
3. **Access and video**
   - ~~View guest links keep the cameras they were made with.~~ **Done:** `b0d6d80` (migration 0032, `share_links.view_cameras`; a camera added to the view later never reaches the link).
   - ~~The creator can stop their own clip and edit their own bookmark.~~ **Done:** `888279a` (also: own clips always listed; an export's maker kept in `clips.created_by`; and PUT/DELETE bookmark on Postgres no longer fails with NO_SCOPE for everyone).
   - ~~Revoked sockets fully closed.~~ **Done:** `3f83926`.
   - ~~The stream lease taken only after the proxy accepts.~~ **Done:** `3d9167d` (place reserved when judged, counted and audited on 101).
   - ~~Rate limits on PTZ and the camera list.~~ **Done:** `9383848` (PTZ 20/s per user; camera list 10 at once per person and recorder, then one per 3 s).
   - ~~The `NVR_APP_BLOCK_PRIVATE_TARGETS` setting, off by default.~~ **Done:** `aa41787` (turning it on for the VM is the user's decision). Part 3 suites: 609 tests, 608 pass, 1 skipped. **Part 3 complete.**
   - Found on the way, for later: (a) **done in part 5, `1aa8e90`:** in Postgres mode a live clip has no `app.clips` row (only exports write notes), so a guest link to a live clip is refused as "does not exist"; and a live clip's maker is remembered only while the server runs. (b) `tenancy-leak-routes.test.js` "point 1" once failed with 429 on invitation accept when run alongside many files; it passes alone and in the part 3 run. Check in the full run (part 7).
4. **Database hardening**
   - ~~Usage limits reserved up front (parallel exports can't overshoot).~~ **Done:** `5b1ca42` (exports, live clips and evidence packs hold their minutes and expected size, in memory per org, until they end; settled to the real amount or given back; spec §6.3).
   - ~~tx-guard quoted identifiers.~~ **Done:** `ae06107` (`"set_config"(…)` and `U&"…"` refused before they run).
   - ~~Audit insert policy.~~ **Done:** `3ea2de0` (migration 0033: nvr_app writes only its write org's rows; platform-visible ones only for a support session of that org; rows of no org through the audit module's capability; a write without a transaction only in the caller's scope; spec §3.12).
   - ~~Migrations refused out of order.~~ **Done:** `0d3aa2e` (gaps are fine; spec §3.13).
   - ~~`shared_with_me()` checks the subject org's status.~~ **Done** earlier: migration 0030 in `705bd14`, tested in `review-shares-active.test.js`.
   - ~~SYSTEM_CALLERS listed per file.~~ **Done:** `88abc5a` (no folders; `alert-hub.js`, `break-glass.js` and `src/jobs/` dropped, as they never call system(); a test checks each listed file uses each of its reasons).
   - Part 4 checks: full `npm test` 2912 tests, 2904 pass, 0 fail, 8 skipped; `npm run test:pg` 341 tests, 339 pass, 2 fail, neither from part 4 (below). **Part 4 complete.**
   - Found on the way, for later: (c) `platform-contract.test.js` "4: plan limit back to Off" fails on real Postgres only: `limit_value` comes back as the string `'5'` there (bigint), the number 5 on PGlite; goes with the plan limit "Off" item in part 5. (d) `background-writes-pg.test.js` "once org B pins the certificate" timed out once in the full Postgres run and passes alone (mock CP Plus dial under load); check again in part 7. (e) The `retention` system reason has no module now (the retention job is not built); its tests borrow `platform-console`.
5. **Screens vs server**
   - ~~Role editor field errors.~~ **Done:** `d135cce`.
   - ~~Audit CSV day rounding.~~ **Done:** `1e38d3a` (whole local days).
   - ~~Plan limit "Off".~~ **Done:** `f49eb93` (a number / no limit / Off; also fixes (c) below: `limit_value::int`).
   - ~~Reason caps of 500.~~ **Done:** `20aaf24` (kill switch and staff removal take 500; others 300).
   - ~~VALIDATION issues in the platform overrides.~~ **Done:** `c5fca90` (each refusal names its field; orgs.js already did).
   - ~~Evidence guest-link wording.~~ **Done:** `47aae8d`.
   - ~~Setup page name prefill.~~ **Done:** `56e25cb` (GET /api/setup/:token; an expired link says so before the form).
   - ~~API keys of a suspended maker.~~ **Done:** `ab7f3cd` (the list marks them Paused).
   - ~~A live clip has no `app.clips` row ((a) from part 3).~~ **Done:** `1aa8e90` (noted when it starts and when kept: a guest link to it works, its maker outlives a restart; an evidence pack from a live clip now gets the camera, not the stream number).
   - ~~Auth mock (item 22).~~ **Done:** `b5ff79e`. It showed two UI faults, fixed: the account page never showed a refused new password under its field (`next`); a refused passkey at step-up said "password or code".
   - ~~Org mocks (item 23).~~ **Done:** `1c03213`. VALIDATION with field paths, NOT_IN_PLAN, NOT_AN_INTEGRATOR, session names, the permission catalogue built from the real one. It showed one UI fault, fixed: Support access replaced the server's "View as" name, so people without members.read saw "a member".
   - ~~Platform mock (item 24).~~ **Done:** `9234d5b` (202 expiresAt, 204 override clear, staff removal without data, elevate answers the session; the fake DOM gains closest()).
   - Part 5 checks: full `npm test` 2934 tests, 2926 pass, 0 fail, 8 skipped; `npm run test:pg` 341 tests, 340 pass, 1 fail: (d) again (below). (c) passes now. **Part 5 complete.**
   - (d) again: `background-writes-pg.test.js` "once org B pins the certificate" fails in the full Postgres run ("condition not met in time" after 15 s) and passes alone (6/6). Twice in a row now: in part 7, fix the test's wait under load rather than only checking it again.
6. **Missing screens**
   - ~~Integrator customer pages.~~ **Done:** `cf9e227`. Settings → Customers: each customer with plan, usage and health (fleet totals), New customer (the Owner's link shown once; a plan above one's own names each limit under Plan), Features… within one's own plan (set, or give back their plan's value), Open… (read-only entry). The org mock answers the customer routes from the real catalogue and plans.
   - ~~Recorder transfer.~~ **Done:** `4e85819`. Sites → a recorder → Hand over…: organisation and site, what goes and what we lose, a tick, then the move; refusals in plain words. **Added a server route** `GET /api/nvrs/:id/transfer-targets` (read only, its own system capability): the site list answers only for the org a request acts in, so the dialog had no way to offer another org's sites. Also: staff signed in with a password alone are asked to confirm it's them instead of being told the target isn't their customer.
   - ~~Linked sign-ins.~~ **Done:** `f34bc98`. Account → Google and Microsoft sign-in, left out until the server names a provider. Link always asks the person to confirm it's them first: the start route needs a recent sign-in and is a page the browser opens, so a refusal there would show raw JSON.
   - Part 6 checks: full `npm test` 2964 tests, 2955 pass, 1 fail, 8 skipped; `npm run test:pg` 346 tests, 345 pass, 1 fail. The one failure in both is (d) (below), which passes alone (6/6) and touches nothing part 6 changed. It now fails in the plain run as well, not only the Postgres one: part 7 fixes its wait. **Part 6 complete.**
7. **Then:**
   - ~~Hand-over to any customer (the user's decision).~~ **Done:** `aa888e8`. Whoever holds customers.manage in the integrator (as a member) may hand a recorder to any site of an active customer; a suspended customer is refused.
   - ~~(d) and tenancy-leak-routes point 1.~~ **Done:** `88f6dc2`. (d): the mock recorder's 20 ms "speak first" timer still fired after the preamble was answered, writing plaintext into the TLS link (2 of 16 loaded runs failed before, 0 of 24 after). Point 1: about 48 opens of the public invitation page from one address against a limit of 30 a minute; the counter is cleared before each compared pair.
   - ~~A short second check of the security fixes.~~ **Done:** every earlier fix confirmed in the current code. Six findings in the new transfer code, all fixed in `54dd02e`, each with a test that fails on the old code: T-1 HIGH (staff without a second factor or out of scope saw other orgs in the targets list), T-2 the target org's require-2FA, T-3 support sessions, T-4 suspended targets for staff, T-5 checks inside the move's transaction, T-6 the cap before the scope filter.
   - ~~The full test runs (S0) on `54dd02e`.~~ `npm run test:pg` 353/353; `selftest.sh` PASS (cleaned up); the CSP hash matches the Caddyfile. `npm test`: the first run had one file-level failure, `identity-mfa.test.js` (its process ended after the first test, with no error printed); it passes alone (3 of 3) and in 16 runs under load, and the full rerun passed: 2972 tests, 2964 pass, 0 fail, 8 skipped (lowest free memory during it 2.4 GB, so likely a process lost under memory pressure; not proven). The PC end-to-end check in S0 (the real server in Postgres mode with a mock recorder, in a browser) is not done: it would mean running `src/server.js`, which is not run outside the VM; the test deploy, with its 2-minute rollback, is that check.
   - ~~The one-session VM deploy (§15.4a; log in §15.4b of `vm-footprint.md`).~~ **Done 2026-12-22, approved by the user:** S1 (Postgres beside the app, proxy secret, image `vm-20261222d`, backup and restore drill PASS), S2 (JSON → Postgres into MoreYeahs: verified identical; CP Plus writes kept as an override) and S3 (super admin `admin@moreyeahs.com`, sign-in required, Basic Auth kept). One wrong try of mine in S3 (the auth overlay before the bootstrap: the app refuses that by design; about 50 s down behind Basic Auth, put back at once). Both recorders online throughout apart from the restarts. The user needs no separate MoreYeahs admin for now. **Part 7 complete.**
   - ~~Audit rows of camelCase permissions lost (found on the VM after S3).~~ **Fixed** (`87ea47c`) and **deployed** (image `vm-20261222e`): route rows are named after the permission; `apiKeys.manage`, `shareLinks.manage`, `grants.crossOrg`, `recorders.approveCertificate` failed the lower-case check (the requests worked, the rows were lost). `actionOf()` in `src/audit/entry.js` writes `api_keys.manage` etc.; `npm test` 2973 tests, 0 fail, 8 skipped.
   - ~~S5, Basic Auth removed.~~ **Done 2026-12-22** at the user's request (a test server with no real users, so no 3-day soak). The app's own sign-in is the only login now.
   - Next (each needs the user's approval): the S4 checks of M3–M6 by use; S6 (the domain).

**Not in scope:**
- T7.5 `live.audio`;
- T7.6 self-service sign-up (invitation-only);
- the T7.7 gateway parts;
- domain, email provider, passkeys and OIDC configuration.
