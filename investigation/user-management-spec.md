# User management and multi-tenancy: technical design

Written 2026-12-22. Status: **design, nothing built**. It turns §2, §3, §6a and §7 of
[multi-tenant-plan.md](multi-tenant-plan.md) into something engineers can build task by task with TDD.
The ordered task list is in [user-management-tasks.md](user-management-tasks.md).

Contents:
1. Decisions in one page
2. Architecture: modules, storage modes, processes
3. Data model (PostgreSQL DDL)
4. Row-Level Security and the tenant context
5. Today's data: `org_id` on every resource, and the JSON → Postgres migration
6. Feature catalogue, plans and limits
7. Permissions and role templates
8. The policy engine: `can()`
9. Enforcement points (every route, media, files, devices)
10. Identity: accounts, sign-in, 2FA, sessions, email
11. Super admin, platform staff and support access
12. Management API
13. UI
14. Testing strategy (with the PGlite spike results)
15. Rollout, VM deployment and rollback
16. Risks and open questions

---

## 1. Decisions in one page

| Topic | Decision | Why |
|---|---|---|
| Shape | **Modular monolith**: new folders `src/db`, `src/tenancy`, `src/identity`, `src/policy`, `src/features`, `src/audit`, `src/platform`, `src/crypto` inside the existing app. One process for now. | Same as the plan's §5. Scale-out (Phase 4) splits processes later; the module edges are drawn now. |
| Database | **PostgreSQL 18** (`postgres:18-alpine`, 18.7 today), driver **`pg`** (8.23), **plain SQL migration files** with a ~100-line runner of our own. No ORM, no query builder. | `pg` is the standard driver (one runtime dependency tree of 11 small packages). Plain SQL keeps RLS, policies and triggers readable. Postgres 19.0 also exists, but a `.0` release is not what we want in production; we use no 19-only feature. |
| Tenant safety | `org_id` on every tenant row, **composite foreign keys `(org_id, id)`** so a row can never point into another org, and **Row-Level Security, forced**, as the second lock. The app connects as a role that cannot bypass RLS. | A missed `WHERE` can't leak across tenants (plan §5). |
| Privileged paths | A second DB role `nvr_system` (BYPASSRLS) used only through `db.system(reason, fn)` with a fixed list of reasons (sign-in lookups, device lookups by connectors, the policy loader, platform console, jobs). A test fails if any other module calls it. | Some lookups are cross-tenant by nature (a session token, a device dialling in). Keeping them in one greppable door is safer than weakening policies. |
| IDs | `uuidv7()` primary keys. Recorders keep an 8-hex `public_id`, unique across the platform, because it is baked into stream names (`nvr_<id>_<stream>`), URLs, the UI and go2rtc. | No change to the media path or deep links. |
| Storage modes | `NVR_APP_STORAGE=json` (today, default) or `postgres`. Both sit behind the same repository interfaces. In JSON mode the app runs exactly as today with one implicit org and one implicit "local admin". | The app stays deployable at every step; Postgres is switched on per environment. |
| Authorization | One pure function `can(principal, permission, resource, context)` over a cached **policy snapshot** per (principal, org), checked against version counters on every request. Every route declares its `access`, and **a test fails if a route has no declaration**. | One place decides; nothing is forgotten when routes are added. |
| Three layers | Platform kill switch → org entitlement (plan + overrides, capped by the parent org) → person's permission (role + grants). All must say yes. Features are judged on the org that **owns the resource**. | §6a.1. |
| Allow-only | Grants only add rights; there are no "deny" grants in v1. A grant is never wider than its role, and an org-to-org grant is capped by each member's own role in their org. | Simpler to reason about, and easy to explain to customers. |
| Sessions | Opaque random token in a `__Host-` cookie; only its SHA-256 is stored in Postgres. Idle 7 days, absolute 30 days, step-up (sign in again) within 10 minutes for sensitive actions. | ASVS L2 V3; video walls stay signed in. Redis comes in Phase 4. |
| Passwords | **Node's built-in `crypto.argon2`** (argon2id, m=19 MiB, t=2, p=1), stored as a PHC string. No library. | Verified: added in Node 24.7.0, no stability marker of its own (so it inherits the module's "Stable"), no warning on 24.15. 51 ms per hash here. Node 24 is already the app's runtime (Dockerfile `node:24-bookworm-slim`). |
| 2FA | TOTP with **`otpauth`** (9.6, no dependencies); passkeys with **`@simplewebauthn/server`** (14.2). | Battle-tested; checked against their current API (§10.5). |
| Recorder secrets | Envelope encryption: AES-256-GCM with a **per-org data key**, wrapped by a master key read from a file (`/run/secrets/nvr_master_key`). AWS KMS later behind the same interface. | Closes security-review LOW-3; per-org keys allow crypto-shredding on org deletion. |
| Email | `email_outbox` table + a worker; `dev` mailer writes messages to a 0600 file; SES later. | No provider decided yet (plan §7). |
| Audit | One append-only `audit_events` table. Each row has the customer org and a `platform_visible` flag, so one write appears in **both** logs. | §6a.3. |
| Tests | **PGlite** (`@electric-sql/pglite` 0.6.4, Postgres 19.0 in WASM, in-process, no network) as a dev dependency for the integration tests; the same suite runs against Postgres 18 in Docker as a CI tier. | Spike in §14.2: RLS, forced RLS, `SET LOCAL ROLE`, BYPASSRLS, `citext` and `uuidv7()` all behave as on a server. |

---

## 2. Architecture

### 2.1 Modules (new code)

```
src/
  db/            pool.js (pg or PGlite adapter), tx.js (withTenant, system), migrate.js, migrations/*.sql
  crypto/        envelope.js (org data keys, AES-256-GCM), master-key.js, tokens.js (random, sha256, compare)
  features/      catalogue.js (THE list of feature keys), plans.js (built-in presets), entitlements.js
  policy/        permissions.js (THE list), roles.js (templates), snapshot.js (loader), can.js (pure),
                 cache.js, capabilities.js (the "what can I use here" document)
  identity/      passwords.js, sessions.js, totp.js, webauthn.js, throttle.js, invitations.js,
                 email/ (outbox.js, templates/, mailers/dev.js, mailers/ses.js later), oidc/ (later)
  tenancy/       orgs.js, members.js, groups.js, roles-repo.js, grants.js, sites.js, share-links.js,
                 limits.js (usage counters), api-keys.js
  platform/      staff.js, support-sessions.js, approvals.js, bootstrap.js, console-routes.js
  audit/         audit.js (write + query), redact.js
  repos/         one interface per resource, two implementations each:
                 recorders.{json,pg}.js, views.{json,pg}.js, tours, bookmarks, clips, evidence,
                 settings-backups, live-alerts
  web/
    context.js        builds the request context (principal, active org, DB handle)
    access.js         enforces each route's `access` declaration (calls can())
    auth-routes.js, me-routes.js, org-routes.js, member-routes.js, role-routes.js, group-routes.js,
    grant-routes.js, share-routes.js, platform-routes.js, audit-routes.js, apikey-routes.js
```

Rules:
- Only `src/db` talks to `pg`/PGlite. Only `src/repos` and the new modules hold SQL.
- Only `policy/can.js` decides access. Routes never compare roles themselves.
- `db.system()` may be called only from: `identity/sessions.js`, `identity/throttle.js`, `identity/*-signin` paths,
  `policy/snapshot.js`, `cpplus/autoconnect.js` and `isup/key-sync.js` (through `repos/recorders.pg.js#byDevice`),
  `alerts/alert-hub.js` (device → recorder), `platform/*` (after a `can()` on a platform permission), `jobs`
  (retention, outbox), `db/migrate.js`, `scripts/migrate-json-to-pg.js`. The list itself is `SYSTEM_CALLERS` in
  `src/db/tx.js`: one file per line (no folders), each with only the reasons it uses. Enforced by a test that greps
  the source, and at run time by `systemFor(caller)`.

### 2.2 Storage modes and auth modes

| `NVR_APP_STORAGE` | `NVR_APP_AUTH` | Behaviour | Used for |
|---|---|---|---|
| `json` (default) | `off` (default) | Exactly today. Principal = **legacy local admin**: every org permission, features from today's env flags (`NVR_APP_CPPLUS_WRITES`, `NVR_APP_RPC_CONSOLE`…). | Developers' PCs, the VM until M1 |
| `postgres` | `off` | Data in Postgres, one org (the platform org), legacy principal. Caddy Basic Auth still guards it. | VM during M1 |
| `postgres` | `required` | Sign-in required; real principals; `can()` everywhere. | VM from M2/M3 |
| `json` | `required` | Refused at start (identity needs Postgres). | – |

Startup refuses `NVR_APP_AUTH=off` when `NVR_APP_HOST` is not loopback **and** `NVR_APP_TRUST_PROXY` is not set
(i.e. something must be in front), so a misconfigured deploy fails closed.

### 2.3 Processes (unchanged for now)

One `nvr-viewer` process (web, Auto Connect listener, go2rtc child, jobs) + `isup-gateway` + Caddy, plus a new
`postgres` container. Jobs added by this work (email outbox, retention, expiring support sessions, expiring grants
notifications) run as timers inside the app with a Postgres advisory lock each, so running two app copies later is
safe.

### 2.4 Configuration added

| Variable | Meaning | Default |
|---|---|---|
| `NVR_APP_STORAGE` | `json` or `postgres` | `json` |
| `NVR_APP_DB_URL_FILE` | file holding the connection URL of role `nvr_app` | – |
| `NVR_APP_DB_SYSTEM_URL_FILE` | file holding the URL of role `nvr_system` | – |
| `NVR_APP_DB_MIGRATE_URL_FILE` | URL of `nvr_owner`, used only by `npm run migrate` | – |
| `NVR_APP_MASTER_KEY_FILE` | 32 random bytes, base64; wraps org data keys | – |
| `NVR_APP_AUTH` | `off` or `required` | `off` |
| `NVR_APP_PUBLIC_URL` | e.g. `https://nvr.example.com/nvr`; email links, WebAuthn origin and RP ID, cookie checks | – (required with auth) |
| `NVR_APP_TRUST_PROXY` | `1`: take the client IP from the last `X-Forwarded-For` hop, **only** when the request also carries `X-Nvr-Proxy-Secret` equal to the secret file (closes security-review MEDIUM-1) | off |
| `NVR_APP_PROXY_SECRET_FILE` | the shared secret Caddy adds | – |
| `NVR_APP_MAIL` | `dev` or `ses` | `dev` |
| `NVR_APP_MAIL_FROM` | sender address | – |
| `NVR_APP_BLOCK_PRIVATE_TARGETS` | `1`: adding, editing or testing a recorder refuses an address on a private network (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7) or back into the server, judged on every address its name resolves to (a name that does not resolve is refused), for every org but the platform org. Recorders that dial in (ISUP, Auto Connect) have no address and are never refused. Recorders already saved are not re-checked. The name is resolved when it is saved, not on each connection (go2rtc and the recorder clients resolve it again), so a name whose DNS later changes is not caught. Whether to turn it on for a deployment is the operator's decision | off |

Secrets come only from `*_FILE` variables (Docker secrets), never from plain env values, so `docker inspect` shows
none.

---

## 3. Data model (PostgreSQL DDL)

Everything lives in schema `app`. Times are `timestamptz`. Emails are `citext`. Text has length checks, so the
database refuses whatever validation missed. The DDL below is the content of the first migrations; §3.13 gives the
file split. Comments starting `--!` are rules the tests check.

### 3.1 Database roles

These are created once per server by `deploy/postgres/init.sql`, not by migrations.

```sql
create role nvr_owner  login password :'owner_pw';            -- owns schema app; runs migrations only
create role nvr_app    login password :'app_pw' noinherit;     -- every web request; RLS applies
create role nvr_system login password :'system_pw' bypassrls;  -- db.system() only; see §2.1
grant connect on database nvr to nvr_app, nvr_system;
```

`nvr_app` never owns a table. With `FORCE ROW LEVEL SECURITY` on, and without ownership, it can neither bypass RLS
nor switch it off (spike: `ALTER TABLE … DISABLE ROW LEVEL SECURITY` gives "must be owner"). Every transaction
starts with `SET LOCAL ROLE nvr_app` (or `nvr_system`). In production that is a no-op, because the login role
already is that role. In the PGlite tests, which use one superuser connection, it gives the same behaviour as
production.

### 3.2 Schema and context helpers

```sql
create extension if not exists citext;
create schema app authorization nvr_owner;
grant usage on schema app to nvr_app, nvr_system;

-- The tenant context, set per transaction with set_config(…, true) (§4.2).
create function app.ctx_user() returns uuid language sql stable parallel safe
  as $$ select nullif(current_setting('app.user_id', true), '')::uuid $$;
create function app.ctx_orgs() returns uuid[] language sql stable parallel safe
  as $$ select coalesce(string_to_array(nullif(current_setting('app.org_ids', true), ''), ',')::uuid[], '{}') $$;
create function app.ctx_write_org() returns uuid language sql stable parallel safe
  as $$ select nullif(current_setting('app.org_id', true), '')::uuid $$;
create function app.org_visible(o uuid) returns boolean language sql stable parallel safe
  as $$ select o = any (app.ctx_orgs()) $$;

-- The standard tenant policies for a table with an org_id column.  --! every table with org_id gets these
create function app.tenant_rls(t regclass) returns void language plpgsql as $$
begin
  execute format('alter table %s enable row level security', t);
  execute format('alter table %s force row level security', t);
  execute format('create policy tenant_read on %s for select using (app.org_visible(org_id))', t);
  execute format('create policy tenant_write on %s for all using (org_id = app.ctx_write_org())
                  with check (org_id = app.ctx_write_org())', t);
  execute format('grant select, insert, update, delete on %s to nvr_app, nvr_system', t);
end $$;

-- Bumps orgs.policy_version whenever something that changes access changes (statement-level triggers with
-- transition tables). app.policy_bump_triggers(regclass) creates three triggers per table (insert: new table,
-- delete: old table, update: both) that call this.
create function app.bump_policy_version() returns trigger language plpgsql security definer
  set search_path = app, pg_temp as $$
begin
  update app.orgs set policy_version = policy_version + 1
   where id in (select org_id from changed_rows);
  return null;
end $$;
```

### 3.3 Feature catalogue and plans

These are global tables, not tenant data.

```sql
create table app.features (
  key           text primary key check (key ~ '^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)*$'),
  kind          text not null check (kind in ('switch', 'limit')),
  category      text not null,
  name          text not null,
  description   text not null default '',
  platform_only boolean not null default false,  -- e.g. ai.lab: only the platform org may have it on
  requires      text[] not null default '{}',     -- feature keys that must be on as well
  unit          text                              -- limits: 'count', 'gb', 'minutes', 'days'
);
create table app.plans (
  key         text primary key check (key ~ '^[a-z][a-z0-9-]{1,30}$'),
  name        text not null,
  description text not null default '',
  is_builtin  boolean not null default false,
  archived_at timestamptz
);
create table app.plan_features (
  plan_key    text not null references app.plans(key) on delete cascade,
  feature_key text not null references app.features(key),
  enabled     boolean not null,
  limit_value bigint check (limit_value >= 0),    -- limits only; null = unlimited
  primary key (plan_key, feature_key)
);
create table app.platform_switches (               -- layer 1: the kill switches
  feature_key text primary key references app.features(key),
  enabled     boolean not null,
  reason      text not null check (length(reason) between 3 and 500),
  changed_by  uuid not null,
  changed_at  timestamptz not null default now()
);
create table app.platform_state (                  -- one row; bumped on any plan, switch or catalogue change
  id      boolean primary key default true check (id),
  version bigint not null default 1
);
grant select on app.features, app.plans, app.plan_features, app.platform_switches, app.platform_state to nvr_app;
grant select, insert, update, delete on app.features, app.plans, app.plan_features, app.platform_switches,
  app.platform_state to nvr_system;
```

`features`, and the built-in rows of `plans` and `plan_features`, are **seeded from code**
(`src/features/catalogue.js`, `src/features/plans.js`) by an idempotent sync at startup. The sync inserts missing
keys and updates names and descriptions. It never deletes a key that something references, and it never changes a
built-in plan's values once an override exists for them. The code is the source of truth. The tables exist so
that overrides have foreign keys and the platform console can show them.

### 3.4 Organisations, sites, hierarchy

```sql
create table app.orgs (
  id              uuid primary key default uuidv7(),
  slug            citext not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'),
  name            text not null check (length(name) between 1 and 100),
  kind            text not null check (kind in ('platform', 'personal', 'business', 'integrator')),
  parent_org_id   uuid references app.orgs(id),
  status          text not null default 'active' check (status in ('active', 'suspended', 'pending_deletion')),
  plan_key        text not null references app.plans(key),
  security        jsonb not null default '{}',  -- require2fa, signInMethods, ipAllowlist,
                                                --   supportApprovalRequired, sessionIdleHours
  branding        jsonb not null default '{}',  -- whiteLabel (later)
  policy_version  bigint not null default 1,
  created_by      uuid,
  created_at      timestamptz not null default now(),
  deletion_due_at timestamptz,
  check (kind <> 'platform' or parent_org_id is null),
  check (parent_org_id is null or parent_org_id <> id)
);
create unique index orgs_one_platform on app.orgs ((true)) where kind = 'platform';
create index orgs_parent on app.orgs (parent_org_id) where parent_org_id is not null;

-- Maximum depth 2: a parent is an integrator at the top; its children are personal or business orgs.
create function app.check_org_parent() returns trigger language plpgsql as $$
begin
  if (new.kind = 'integrator' and new.parent_org_id is not null)
     or (new.parent_org_id is not null and new.kind not in ('personal', 'business'))
     or (new.parent_org_id is not null and not exists (
           select 1 from app.orgs p where p.id = new.parent_org_id and p.kind = 'integrator'
              and p.parent_org_id is null)) then
    raise exception 'org hierarchy: only a top-level integrator may have customer orgs (depth 2)'
      using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger orgs_parent_check before insert or update of parent_org_id, kind on app.orgs
  for each row execute function app.check_org_parent();

alter table app.orgs enable row level security;
alter table app.orgs force row level security;
create policy org_read  on app.orgs for select using (app.org_visible(id));
create policy org_write on app.orgs for update using (id = app.ctx_write_org()) with check (id = app.ctx_write_org());
grant select, update (name, security, branding) on app.orgs to nvr_app;  -- plan, status, parent: nvr_system only
grant select, insert, update, delete on app.orgs to nvr_system;

create table app.sites (
  id         uuid primary key default uuidv7(),
  org_id     uuid not null references app.orgs(id),
  name       text not null check (length(name) between 1 and 80),
  timezone   text not null default 'Asia/Kolkata',  -- the app checks it against Intl.supportedValuesOf('timeZone')
  address    text check (length(address) <= 300),
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, name)
);
select app.tenant_rls('app.sites');
```

### 3.5 Recorders and cameras

```sql
create table app.recorders (
  id                 uuid primary key default uuidv7(),
  public_id          char(8) not null unique check (public_id ~ '^[a-f0-9]{8}$'), -- today's id; in stream names
  org_id             uuid not null references app.orgs(id),
  site_id            uuid not null,
  name               text not null check (length(name) between 1 and 80),
  vendor             text not null check (vendor in ('auto', 'hikvision', 'dahua', 'cpplus')),
  device_kind        text not null default 'recorder' check (device_kind in ('recorder', 'camera')),
  connection         text not null check (connection in ('direct', 'autoconnect', 'isup')),
  host               text check (length(host) <= 253),
  http_port          int check (http_port between 1 and 65535),
  rtsp_port          int check (rtsp_port between 1 and 65535),
  sdk_port           int check (sdk_port between 1 and 65535),
  use_https          boolean not null default false,
  device_id          text check (length(device_id) <= 64),  -- CP Plus Registration ID, or ISUP device ID
  username           text check (length(username) <= 64),
  secret_ciphertext  bytea,     -- the password, or the ISUP key for an ISUP recorder (§3.10)
  secret_key_version int,
  tls_pin            text,      -- CP Plus Auto Connect pinned certificate ('' = cleared)
  tls_waiting        jsonb not null default '[]',  -- certificates waiting for approval (store.js, at most 3)
  live_alerts        jsonb not null default '{}',  -- was live-alerts.json
  extra              jsonb not null default '{}',  -- any other field of the JSON record, kept verbatim
  created_by         uuid,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),  -- strictly increasing per row (it versions sessions)
  unique (org_id, id),
  foreign key (org_id, site_id) references app.sites (org_id, id)
);
--! A device ID can be claimed by only one recorder on the whole platform (hijack protection, plan §4).
create unique index recorders_device on app.recorders (connection, device_id)
  where device_id is not null and device_id <> '';
create index recorders_org  on app.recorders (org_id);
create index recorders_site on app.recorders (site_id);
select app.tenant_rls('app.recorders');
select app.policy_bump_triggers('app.recorders');  -- moving a recorder to another site changes who sees it

create table app.cameras (  -- filled whenever a camera list is read; grants and limits point here
  id            uuid primary key default uuidv7(),
  org_id        uuid not null,
  recorder_id   uuid not null,
  camera_no     int not null check (camera_no between 1 and 256),
  name          text check (length(name) <= 80),
  present       boolean not null default true,   -- false once the recorder stops listing it
  first_seen_at timestamptz not null default now(),
  last_seen_at  timestamptz not null default now(),
  unique (org_id, id),
  unique (recorder_id, camera_no),
  foreign key (org_id, recorder_id) references app.recorders (org_id, id) on delete cascade
);
select app.tenant_rls('app.cameras');
```

### 3.6 Users and credentials

Users are global identities, not tenant rows.

```sql
create table app.users (
  id                uuid primary key default uuidv7(),
  email             citext not null unique check (length(email) <= 254),
  email_verified_at timestamptz,
  display_name      text not null check (length(display_name) between 1 and 80),
  status            text not null default 'active' check (status in ('pending', 'active', 'disabled', 'deleted')),
  locale            text not null default 'en',
  timezone          text,
  security_version  bigint not null default 1,      -- bumped by: password change, 2FA change, sign out everywhere
  is_platform_staff boolean not null default false, -- mirror of platform_staff, for quick checks
  last_sign_in_at   timestamptz,
  created_at        timestamptz not null default now()
);
alter table app.users enable row level security;
alter table app.users force row level security;
-- You see yourself, and the people who share a visible org with you.
-- (Created in 0005_access.sql, after app.memberships exists.)
create policy users_read on app.users for select using (
  id = app.ctx_user()
  or exists (select 1 from app.memberships m where m.user_id = users.id and app.org_visible(m.org_id)));
create policy users_self on app.users for update using (id = app.ctx_user()) with check (id = app.ctx_user());
grant select, update (display_name, locale, timezone) on app.users to nvr_app;
grant select, insert, update, delete on app.users to nvr_system;

-- Credentials: nvr_app has no access at all; only src/identity reads them, through db.system('auth').
create table app.password_credentials (
  user_id     uuid primary key references app.users(id) on delete cascade,
  phc         text not null,               -- $argon2id$v=19$m=19456,t=2,p=1$<salt b64>$<hash b64>
  changed_at  timestamptz not null default now(),
  must_change boolean not null default false
);
create table app.totp_credentials (
  user_id           uuid primary key references app.users(id) on delete cascade,
  secret_ciphertext bytea not null,        -- encrypted with the platform org's data key
  confirmed_at      timestamptz,           -- null until the first code is entered
  last_step         bigint not null default 0  -- replay guard: each 30 s time step is accepted once
);
create table app.recovery_codes (
  id        uuid primary key default uuidv7(),
  user_id   uuid not null references app.users(id) on delete cascade,
  code_hash bytea not null,                -- sha256 of a random 10-character base32 code
  used_at   timestamptz
);
create table app.webauthn_credentials (
  id            uuid primary key default uuidv7(),
  user_id       uuid not null references app.users(id) on delete cascade,
  credential_id text not null unique,      -- base64url, as SimpleWebAuthn returns it
  public_key    bytea not null,
  counter       bigint not null default 0,
  transports    text[] not null default '{}',
  device_type   text not null check (device_type in ('singleDevice', 'multiDevice')),
  backed_up     boolean not null,
  name          text not null default 'Passkey' check (length(name) <= 60),
  created_at    timestamptz not null default now(),
  last_used_at  timestamptz
);
create table app.oidc_identities (         -- later: Google, Microsoft
  id        uuid primary key default uuidv7(),
  user_id   uuid not null references app.users(id) on delete cascade,
  provider  text not null check (provider in ('google', 'microsoft')),
  subject   text not null,
  email     citext,
  linked_at timestamptz not null default now(),
  unique (provider, subject)
);
grant select, insert, update, delete on app.password_credentials, app.totp_credentials, app.recovery_codes,
  app.webauthn_credentials, app.oidc_identities to nvr_system;
```

### 3.7 Sessions, challenges, tokens, throttling, email

```sql
create table app.sessions (
  id                  uuid primary key default uuidv7(),
  token_hash          bytea not null unique,      -- sha256(cookie token); the token itself is never stored
  kind                text not null check (kind in ('user', 'guest', 'setup')),
  user_id             uuid references app.users(id) on delete cascade,   -- null for a guest
  share_link_id       uuid,                                              -- guest sessions
  active_org_id       uuid references app.orgs(id),
  amr                 text[] not null default '{}',  -- how they signed in: pwd, otp, webauthn, oidc, link
  auth_at             timestamptz not null,          -- the last full sign-in; step-up compares with it
  security_version    bigint not null,               -- users.security_version at sign-in; a mismatch ends it
  support_session_id  uuid,                          -- staff acting in an org (§11)
  created_at          timestamptz not null default now(),
  last_seen_at        timestamptz not null default now(),  -- written at most once a minute
  idle_expires_at     timestamptz not null,
  absolute_expires_at timestamptz not null,
  revoked_at          timestamptz,
  revoked_reason      text,
  ip                  inet,
  user_agent          text check (length(user_agent) <= 300),
  check ((kind = 'guest') = (share_link_id is not null)),
  check (kind = 'guest' or user_id is not null)
);
create index sessions_user on app.sessions (user_id) where revoked_at is null;
alter table app.sessions enable row level security;
alter table app.sessions force row level security;
create policy sessions_own    on app.sessions for select using (user_id = app.ctx_user());  -- the device list
create policy sessions_revoke on app.sessions for update using (user_id = app.ctx_user())
  with check (user_id = app.ctx_user());
grant select, update (revoked_at, revoked_reason) on app.sessions to nvr_app;
grant select, insert, update, delete on app.sessions to nvr_system;

create table app.auth_challenges (  -- short-lived: WebAuthn challenges; "password OK, now the second factor"
  id         uuid primary key default uuidv7(),
  kind       text not null check (kind in ('webauthn_register', 'webauthn_auth', 'mfa_pending', 'step_up')),
  user_id    uuid references app.users(id) on delete cascade,
  session_id uuid references app.sessions(id) on delete cascade,
  token_hash bytea unique,          -- mfa_pending: the cookie of the half-finished sign-in
  challenge  text,                  -- WebAuthn challenge (base64url)
  attempts   int not null default 0,
  expires_at timestamptz not null,  -- 5 minutes
  used_at    timestamptz
);
create table app.email_tokens (     -- verify email, reset password, change email, first-run setup
  id         uuid primary key default uuidv7(),
  user_id    uuid references app.users(id) on delete cascade,
  purpose    text not null check (purpose in ('verify_email', 'reset_password', 'change_email', 'setup')),
  token_hash bytea not null unique,
  new_email  citext,
  expires_at timestamptz not null,
  used_at    timestamptz,
  created_at timestamptz not null default now()
);
create table app.login_throttle (   -- per account and per address (§10.7)
  subject         text primary key, -- 'acct:<user id>' | 'ip:<v4 address or v6 /64>' | 'email:<sha256>'
  failures        int not null default 0,
  window_start    timestamptz not null default now(),
  locked_until    timestamptz,
  last_failure_at timestamptz
);
create table app.rate_limits (      -- fixed-window counters for other endpoints
  key          text not null,
  window_start timestamptz not null,
  count        int not null,
  primary key (key, window_start)
);
create table app.email_outbox (
  id              uuid primary key default uuidv7(),
  to_email        citext not null,
  template        text not null,
  body_ciphertext bytea not null,   -- rendered subject, text and HTML, encrypted (links carry tokens)
  status          text not null default 'pending' check (status in ('pending', 'sending', 'sent', 'failed')),
  attempts        int not null default 0,
  next_attempt_at timestamptz not null default now(),
  sent_at         timestamptz,
  last_error      text,
  created_at      timestamptz not null default now()
);
-- auth_challenges, email_tokens, login_throttle, rate_limits, email_outbox: nvr_system only (no grant to nvr_app).
```

### 3.8 Roles, memberships, groups, grants, invitations, share links, API keys

```sql
create table app.permissions (      -- seeded from src/policy/permissions.js (§7)
  key            text primary key,
  scope          text not null check (scope in ('org', 'platform')),
  feature_key    text references app.features(key),  -- the feature it needs (null: a management action)
  resource_level text not null check (resource_level in ('org', 'site', 'recorder', 'camera')),
  is_write       boolean not null,                   -- refused in read-only support sessions
  is_sensitive   boolean not null default false,     -- needs a fresh sign-in (step-up)
  description    text not null
);
create table app.roles (
  id          uuid primary key default uuidv7(),
  org_id      uuid references app.orgs(id),  -- null: a built-in template, visible to every org
  key         text check (key ~ '^[a-z][a-z0-9_]{1,30}$'),  -- built-ins: owner, admin, operator, …
  name        text not null check (length(name) between 1 and 60),
  description text not null default '',
  scope       text not null check (scope in ('org', 'platform')),
  is_builtin  boolean not null default false,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique nulls not distinct (org_id, name),
  check (is_builtin = (org_id is null))
);
create table app.role_permissions (
  role_id    uuid not null references app.roles(id) on delete cascade,
  org_id     uuid,                          -- a copy of roles.org_id (null for built-ins), for RLS
  permission text not null references app.permissions(key),
  primary key (role_id, permission)
);
alter table app.roles enable row level security;            alter table app.roles force row level security;
create policy roles_read  on app.roles for select using (org_id is null or app.org_visible(org_id));
create policy roles_write on app.roles for all using (org_id = app.ctx_write_org())
  with check (org_id = app.ctx_write_org());
alter table app.role_permissions enable row level security; alter table app.role_permissions force row level security;
create policy rp_read  on app.role_permissions for select using (org_id is null or app.org_visible(org_id));
create policy rp_write on app.role_permissions for all using (org_id = app.ctx_write_org())
  with check (org_id = app.ctx_write_org());
grant select, insert, update, delete on app.roles, app.role_permissions to nvr_app, nvr_system;
select app.policy_bump_triggers('app.role_permissions');
--! A custom role holds only scope 'org' permissions (trigger). It holds only permissions whose feature the org
--! is entitled to; the service checks that, because entitlements are computed, not stored.

create table app.memberships (
  org_id     uuid not null references app.orgs(id),
  user_id    uuid not null references app.users(id) on delete cascade,
  role_id    uuid not null references app.roles(id),  -- trigger: role.org_id is null or = org_id; scope 'org'
  status     text not null default 'active' check (status in ('active', 'suspended')),
  invited_by uuid,
  joined_at  timestamptz not null default now(),
  primary key (org_id, user_id)
);
create index memberships_user on app.memberships (user_id);
select app.tenant_rls('app.memberships');
select app.policy_bump_triggers('app.memberships');
--! Every org always has at least one active Owner (deferred constraint trigger).

create table app.groups (
  id          uuid primary key default uuidv7(),
  org_id      uuid not null references app.orgs(id),
  name        text not null check (length(name) between 1 and 60),
  description text not null default '',
  unique (org_id, id),
  unique (org_id, name)
);
create table app.group_members (
  org_id   uuid not null,
  group_id uuid not null,
  user_id  uuid not null,
  primary key (group_id, user_id),
  foreign key (org_id, group_id) references app.groups (org_id, id) on delete cascade,
  foreign key (org_id, user_id)  references app.memberships (org_id, user_id) on delete cascade
);
select app.tenant_rls('app.groups');
select app.tenant_rls('app.group_members');
select app.policy_bump_triggers('app.group_members');

create table app.grants (
  id                uuid primary key default uuidv7(),
  org_id            uuid not null references app.orgs(id),  -- the org that owns the resource
  subject_type      text not null check (subject_type in ('user', 'group', 'org')),
  subject_user_id   uuid references app.users(id) on delete cascade,
  subject_group_id  uuid,
  subject_org_id    uuid references app.orgs(id) on delete cascade,
  resource_type     text not null check (resource_type in ('org', 'site', 'recorder', 'camera')),
  site_id           uuid,
  recorder_id       uuid,
  camera_id         uuid,
  role_id           uuid not null references app.roles(id),  -- what it allows: a named permission set
  valid_from        timestamptz,
  valid_until       timestamptz,
  schedule          jsonb,   -- {"tz":"Asia/Kolkata","windows":[{"days":[1,2,3,4,5],"from":"22:00","to":"06:00"}]}
  ip_allow          cidr[],  -- null = from anywhere
  playback_max_days int check (playback_max_days between 1 and 3650),
  note              text check (length(note) <= 300),
  created_by        uuid not null,
  created_at        timestamptz not null default now(),
  revoked_at        timestamptz,
  revoked_by        uuid,
  check (num_nonnulls(subject_user_id, subject_group_id, subject_org_id) = 1),
  check ((subject_type = 'user')  = (subject_user_id  is not null)),
  check ((subject_type = 'group') = (subject_group_id is not null)),
  check ((subject_type = 'org')   = (subject_org_id   is not null)),
  check (subject_org_id is null or subject_org_id <> org_id),
  check ((resource_type = 'org'      and num_nonnulls(site_id, recorder_id, camera_id) = 0)
      or (resource_type = 'site'     and site_id is not null and num_nonnulls(recorder_id, camera_id) = 0)
      or (resource_type = 'recorder' and recorder_id is not null and num_nonnulls(site_id, camera_id) = 0)
      or (resource_type = 'camera'   and camera_id is not null and num_nonnulls(site_id, recorder_id) = 0)),
  check (valid_until is null or valid_from is null or valid_until > valid_from),
  foreign key (org_id, site_id)          references app.sites (org_id, id) on delete cascade,
  foreign key (org_id, recorder_id)      references app.recorders (org_id, id) on delete cascade,
  foreign key (org_id, camera_id)        references app.cameras (org_id, id) on delete cascade,
  foreign key (org_id, subject_group_id) references app.groups (org_id, id) on delete cascade
);
create index grants_org    on app.grants (org_id)          where revoked_at is null;
create index grants_user   on app.grants (subject_user_id) where revoked_at is null;
create index grants_suborg on app.grants (subject_org_id)  where revoked_at is null;
select app.tenant_rls('app.grants');
select app.policy_bump_triggers('app.grants');
-- A membership's role acts as an implicit org-level grant; it is not copied into grants.

create table app.invitations (
  id          uuid primary key default uuidv7(),
  org_id      uuid not null references app.orgs(id),
  email       citext not null,
  role_id     uuid not null references app.roles(id),
  group_ids   uuid[] not null default '{}',
  token_hash  bytea not null unique,
  invited_by  uuid not null,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,       -- 7 days
  accepted_at timestamptz,
  accepted_by uuid,
  revoked_at  timestamptz
);
create unique index invitations_pending on app.invitations (org_id, email)
  where accepted_at is null and revoked_at is null;
select app.tenant_rls('app.invitations');

create table app.share_links (
  id            uuid primary key default uuidv7(),
  org_id        uuid not null references app.orgs(id),
  token_hash    bytea not null unique,
  resource_type text not null check (resource_type in ('camera', 'view', 'clip', 'evidence')),
  camera_id     uuid,
  view_id       uuid,
  clip_id       text,
  evidence_id   text,
  permissions   text[] not null check (cardinality(permissions) > 0 and permissions <@ array['live.view',
                  'playback.view', 'exports.download', 'evidence.download']),
  playback_from timestamptz,              -- optional: the stretch of recordings it may show
  playback_to   timestamptz,
  valid_from    timestamptz not null default now(),
  valid_until   timestamptz not null,     -- required; capped by the plan's limit
  password_phc  text,                     -- optional link password (argon2id)
  max_uses      int check (max_uses > 0),
  use_count     int not null default 0,
  ip_allow      cidr[],
  label         text check (length(label) <= 80),
  created_by    uuid not null,
  created_at    timestamptz not null default now(),
  revoked_at    timestamptz
);
select app.tenant_rls('app.share_links');

create table app.api_keys (
  id           uuid primary key default uuidv7(),
  org_id       uuid not null references app.orgs(id),
  name         text not null check (length(name) between 1 and 60),
  prefix       text not null unique,      -- 8 base32 characters, shown in lists ("nvrk_ab12cd34_…")
  secret_hash  bytea not null,            -- sha256 of a 32-byte secret (high entropy: no slow hash needed)
  scopes       text[] not null,           -- permission keys, checked against entitlements on every use
  site_ids     uuid[],                    -- optional: only these sites
  created_by   uuid not null,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz,
  last_used_at timestamptz,
  last_used_ip inet,
  revoked_at   timestamptz
);
select app.tenant_rls('app.api_keys');
```

### 3.9 Overrides, usage, platform staff, support sessions, approvals

```sql
create table app.org_feature_overrides (  -- layer-2 adjustments: the "customised plan"
  org_id      uuid not null references app.orgs(id) on delete cascade,
  feature_key text not null references app.features(key),
  enabled     boolean not null,
  limit_value bigint check (limit_value >= 0),  -- on a limit feature, null = unlimited
  reason      text not null check (length(reason) between 3 and 300),
  expires_at  timestamptz,                      -- trials: the override lapses back to the plan
  set_by      uuid not null,
  set_at      timestamptz not null default now(),
  primary key (org_id, feature_key)
);
alter table app.org_feature_overrides enable row level security;
alter table app.org_feature_overrides force row level security;
create policy ofo_read on app.org_feature_overrides for select using (app.org_visible(org_id));
grant select on app.org_feature_overrides to nvr_app;  -- written only by the platform console (nvr_system)
grant select, insert, update, delete on app.org_feature_overrides to nvr_system;
select app.policy_bump_triggers('app.org_feature_overrides');

create table app.usage_counters (  -- metered usage; counts of rows (recorders, members…) are queried, not stored
  org_id uuid not null references app.orgs(id) on delete cascade,
  metric text not null check (metric in ('export_minutes', 'storage_bytes', 'evidence_packs', 'emails')),
  period text not null check (period ~ '^(all|\d{4}-\d{2})$'),   -- 'all', or a month such as '2026-12'
  value  bigint not null default 0,
  primary key (org_id, metric, period)
);
select app.tenant_rls('app.usage_counters');

create table app.platform_staff (
  user_id          uuid primary key references app.users(id),
  platform_role_id uuid not null references app.roles(id),  -- a built-in role with scope 'platform'
  org_scope        text not null check (org_scope in ('all', 'list')),
  granted_by       uuid not null,
  granted_at       timestamptz not null default now(),
  revoked_at       timestamptz,
  note             text
);
create table app.platform_staff_orgs (  -- used when org_scope = 'list'
  user_id          uuid not null references app.platform_staff(user_id) on delete cascade,
  org_id           uuid not null references app.orgs(id) on delete cascade,
  include_children boolean not null default true,  -- the integrator's customer orgs as well
  primary key (user_id, org_id)
);
create table app.support_sessions (
  id                  uuid primary key default uuidv7(),
  staff_user_id       uuid not null references app.users(id),
  org_id              uuid not null references app.orgs(id),
  mode                text not null check (mode in ('enter', 'impersonate')),
  target_user_id      uuid references app.users(id),
  reason              text not null check (length(reason) between 10 and 500),
  ticket_ref          text check (length(ticket_ref) <= 80),
  write_allowed       boolean not null default false,
  write_elevated_at   timestamptz,
  write_reason        text,
  approval_request_id uuid,
  break_glass         boolean not null default false,
  auth_session_id     uuid not null references app.sessions(id),
  started_at          timestamptz not null default now(),
  expires_at          timestamptz not null,
  ended_at            timestamptz,
  ended_reason        text check (ended_reason in ('ended', 'expired', 'revoked_by_org', 'revoked_by_platform',
                        'signed_out')),
  check ((mode = 'impersonate') = (target_user_id is not null)),
  check (expires_at <= started_at + interval '8 hours')
);
create index support_sessions_org on app.support_sessions (org_id, started_at desc);
alter table app.support_sessions enable row level security;
alter table app.support_sessions force row level security;
create policy ss_read   on app.support_sessions for select using (app.org_visible(org_id));
create policy ss_revoke on app.support_sessions for update using (org_id = app.ctx_write_org())
  with check (org_id = app.ctx_write_org());
grant select, update (ended_at, ended_reason) on app.support_sessions to nvr_app;  -- the org can end one
grant select, insert, update on app.support_sessions to nvr_system;

create table app.approval_requests (
  id            uuid primary key default uuidv7(),
  org_id        uuid not null references app.orgs(id),
  kind          text not null check (kind in ('support_access')),
  requested_by  uuid not null references app.users(id),
  payload       jsonb not null,  -- {mode, targetUserId, reason, minutes, write}
  status        text not null default 'pending'
                check (status in ('pending', 'approved', 'denied', 'expired', 'cancelled', 'used')),
  decided_by    uuid,
  decided_at    timestamptz,
  decision_note text,
  expires_at    timestamptz not null,  -- pending: 24 h; approved but unused: 1 h
  created_at    timestamptz not null default now()
);
select app.tenant_rls('app.approval_requests');
-- platform_staff and platform_staff_orgs: nvr_system only.
```

### 3.10 Encryption keys

```sql
create table app.org_keys (
  org_id      uuid not null references app.orgs(id) on delete cascade,
  version     int not null,
  wrapped_dek bytea not null,  -- AES-256-GCM(master key, DEK), AAD "nvr:dek:<org id>:v<version>"
  kek_id      text not null,   -- 'file:v1' now; 'kms:<key arn>' later
  created_at  timestamptz not null default now(),
  retired_at  timestamptz,
  primary key (org_id, version)
);
grant select, insert, update on app.org_keys to nvr_system;  -- nvr_app: no access; only src/crypto reads it
```

The ciphertext format (`bytea`) is `0x01 | key version (u32) | iv (12 bytes) | tag (16 bytes) | ciphertext`. The
AAD binds the value to its place, `"nvr:field:<org id>:<table>:<row id>:<column>"`, so a ciphertext copied to another row or org does
not decrypt. Decrypted data keys are cached in memory for 10 minutes.

Deleting an org deletes its `org_keys` rows, so its secrets become unreadable at once, even in backups
(crypto-shredding). The platform org's key also encrypts TOTP secrets and the email outbox.

Key rotation adds version n+1 and re-encrypts in a background job. The master key rotates by re-wrapping every DEK,
which is cheap.

### 3.11 Tenant resources (today's JSON data)

```sql
create table app.views (
  id            uuid primary key default uuidv7(),
  org_id        uuid not null references app.orgs(id),
  slug          text not null check (slug ~ '^[a-z0-9-]{1,40}$'),  -- today's view id (deep links use it)
  name          text not null check (length(name) between 1 and 40),
  layout        int not null,
  shape         jsonb,                 -- a preset id string, or a drawn layout (views.js sanitizeShape)
  focus         boolean not null default false,
  tiles         jsonb not null,        -- [{"nvrId":"<public_id>","cameraNo":3} | null, …] as today
  owner_user_id uuid references app.users(id) on delete cascade,  -- null: shared with the org
  position      int not null default 0,
  updated_by    uuid,
  updated_at    timestamptz not null default now(),
  unique (org_id, slug)
);
create table app.tours (
  id            uuid primary key default uuidv7(),
  org_id        uuid not null references app.orgs(id),
  slug          text not null check (slug ~ '^[a-z0-9-]{1,40}$'),
  name          text not null check (length(name) between 1 and 40),
  secs          int not null,
  skip_offline  boolean not null default true,
  steps         jsonb not null,        -- [{"kind":"view","id":"<slug>"} | {"kind":"recorder","id":"<public_id>"}]
  owner_user_id uuid references app.users(id) on delete cascade,
  position      int not null default 0,
  updated_by    uuid,
  updated_at    timestamptz not null default now(),
  unique (org_id, slug)
);
create table app.org_list_versions (   -- optimistic concurrency for the whole-list PUTs (views, tours)
  org_id  uuid not null references app.orgs(id),
  list    text not null check (list in ('views', 'tours')),
  version bigint not null default 1,
  primary key (org_id, list)
);
create table app.bookmarks (
  id          text primary key,         -- today's bookmark ids are kept
  org_id      uuid not null,
  recorder_id uuid not null,
  camera_no   int not null check (camera_no between 1 and 256),
  start_at    timestamptz not null,
  end_at      timestamptz,
  note        text not null default '' check (length(note) <= 1000),
  created_by  uuid,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  foreign key (org_id, recorder_id) references app.recorders (org_id, id) on delete cascade
);
create index bookmarks_camera on app.bookmarks (recorder_id, camera_no, start_at);
create table app.clips (                -- live clips and recording exports; the files stay in <data>/clips
  id                 text primary key,  -- today's clip id; the file name is derived from it, as today
  org_id             uuid not null references app.orgs(id),
  recorder_id        uuid,              -- null once the recorder is deleted (the clip is kept)
  recorder_public_id char(8) not null,
  camera_no          int not null,
  kind               text not null check (kind in ('live', 'export')),
  state              text not null,
  start_at           timestamptz,
  end_at             timestamptz,
  contained_secs     int,               -- was export-notes/<id>.json
                                        -- a live clip's row is made when it starts (camera from its stream,
                                        -- end_at its longest), then end_at/contained_secs once it is kept
  partial            boolean,
  recorder_name      text,
  bytes              bigint,
  created_by         uuid,
  created_at         timestamptz not null default now(),
  deleted_at         timestamptz,
  foreign key (org_id, recorder_id) references app.recorders (org_id, id) on delete set null (recorder_id)
);
create table app.evidence_packs (       -- the zips stay in <data>/evidence
  id                  text primary key, -- 'ev_…' as today
  org_id              uuid not null references app.orgs(id),
  clip_id             text,
  recorder_public_id  char(8) not null,
  camera_no           int not null,
  state               text not null,
  step                text not null default '',
  sha256              text,
  bytes               bigint,
  watermark           boolean not null,
  exported_by_user_id uuid,
  exported_by_name    text not null,    -- now filled in by the server from the user, not typed by the browser
  created_at          timestamptz not null default now(),
  deleted_at          timestamptz
);
create table app.settings_changes (     -- was settings-backups/<nvr>/changes.json
  id                text primary key,
  org_id            uuid not null,
  recorder_id       uuid not null,
  part_key          text not null,
  state             text not null,
  record_ciphertext bytea not null,     -- the change record, including the "before" document
  created_by        uuid,
  created_at        timestamptz not null,
  foreign key (org_id, recorder_id) references app.recorders (org_id, id) on delete cascade
);
create table app.settings_snapshots (   -- was settings-backups/<nvr>/snapshots/<id>.json
  id                  text primary key,
  org_id              uuid not null,
  recorder_id         uuid not null,
  summary             jsonb not null default '{}',  -- not secret: parts, sizes, device model
  document_ciphertext bytea not null,
  created_by          uuid,
  created_at          timestamptz not null,
  foreign key (org_id, recorder_id) references app.recorders (org_id, id) on delete cascade
);
select app.tenant_rls('app.views');      select app.tenant_rls('app.tours');
select app.tenant_rls('app.org_list_versions');
select app.tenant_rls('app.bookmarks');  select app.tenant_rls('app.clips');
select app.tenant_rls('app.evidence_packs');
select app.tenant_rls('app.settings_changes');
select app.tenant_rls('app.settings_snapshots');
-- Personal views and tours: an extra restrictive policy hides other people's personal rows.
create policy views_personal on app.views as restrictive for all
  using (owner_user_id is null or owner_user_id = app.ctx_user());
create policy tours_personal on app.tours as restrictive for all
  using (owner_user_id is null or owner_user_id = app.ctx_user());
```

The files (clips, evidence zips, previews, go2rtc config) **stay where they are** on the data volume. Their ids are
random and cannot be guessed, and every access goes through the database row and `can()`. Phase 4 moves them to S3
under `org/<org_id>/…` prefixes; the row's `org_id` makes that move mechanical.

### 3.12 Audit log

```sql
create table app.audit_events (
  id                 uuid primary key default uuidv7(),
  at                 timestamptz not null default now(),
  org_id             uuid,              -- the org acted in (null: platform-wide, e.g. a kill switch)
  platform_visible   boolean not null,  -- also shown in the platform log
  actor_kind         text not null check (actor_kind in ('user', 'staff', 'impersonation', 'api_key', 'guest',
                       'system')),
  actor_user_id      uuid,              -- in impersonation: the STAFF member (the target is in details)
  actor_label        text,              -- the name at the time, e.g. "Asha (platform support)"
  session_id         uuid,
  support_session_id uuid,
  api_key_id         uuid,
  action             text not null check (action ~ '^[a-z][a-z_]*(\.[a-z_]+)+$'),  -- e.g. 'recorder.update'
  outcome            text not null check (outcome in ('success', 'denied', 'failure')),
  resource_type      text,
  resource_id        text,
  ip                 inet,
  user_agent         text,
  request_id         text,
  details            jsonb not null default '{}'  -- through audit/redact.js: no secrets, no tokens
);
create index audit_org_at      on app.audit_events (org_id, at desc);
create index audit_platform_at on app.audit_events (at desc) where platform_visible;
create index audit_actor_at    on app.audit_events (actor_user_id, at desc);
alter table app.audit_events enable row level security;
alter table app.audit_events force row level security;
create policy audit_read   on app.audit_events for select using (org_id is not null and app.org_visible(org_id));
create policy audit_insert on app.audit_events for insert with check (org_id is null or app.org_visible(org_id));
-- replaced by 0033 (review L2), see below
grant select, insert on app.audit_events to nvr_app;              --! no update or delete for nvr_app
grant select, insert, delete on app.audit_events to nvr_system;   -- delete: the retention job only
create function app.audit_immutable() returns trigger language plpgsql as $$
begin raise exception 'audit events cannot be changed'; end $$;
create trigger audit_no_update before update on app.audit_events
  for each row execute function app.audit_immutable();
```

**Who writes which row (migration 0033, review L2).** The tenant role writes only rows of its write org; a
platform-visible row only for a support session of that org: the staff member acting in their live session (so
the row of a change commits with it), or the org ending one (`support.session.end`, `revoked_by_org`). Rows of no
org (sign-in events) and the platform console's rows are written by nvr_system: the audit module's own capability
(`src/audit/audit.js`, reason `auth`), or the platform service's transaction. `audit.write(entry)` without a
transaction writes an org row only for an org in the scope of the request being handled, never on the row's own
word; code with no request scope (a guest link opened, an invitation accepted) writes the row in its own system
transaction.

Retention follows the plan limit `audit.retentionDays` (default 365; platform-visible rows are kept 2 years). A
daily job deletes older rows. Partition by month once the table passes about 50 M rows; that is a later migration,
and nothing in the app depends on the table being unpartitioned.

### 3.13 Migration files and runner

`src/db/migrations/` holds `NNNN_name.sql` files. `npm run migrate` applies them in order, each in one transaction,
as role `nvr_owner`, and records each in `app.schema_migrations(version, name, sha256, applied_at)`. The runner:
- takes `pg_advisory_lock(4242)`;
- refuses to run if an applied file's checksum has changed;
- refuses a file not applied yet whose number is below the newest applied one (gaps between numbers are fine);
- has no "down" migrations (rollback is a restore, §15.4).

| File | Content |
|---|---|
| `0001_base.sql` | extensions, schema, helper functions (§3.2) |
| `0002_catalogue.sql` | features, plans, plan_features, platform_switches, platform_state, permissions |
| `0003_orgs.sql` | orgs, sites, org_keys, org_feature_overrides, usage_counters |
| `0004_identity.sql` | users, credentials, sessions, challenges, tokens, throttle, rate_limits, outbox |
| `0005_access.sql` | roles, role_permissions, memberships, groups, group_members, invitations |
| `0006_devices.sql` | recorders, cameras, then grants (they point at both) |
| `0007_resources.sql` | views, tours, list versions, bookmarks, clips, evidence, settings changes and snapshots |
| `0008_sharing.sql` | share_links, api_keys |
| `0009_platform.sql` | platform_staff, platform_staff_orgs, support_sessions, approval_requests |
| `0010_audit.sql` | audit_events |

At startup the app checks that the database's newest applied version equals the newest file it ships with. If not,
it refuses to start, so schema drift is never silent.

---

## 4. Row-Level Security and the tenant context

### 4.1 What RLS protects, and what it doesn't

RLS is the **second lock**. It guarantees that a request working "in org A" cannot read or write rows of org B,
even when a query forgets its `WHERE org_id = …`. It does **not** decide finer rights: camera-level access,
schedules and permissions are decided by `can()`. The org list a transaction may see is computed from the policy
decision. It is never taken from the client.

### 4.2 Setting the context

`src/db/tx.js` exports two entry points:

```js
// Every request-scoped query goes through this. ctx comes from the request context (§9.1).
await db.tenant({ userId, orgIds, writeOrgId, requestId }, async (q) => { … q.query(sql, params) … });

// Privileged work; `reason` must be one of SYSTEM_REASONS (a frozen list); it is logged at debug level.
await db.system('auth', async (q) => { … });
```

`db.tenant` runs, in one round trip after `BEGIN`:

```sql
set local role nvr_app;
set local statement_timeout = '5s';
select set_config('app.user_id', $1, true),      -- '' for guests and API keys
       set_config('app.org_ids', $2, true),      -- comma-separated uuids, validated by the app
       set_config('app.org_id',  $3, true),      -- the one org writes may touch ('' = read only)
       set_config('app.request_id', $4, true);
```

`SYSTEM_REASONS` (frozen, in `src/db/tx.js`): `auth` (session, credential and user lookups before a tenant is
known), `throttle`, `crypto` (org keys), `policy-load`, `device-lookup` (Auto Connect, ISUP key sync, alert hub),
`scheduler` (previews, warm keeper: all recorders), `share-link`, `platform-console`, `outbox`, `retention`,
`bootstrap`, `migrate-json`. Each module may use only the reasons assigned to it in a table in the same file; the
source-grep test checks both.

`set_config(…, true)` is transaction-local, so a pooled connection never carries one request's context into the
next (spike: after the transaction, the setting is empty again). Everything uses parameters. Because the extended
protocol rejects several statements in one prepared query, a smuggled `; reset role` cannot run (spike: "cannot
insert multiple commands into a prepared statement").

**Rules:**
1. **Short transactions.** A handler never holds a transaction open while it talks to a recorder, because recorder
   calls take seconds. The pattern is: read with `db.tenant`, close, call the recorder, then write with a new
   `db.tenant`.
2. **`orgIds`** is normally `[activeOrg]`. When the request targets a resource of another org that the principal
   can reach through a cross-org grant, it is `[activeOrg, resourceOrg]`. List endpoints that include "shared with
   me" items pass the orgs that the policy snapshot found grants in. Platform console reads go through
   `db.system('platform-console')`, after a `can()` on a platform permission.
3. **`writeOrgId`** is the resource's org when the permission being used is a write; otherwise it is empty, so a
   read-only request cannot write anything at all.
4. `pg.Pool` size 10 (`NVR_APP_DB_POOL`, 2–50), `idleTimeoutMillis` 30 s, and `application_name` = `nvr-viewer`.

### 4.3 Checks that keep RLS honest (tests)

- A schema test lists every table in schema `app` that has an `org_id` column and asserts `relrowsecurity` and
  `relforcerowsecurity` are both true, and that the `tenant_read` and `tenant_write` policies (or a reviewed
  exception from a short allowlist: `orgs`, `roles`, `role_permissions`, `audit_events`, `support_sessions`,
  `org_feature_overrides`) exist. Two tables have `org_id` but deliberately no RLS, because `nvr_app` has no
  grant on them at all: `org_keys` and `platform_staff_orgs`; the test asserts that instead.
- A grants test asserts `nvr_app` has no privilege on `password_credentials`, `totp_credentials`,
  `recovery_codes`, `webauthn_credentials`, `org_keys`, `email_tokens`, `auth_challenges`, `login_throttle`,
  `platform_staff` or `email_outbox`, and no UPDATE or DELETE on `audit_events`.
- The RLS suite runs each tenant table under `nvr_app` with org A's context and asserts that org B's rows are
  invisible, can't be updated, and can't be inserted.

---

## 5. Today's data: `org_id` everywhere, and the JSON → Postgres migration

### 5.1 Where each piece of today's data goes

| Today (in `/data`) | Module | In Postgres | Notes |
|---|---|---|---|
| `nvrs.json` | `src/store.js` | `recorders` (+ `sites` "Main site") | `id` → `public_id`. `password` or `isupKey` → `secret_ciphertext`. `registrationId` → `device_id`. `connection` is derived: `isIsupRecorder()` → `isup`; CP Plus with `registrationId` and no host → `autoconnect`; otherwise `direct`. `tlsPin` and `tlsWaiting` are kept; unknown fields go to `extra`. |
| (camera lists, not stored) | `nvr-service.listCameras` | `cameras` | Upserted whenever a camera list is read (`present` and `last_seen_at`). |
| `views.json` | `src/views.js` | `views` | `id` → `slug`; `owner_user_id` null (shared); `position` = array index. |
| `tours.json` | `src/tours.js` | `tours` | Same. |
| `bookmarks.json` | `src/bookmarks/store.js` | `bookmarks` | `nvrId` → `recorder_id` through `public_id`. |
| `clips/` (files) + in-memory job list | `src/clips/mp4-jobs.js` | `clips` | One row per file found; `kind` from the file name; facts from the export note. |
| `evidence/export-notes/<clip>.json` | `src/clips/export-notes.js` | `clips.contained_secs`, `partial`, `start_at`, `end_at`, `recorder_name` | The note files are kept in place (not deleted) for rollback. |
| `evidence/<id>.json` + `.zip` | `src/evidence/packs.js` | `evidence_packs` | The zip stays where it is. |
| `settings-backups/<nvr>/changes.json` | `settings-change/backup-store.js` | `settings_changes` | Encrypted. |
| `settings-backups/<nvr>/snapshots/*.json` | same | `settings_snapshots` | Encrypted. |
| `live-alerts.json` | `src/alerts/alert-settings.js` | `recorders.live_alerts` | Per recorder. |
| `go2rtc.yaml`, `previews/` | media, previews | unchanged (files) | Rebuilt from recorders at start; previews are keyed by `public_id`. |

### 5.2 Repository interfaces

Each store keeps **its current method names and return shapes** (`list`, `get`, `add`, `update`, `pinTls`,
`noteWaitingCertificate`, `forgetCertificate`, `remove`, …), so the rest of the app doesn't change. There are two
implementations:
- `*.json.js`: today's code moved behind the interface;
- `*.pg.js`: SQL.

Both take a **scope**: `{ orgIds, writeOrgId, userId }` in Postgres mode, ignored in JSON mode. Callers that have
no request (connectors, key sync, alert hub, previews scheduler, warm keeper) use explicit system methods:
`recorders.byDevice(connection, deviceId)`, `recorders.allForKeySync()`, `recorders.allForScheduler()`. Each of
those is one of the `db.system()` reasons.

One shared **contract test suite** per repository runs against both implementations (JSON on a temp dir, Postgres
on PGlite). This is what guarantees that the switch changes nothing visible.

Hot paths stay in memory. `store.get(id)` is called on every media request today. The Postgres recorder repository
keeps a per-process read-through cache keyed by `public_id` (5 s TTL; dropped on any write through this process),
which stays correct with several processes later because of the short TTL plus `updated_at` checks where sessions
are cached.

### 5.3 The migration script

`npm run migrate:json -- --data /data [--dry-run]` (`scripts/migrate-json-to-pg.js`, runs as `nvr_system`):

1. **Preconditions:**
   - the schema is migrated;
   - the master key file is present;
   - the app is **stopped** (the script checks for no fresh `*.tmp` files and takes the advisory lock the app
     also takes at start).
2. **Platform org.** Creates the platform org if it is missing: slug `platform`, kind `platform`, plan `internal`.
   Then its data key, and the site "Main site" (time zone `Asia/Kolkata`).
3. **Data.** Inserts recorders, cameras (none yet), views, tours, bookmarks, clips plus notes, evidence packs,
   settings changes and snapshots, and live-alert settings, all with `org_id` = the platform org. Secrets are
   encrypted on the way in.
4. **Idempotent.** Every insert is `on conflict do nothing`, keyed by the old id, so re-running after a partial
   failure is safe. Each file is one transaction.
5. **Verification.** The script reads everything back through the Postgres repositories and compares it with the
   JSON repositories, field by field, through `toPublic()` (secrets are compared after decryption, in memory, and
   never printed). It prints counts only. Exit code 0 means identical.
6. **No changes to the JSON files.** The script writes a marker `/data/MIGRATED_TO_PG` holding the time and the
   counts. If `NVR_APP_STORAGE=json` starts and finds that marker, it logs a loud warning that data written since
   then lives in Postgres.

**Decision:** today's data goes into **the platform org itself**. These are our own recorders, and the platform org
is "our own organisation" in the user's words. A recorder can later be moved to a customer org with the transfer
feature (Phase 3).

### 5.4 Ids and compatibility

- Recorder `public_id` stays 8 hex digits, and new ones are generated the same way. A unique-violation retry loop
  (at most 5 attempts) handles the rare collision (32 bits: about one collision in 9,000 recorders by the birthday
  bound, so a retry is needed, not a bigger id).
- Stream names, deep links (`#/live?view=…`, `?nvr=…`) and the UI's ids don't change.
- The API's JSON shapes are unchanged, plus additions: `org` on recorders, and the capability document (§8.5).

---

## 6. Feature catalogue, plans and limits

### 6.1 How a feature decision is made (layers 1 and 2)

```
effective(org, key):
  f = catalogue[key]                                  # unknown key -> error at startup, never at runtime
  if platformSwitches[key] == off                  -> OFF ('FEATURE_DISABLED_PLATFORM')
  if f.platform_only and org.kind != 'platform'    -> OFF (source 'platformOnly'; the code is NOT_IN_PLAN)
  base = planFeatures[org.plan][key] ?? {enabled:false}
  o = overrides[org][key] where not expired           # an expiry that can't be read counts as passed
  v = o ?? base                                       # an override replaces the plan's value
  if org.parent and not effective(parent, key).enabled -> OFF ('PARENT_CEILING')
  for r in f.requires: if not effective(org, r).enabled -> OFF (source 'requires', naming r)
                                                      # r off for ANY reason (plan, override, kill switch,
                                                      # platform-only, parent, its own requires) -> OFF
  limits: value = v.limit_value (null = unlimited); a child's limit is its own (not pooled), but a parent's
          `reseller.*` limits cap how much it can hand out (§6.4)
```

`entitlements(org)` computes this for every key once per snapshot (§8.4). The result is a frozen
`Map<key, {enabled, limit, source: 'plan'|'override'|'killswitch'|'platformOnly'|'parent'|'requires'}>`. The
`source` lets the UI explain why something is off: `killswitch` maps to `FEATURE_DISABLED_PLATFORM`, `parent` to
`PARENT_CEILING`, and every other source to `NOT_IN_PLAN`.

Limit values (as built in `src/features/entitlements.js`):
- a limit that resolves **off** has the value **0** (nothing allowed); switches carry no value (`null`);
- an override of a limit with `limit_value` **null** means unlimited; an override that gives no value keeps the
  plan's value;
- a limit missing from a plan is 0.

### 6.2 The catalogue

The guarded routes refer to today's routes (see §9.3 for the full route table). "UI" means a browser-only feature:
the server has nothing to refuse, so the switch hides it in the UI only, and that is acceptable because it costs
nothing and reveals nothing. Plans: **F** Free, **P** Pro, **B** Business, **I** Integrator, **E** Enterprise,
**X** Internal (the platform org). ● on, ○ off, a number is a limit, ∞ is unlimited.

**Live**

| Key | What it guards | F | P | B | I | E | X |
|---|---|---|---|---|---|---|---|
| `live.view` | `/media/api/ws` live names; `/media/*.html`; `GET /api/nvrs/:id/cameras`; `…/snapshot/:stream`; `…/live-problem/:stream`; `POST /api/live-stats` | ● | ● | ● | ● | ● | ● |
| `live.hd` | Main streams (`streamId % 100 == 1`) at the media WS and snapshot; sub streams need only `live.view` | ○ | ● | ● | ● | ● | ● |
| `live.lowLatency` | WebRTC: `POST /api/live-presence`; the media proxy refuses `webrtc/offer` frames when off (§9.4) | ○ | ● | ● | ● | ● | ● |
| `live.audio` | Sound in live video (UI mute lock now; a server stream without audio later, §16) | ● | ● | ● | ● | ● | ● |
| `live.ptz` | `GET /api/nvrs/:id/ptz`, `POST …/cameras/:no/ptz` | ○ | ● | ● | ● | ● | ● |
| `live.talk` | `GET /api/nvrs/:id/talk`, WS `/api/nvrs/:id/talk/:ch` | ○ | ● | ● | ● | ● | ● |
| `live.views` | `GET/PUT /api/views` (saved views); limit `limit.views` | ● | ● | ● | ● | ● | ● |
| `live.customLayouts` | `PUT /api/views` with a drawn `shape` (presets stay allowed) | ○ | ● | ● | ● | ● | ● |
| `live.tours` | `GET/PUT /api/tours` | ○ | ● | ● | ● | ● | ● |
| `live.wall` | UI: full-screen wall mode | ● | ● | ● | ● | ● | ● |
| `live.popout` | UI: pop-out windows | ○ | ● | ● | ● | ● | ● |
| `live.replay` | UI: instant replay buffer on tiles | ○ | ● | ● | ● | ● | ● |
| `live.clips` | `POST /api/nvrs/:id/clips` (record from live); counts toward `limit.storageGb` | ○ | ● | ● | ● | ● | ● |
| `live.shareQr` | UI: "Show QR" deep links (they still need a sign-in) | ● | ● | ● | ● | ● | ● |

**Recordings**

| Key | What it guards | F | P | B | I | E | X |
|---|---|---|---|---|---|---|---|
| `recordings.playback` | `GET …/recordings`, `…/recordings/support`, `…/recordings/calendar`, `POST/DELETE …/playback`, `…/control`; `/media/api/ws` `_pb_` names | ● | ● | ● | ● | ● | ● |
| `recordings.sync` | UI: multi-camera synced playback; server: max 4 open play sessions per user | ○ | ● | ● | ● | ● | ● |
| `recordings.previews` | `GET /api/previews`, `…/previews/:no`, `…/previews/:no/times` | ○ | ● | ● | ● | ● | ● |
| `recordings.events` | `GET /api/nvrs/:id/events` | ● | ● | ● | ● | ● | ● |
| `recordings.export` | `POST /api/nvrs/:id/exports`, `GET /api/clips*`, `…/file`, `…/stop`, `DELETE /api/clips/:id` | ○ | ● | ● | ● | ● | ● |
| `recordings.evidence` | `/api/evidence*`, `POST /api/clips/:id/evidence` | ○ | ○ | ● | ● | ● | ● |
| `recordings.bookmarks` | `/api/bookmarks*` | ● | ● | ● | ● | ● | ● |

**Recorders and health**

| Key | What it guards | F | P | B | I | E | X |
|---|---|---|---|---|---|---|---|
| `recorders.direct` | Add, edit or test a recorder by address (`POST /api/nvrs`, `/api/nvrs/test`, `PUT`) | ● | ● | ● | ● | ● | ● |
| `recorders.autoConnect` | CP Plus over Auto Connect: same routes with a Registration ID; `/api/nvrs/:id/certificate*` | ● | ● | ● | ● | ● | ● |
| `recorders.isup` | Hikvision over ISUP: same routes with a device ID | ● | ● | ● | ● | ● | ● |
| `recorders.qrScan` | UI: add a recorder by QR code | ● | ● | ● | ● | ● | ● |
| `org.sites` | More than one site; `/api/orgs/:org/sites` writes | ○ | ○ | ● | ● | ● | ● |
| `health.recorder` | `GET …/health`, `…/recorder-health`, `…/overview` | ● | ● | ● | ● | ● | ● |
| `health.fleet` | UI fleet view and the fleet summary endpoint (later: across customer orgs) | ○ | ○ | ● | ● | ● | ● |
| `tools.reconnect` | `POST /api/nvrs/:id/reconnect` | ○ | ● | ● | ● | ● | ● |

**Settings and alerts**

| Key | What it guards | F | P | B | I | E | X |
|---|---|---|---|---|---|---|---|
| `settings.read` | `GET …/settings`, `…/camera-config`, `…/camera-settings/:cam`, `…/editable`, `…/changes*`, `…/settings-backups` | ○ | ● | ● | ● | ● | ● |
| `settings.write` | `PUT …/settings`, `PUT …/camera-config/:ch`, `POST …/camera-search`, `PUT …/cameras/:no/name`, `POST …/changes`, `…/undo` | ○ | ○ | ● | ● | ● | ● |
| `settings.writeCpplus` | CP Plus writes (today `NVR_APP_CPPLUS_WRITES`); requires `settings.write` | ○ | ○ | ○ | ○ | ○ | ● |
| `settings.backup` | `POST …/settings-backups`, `…/restore` | ○ | ○ | ● | ● | ● | ● |
| `alerts.live` | `GET /api/alerts`, `/api/alerts/stream`, `…/live-alerts*` | ○ | ● | ● | ● | ● | ● |

**Sharing, administration, security**

| Key | What it guards | F | P | B | I | E | X |
|---|---|---|---|---|---|---|---|
| `members.invite` | `/api/orgs/:org/invitations`, members routes; limit `limit.members` | ● | ● | ● | ● | ● | ● |
| `members.groups` | `/api/orgs/:org/groups*` | ○ | ○ | ● | ● | ● | ● |
| `roles.custom` | `POST/PUT/DELETE /api/orgs/:org/roles` | ○ | ○ | ● | ● | ● | ● |
| `sharing.grants` | `/api/orgs/:org/grants*` on a site, recorder or camera | ○ | ● | ● | ● | ● | ● |
| `sharing.schedules` | `valid_from`, `valid_until`, `schedule` on grants | ○ | ○ | ● | ● | ● | ● |
| `sharing.ipAllowlist` | `ip_allow` on grants and links; `security.ipAllowlist` on the org | ○ | ○ | ○ | ● | ● | ● |
| `sharing.crossOrg` | grants whose subject is a user outside the org, or another org | ○ | ● | ● | ● | ● | ● |
| `sharing.guestLinks` | `/api/orgs/:org/share-links*`, `/s/:token`; limit `limit.guestLinks` | ○ | ● | ● | ● | ● | ● |
| `audit.log` | `GET /api/orgs/:org/audit` | ○ | ○ | ● | ● | ● | ● |
| `audit.export` | `GET /api/orgs/:org/audit/export` (CSV) | ○ | ○ | ○ | ● | ● | ● |
| `security.require2fa` | the org setting "everyone must use 2FA" | ○ | ● | ● | ● | ● | ● |
| `security.sso` | Google and Microsoft sign-in enforced for the org (later) | ○ | ○ | ○ | ○ | ● | ● |
| `support.approvalRequired` | the org setting "support access needs our approval" | ○ | ○ | ○ | ○ | ● | ○ |
| `api.keys` | `/api/orgs/:org/api-keys*`, API-key authentication; limit `limit.apiKeys` | ○ | ○ | ● | ● | ● | ● |
| `api.webhooks` | later | ○ | ○ | ○ | ● | ● | ● |
| `integrator.customers` | `POST /api/orgs/:org/children`, entering child orgs as the integrator; limit `limit.customerOrgs` | ○ | ○ | ○ | ● | ○ | ● |
| `integrator.transfer` | hand a recorder to a customer org (Phase 3) | ○ | ○ | ○ | ● | ○ | ○ |
| `whiteLabel` | branding (later) | ○ | ○ | ○ | ● | ● | ○ |
| `ai.lab` | the AI lab (`#/lab`, the lab server); **platform_only** | ○ | ○ | ○ | ○ | ○ | ● |

**Platform-only tools** (`platform_only`, on only in the Internal plan, and used only by staff with the matching
platform permission):

| Key | What it guards |
|---|---|
| `tools.rpcConsole` | `POST /api/nvrs/:id/rpc` (also still needs `NVR_APP_RPC_CONSOLE=1`) |
| `tools.diagnostics` | `GET /api/logs`, `GET /api/diagnostics`, `GET /api/live-stats` (all hold data from every org) |

**Dependencies** (`requires`; decided 2026-12-22, see §6.5): a switch is on only if every switch it requires is
on.

| Key | Requires |
|---|---|
| `settings.writeCpplus` | `settings.write` |
| `audit.export` | `audit.log` |
| `sharing.schedules` | `sharing.grants` |
| `sharing.crossOrg` | `sharing.grants` |
| `recordings.evidence` | `recordings.export` |
| `live.customLayouts` | `live.views` |

**The internal plan** (decided 2026-12-22): `integrator.customers` is on, so the platform org's Owners and Admins
hold `customers.manage`, and `limit.customerOrgs` is unlimited there. `support.approvalRequired` stays off for the
platform org, so nobody there holds `support.approve`. `ai.lab` is on in the plan, and the running app still
follows `NVR_APP_LAB` (§9.2).

**Limits** (`kind = 'limit'`; the value applies when the feature is on):

| Key | Unit | Counted as | F | P | B | I | E | X |
|---|---|---|---|---|---|---|---|---|
| `limit.recorders` | count | rows in `recorders` | 1 | 4 | 25 | 25 | ∞ | ∞ |
| `limit.cameras` | count | `cameras` where `present` | 8 | 32 | 256 | 256 | ∞ | ∞ |
| `limit.members` | count | active memberships + pending invitations | 3 | 10 | 100 | 100 | ∞ | ∞ |
| `limit.concurrentStreams` | count | open media WebSockets of the org, in memory | 4 | 16 | 64 | 64 | 256 | ∞ |
| `limit.storageGb` | GB | `usage_counters.storage_bytes` (clips + evidence) | 1 | 10 | 100 | 100 | 1000 | ∞ |
| `limit.exportMinutesMonth` | minutes | `usage_counters.export_minutes` for the month | 0 | 120 | 1200 | 1200 | ∞ | ∞ |
| `limit.playbackDays` | days | how far back playback, events and previews may go | 7 | 30 | 90 | 90 | ∞ | ∞ |
| `limit.views` | count | shared + personal views | 5 | 50 | 500 | 500 | ∞ | ∞ |
| `limit.guestLinks` | count | active share links | 0 | 10 | 100 | 100 | ∞ | ∞ |
| `limit.guestLinkDays` | days | longest share-link life | 0 | 7 | 30 | 30 | 365 | ∞ |
| `limit.apiKeys` | count | active API keys | 0 | 0 | 5 | 20 | 50 | ∞ |
| `limit.customerOrgs` | count | child orgs | 0 | 0 | 0 | 50 | 0 | ∞ |
| `audit.retentionDays` | days | audit rows kept | 30 | 90 | 365 | 365 | 730 | 730 |

The plan values above are **placeholders for the business to set** (open question Q4). The mechanism doesn't
depend on them.

### 6.3 Enforcing limits

- **Counted limits** (recorders, cameras, members, views, guest links, API keys, customer orgs) are checked inside
  the same transaction that creates the row: `select count(*) … for update` on the org's row in `orgs` serialises
  concurrent creates for one org. Going over gives `409 LIMIT_REACHED` with `{limit, used}`.
- **Cameras** are counted as they appear: a recorder whose new cameras would exceed the limit still connects. The
  cameras over the limit are marked `present` but **not viewable** (`LIMIT_REACHED` at the media path), and the UI
  shows "4 cameras over your plan".
- **Concurrent streams:** an in-memory counter per org in the media proxy. Phase 4 moves it to Redis.
- **Metered limits** (export minutes, storage): a save takes its place up front. The export is checked against
  the remaining minutes, and every save (live clip, export, evidence pack) against the remaining storage, next to
  what saves still running have reserved; the place is held until the save ends. A size not known yet is
  estimated at 4 Mbit/s for the save's length (an evidence pack: its video's size, twice with a watermark). When
  the save ends, the counter is incremented by the real duration and size (`usage_counters` upsert; minutes in the
  month the export was checked against), and its place is freed; a failed save only frees it. The places are kept
  in memory, per org, like the saves themselves, so a restart leaves nothing reserved in the counters
  (`src/tenancy/usage-meter.js`). Storage is subtracted when a file is deleted. `LIMIT_REACHED` details carry
  `inProgress` when saves still running hold places.
- **Lowering a limit** below current use never deletes anything: new additions are refused until use drops below.

### 6.4 Parents and children (integrators)

- A switch that is **off for the parent is off for the child**, whatever the child's plan or overrides say (the
  ceiling).
- Limits are **per org**. The integrator's own `limit.customerOrgs` caps how many children it can create. Pooled
  "total cameras across all my customers" is not in v1 (open question Q5).
- An integrator may adjust its children's switches **only downward** from what it has itself (a `reseller`
  override API with the same table, `set_by` = the integrator user, refused above the parent's own effective
  value). In v1 only platform staff set overrides; the reseller API comes with the integrator milestone (M7).

### 6.5 Dependencies: switches that change together (decision 2026-12-22)

The user's rule: dependent switches are enabled together, and the screen says so before the click. The code is in
`src/features/graph.js` and `src/features/dependencies.js`.

- **Shown before the click.** Every catalogue entry carries `requires` and `requiredBy` (both direct).
  `toggleEffects(key)` gives `{onAlsoTurnsOn, offAlsoTurnsOff}` (transitive), so the admin screen can say
  "turning this on also turns on Sharing".
- **Turning a switch on** also turns on everything it requires, transitively (`requiresClosure`).
- **Turning a switch off** also turns off everything that requires it, transitively (`dependentsOf`). This is the
  symmetric case: the result lists those switches, so the UI can warn before saving.
- **The planner** `planToggle({current, key, on, ceiling})` is pure. On success it returns
  `{ok: true, next, changes, needsConfirmation}`:
  - `next` is the whole new switch state;
  - `changes` lists every switch it changed automatically, each as `{key, on, reason: 'required'|'dependent',
    cause}`;
  - `needsConfirmation` is true when `changes` is not empty.
- **All or nothing.** When turning on, if the switch or anything it requires is blocked, the whole change is
  refused: `{ok: false, code: 'FEATURE_BLOCKED'|'REQUIRED_FEATURE_BLOCKED', blocker, blockedBy}`.
  - The blocks are a kill switch, `platformOnly` (for any org but the platform org) and the parent's ceiling.
  - `ceilingFor({orgKind, switchedOff, parent})` builds them.
  - Turning off is never refused.
- **The platform console** (T4.3) runs the planner on the org's current values and writes one override per changed
  switch, in one transaction, with the same reason.
- **Checked at load** (the app does not start otherwise):
  - every `requires` key exists;
  - there are no cycles;
  - every built-in plan already satisfies its `requires` (no switch on with something it needs off).
- **Entitlements stay safe on their own.** Whatever the stored overrides say, a feature whose requirement is off
  for any reason resolves off (§6.1). The cascade only keeps the stored values tidy.
- **Limits with `requires`** (none today): the limit's on/off flag cascades like a switch, and its value is left as
  it was. A limit that resolves off counts as 0.

---

## 7. Permissions and role templates

### 7.1 Org permissions

Each permission is given at a resource level and needs a feature. "W" means a write: it is refused in a read-only
support session. "S" means sensitive: it needs a fresh sign-in within 10 minutes.

| Permission | Level | Feature | W | S | Allows |
|---|---|---|---|---|---|
| `recorders.read` | recorder | – | | | see the recorder in lists, its status and overview |
| `live.view` | camera | `live.view` | | | watch live (sub stream), snapshot, live-problem |
| `live.hd` | camera | `live.hd` | | | watch the main stream |
| `live.lowLatency` | camera | `live.lowLatency` | | | WebRTC |
| `live.audio` | camera | `live.audio` | | | hear sound |
| `ptz.control` | camera | `live.ptz` | W | | move and zoom the camera |
| `talk.use` | camera | `live.talk` | W | | two-way talk |
| `clips.record` | camera | `live.clips` | W | | record a clip from live |
| `playback.view` | camera | `recordings.playback` | | | recordings, calendar, playback |
| `previews.view` | camera | `recordings.previews` | | | timeline pictures |
| `events.view` | recorder | `recordings.events` | | | the recorder's event log (camera entries filtered) |
| `exports.create` | camera | `recordings.export` | W | | save a recording as MP4 |
| `exports.read` | camera | `recordings.export` | | | list, see and play saved videos |
| `exports.download` | camera | `recordings.export` | | | download the file |
| `exports.manage` | org | `recordings.export` | W | | stop or delete anyone's saved videos (everyone may delete their own) |
| `evidence.create` | camera | `recordings.evidence` | W | | make an evidence pack |
| `evidence.read` | camera | `recordings.evidence` | | | list and see packs |
| `evidence.download` | camera | `recordings.evidence` | | | download a pack |
| `evidence.manage` | org | `recordings.evidence` | W | | delete packs |
| `bookmarks.read` | camera | `recordings.bookmarks` | | | see bookmarks |
| `bookmarks.write` | camera | `recordings.bookmarks` | W | | add, and edit or delete one's own |
| `bookmarks.manage` | org | `recordings.bookmarks` | W | | edit or delete anyone's |
| `health.view` | recorder | `health.recorder` | | | health and disks |
| `settings.read` | recorder | `settings.read` | | | read settings, changes, backups |
| `settings.write` | recorder | `settings.write` | W | | change settings, undo |
| `settings.backup` | recorder | `settings.backup` | W | | take a backup |
| `settings.restore` | recorder | `settings.backup` | W | S | restore a backup |
| `alerts.view` | recorder | `alerts.live` | | | live alerts |
| `alerts.manage` | recorder | `alerts.live` | W | | turn alerts on or off, triggers |
| `views.read` | org | `live.views` | | | see shared views and tours |
| `views.manage` | org | `live.views` | W | | change shared views (anyone may keep personal views) |
| `tours.manage` | org | `live.tours` | W | | change shared tours |
| `recorders.manage` | site | – | W | | add, edit and remove recorders in the site |
| `recorders.approveCertificate` | recorder | `recorders.autoConnect` | W | S | approve or forget a CP Plus certificate |
| `recorders.reconnect` | recorder | `tools.reconnect` | W | | reconnect |
| `sites.manage` | org | `org.sites` | W | | create, rename and delete sites |
| `members.read` | org | – | | | see the member list |
| `members.manage` | org | `members.invite` | W | | invite, remove, change roles (never above your own, §7.3) |
| `groups.manage` | org | `members.groups` | W | | groups and their members |
| `roles.manage` | org | `roles.custom` | W | | custom roles |
| `grants.manage` | org | `sharing.grants` | W | | grants inside the org |
| `grants.crossOrg` | org | `sharing.crossOrg` | W | | grants to outside users and orgs |
| `shareLinks.manage` | org | `sharing.guestLinks` | W | | guest links |
| `audit.read` | org | `audit.log` | | | the org's audit log |
| `apiKeys.manage` | org | `api.keys` | W | S | API keys |
| `org.settings` | org | – | W | S | the org's name and security settings (2FA rule, IP list, support approval) |
| `support.approve` | org | `support.approvalRequired` | W | | approve or deny support access requests, end support sessions |
| `customers.manage` | org | `integrator.customers` | W | | create and manage customer orgs |
| `billing.manage` | org | – | W | S | billing (later) |
| `org.owner` | org | – | W | S | transfer ownership, delete the org |
| `lab.use` | org | `ai.lab` | | | the AI lab |

### 7.2 Platform permissions (only through `platform_staff`, never in a customer org's roles)

| Permission | S | Allows |
|---|---|---|
| `platform.orgs.read` | | list and search orgs, see plans, usage and health |
| `platform.orgs.manage` | S | create, suspend and restore orgs; change plans; move an org under an integrator |
| `platform.orgs.delete` | S | delete an org (30-day grace, then crypto-shred) |
| `platform.orgs.enter` | | "enter organisation" as oneself (§11.2) |
| `platform.impersonate` | S | "view as user", read-only |
| `platform.impersonate.write` | S | elevate an impersonation to writes (Super Admin only) |
| `platform.orgs.enter.write` | S | elevate an "enter" session to writes (step-up and a reason; §11.2) |
| `platform.features.manage` | S | plans, per-org overrides |
| `platform.killSwitch` | S | global kill switches |
| `platform.staff.manage` | S | staff, their platform roles and org lists |
| `platform.audit.read` | | the platform audit log |
| `platform.billing` | | billing data (later) |
| `platform.diagnostics` | | logs, diagnostics, live-stats across orgs, the RPC console |
| `platform.breakGlass` | S | break-glass entry into an org that requires approval |

In `src/policy/permissions.js`, platform permissions are stored with `level: 'org'` (the `resource_level` column
has no platform value) and no feature. The write flag (W) is set on `orgs.manage`, `orgs.delete`,
`impersonate.write`, `features.manage`, `killSwitch`, `staff.manage` and `breakGlass`.

### 7.3 Built-in roles

Org role templates (`org_id` null, `is_builtin` true). Orgs can't edit them, but can copy them into custom roles.

| Role | Permissions |
|---|---|
| **Owner** | everything in §7.1 |
| **Admin** | everything except `org.owner` and `billing.manage` |
| **Operator** | `recorders.read`, all `live.*`, `ptz.control`, `talk.use`, `clips.record`, `playback.view`, `previews.view`, `events.view`, `exports.create/read/download`, `evidence.create/read/download`, `bookmarks.read/write`, `health.view`, `settings.read`, `alerts.view`, `views.read`, `views.manage`, `tours.manage`, `members.read`, `recorders.reconnect` |
| **Viewer** | `recorders.read`, `live.view`, `live.hd`, `live.lowLatency`, `live.audio`, `playback.view`, `previews.view`, `events.view`, `exports.read`, `bookmarks.read`, `views.read`, `alerts.view` |
| **Guard** | `recorders.read`, `live.view`, `live.lowLatency`, `live.audio`, `ptz.control`, `talk.use`, `alerts.view`, `views.read`, `bookmarks.read`, `bookmarks.write`, `playback.view` (usually given with a schedule and `playback_max_days = 1`) |
| **Installer** | `recorders.read`, `recorders.manage`, `recorders.approveCertificate`, `recorders.reconnect`, `health.view`, `settings.read`, `settings.write`, `settings.backup`, `settings.restore`, `live.view`, `live.hd`, `playback.view`, `events.view`, `alerts.view`, `alerts.manage`, `sites.manage` |
| **Live only** (sharing preset) | `recorders.read`, `live.view`, `live.audio` |
| **Live and recordings** (sharing preset) | `recorders.read`, `live.view`, `live.hd`, `live.audio`, `playback.view`, `previews.view`, `exports.read` |

Platform roles (`scope = 'platform'`):

| Role | Platform permissions | Rights when entering an org |
|---|---|---|
| **Super Admin** | all of §7.2 | as Admin (`org.owner` and `billing.manage` only with step-up) |
| **Platform Admin** | all except `platform.staff.manage`, `platform.killSwitch`, `platform.breakGlass` and `platform.impersonate.write` | as Admin, without `org.owner` |
| **Support** | `platform.orgs.read`, `platform.orgs.enter`, `platform.orgs.enter.write`, `platform.impersonate`, `platform.audit.read`, `platform.diagnostics` | as Operator, **read-only** until an enter session is elevated (`platform.orgs.enter.write`, §11.2); never writes while impersonating |
| **Billing** | `platform.orgs.read`, `platform.orgs.enter`, `platform.billing` | `members.read` only, **always read-only** |
| **Read-only auditor** | `platform.orgs.read`, `platform.orgs.enter`, `platform.audit.read` | Viewer plus `audit.read`, **always read-only** |

Billing and the auditor may enter an org, read-only only (decision 2026-12-22). Their roles carry
`enterReadOnly`, so an enter session by either is masked with `SUPPORT_READ_ONLY` on every write, even if the
session was opened in write mode, and it can't be elevated. An unknown platform role is treated the same way.

**No escalation, ever:**
- You can grant, invite with, or put into a custom role only permissions you hold yourself, at that resource.
- Only an Owner can make another Owner.
- The last Owner can't leave or be demoted.
- A custom role can never hold a permission whose feature the org lacks. If the org later loses the feature, the
  permission simply stops working (layer 2 refuses); it is not deleted.

---

## 8. The policy engine: `can()`

### 8.1 Types

```js
/** @typedef {{ type: 'org'|'site'|'recorder'|'camera', orgId: string, siteId?: string,
 *              recorderId?: string, cameraId?: string, cameraNo?: number }} ResourceRef */
/** @typedef {{
 *   kind: 'legacy'|'user'|'guest'|'apiKey',
 *   userId?: string, sessionId?: string, authAt?: number, amr?: string[],
 *   support?: { id: string, orgId: string, mode: 'enter'|'impersonate', staffUserId: string,
 *               targetUserId?: string, writeAllowed: boolean, expiresAt: number, breakGlass: boolean },
 *   staff?: { roleKey: string, platformPerms: Set<string>, orgScope: 'all'|'list', orgs: Map<string, boolean> },
 *   apiKey?: { id: string, orgId: string, scopes: Set<string>, siteIds?: string[], expiresAt?: number },
 *   shareLink?: { id: string, orgId: string, resource?: ResourceRef, resources?: ResourceRef[],
 *                 perms: Set<string>, validFrom?: number, validUntil?: number, ipAllow?: string[],
 *                 playbackFrom?: number, playbackTo?: number },
 * }} Principal */
/** @typedef {{ now: number, ip: string, requestId: string }} Context */
/** @typedef {{ allow: true, obligations: { playbackFrom: number|null, playbackTo?: number, until: number|null,
 *                                             readOnly: boolean } }
 *          | { allow: false, code: DenyCode, status: 401|403|404|409, feature?: string,
 *              method?: 'passkey' }} Decision */
```

Deny codes: `NOT_FOUND` (404: no right at all here, so existence is not revealed), `FEATURE_DISABLED_PLATFORM`,
`NOT_IN_PLAN`, `PARENT_CEILING`, `PERMISSION_DENIED`, `OUTSIDE_SCHEDULE`, `OUTSIDE_VALIDITY`,
`IP_NOT_ALLOWED`, `SUPPORT_READ_ONLY`, `STEP_UP_REQUIRED` (401), `ORG_SUSPENDED`, `LIMIT_REACHED` (409),
`PLAYBACK_TOO_OLD`, `MFA_SETUP_REQUIRED` (the org requires 2FA and this session has no second factor). All
the others are 403.

- `support.orgId` is the org the support session is for: it gives nothing in any other org.
- `playbackTo` is set only for a guest link with a stretch of recordings.

### 8.2 The algorithm

`can()` is **pure and synchronous**. It reads only the principal, the snapshot and the context; the snapshot is
loaded before (§8.4). That makes it cheap to call per camera when filtering lists, and trivial to unit-test
exhaustively.

```
can(principal, perm, res, ctx, snap):                   # as built in src/policy/can.js
  P = PERMISSIONS[perm]                                  # unknown perm -> throw (programming error)

  # 0. Who and where
  if principal.kind == 'legacy': return feature(P) on ? ALLOW (no obligations) : DENY its code  # §9.2
  if P.scope == 'platform':                       # before any org status check: staff restore suspended orgs
     if snap is null: return res ? DENY PERMISSION_DENIED : platformCan(principal, perm, ctx)   # platform-wide
     d = platformCanForOrg(principal, perm, snap.org, ctx)                                      # §8.3
     if d.allow and res and (res.orgId != snap.org.id or snap.tree.pathOf(res) is null): return DENY NOT_FOUND
     return d
  session = supportSessionFor(principal, ctx, snap)   # a signed-in user's live session for this org, in scope
  if session?.mode != 'enter' and snap.org.security.ipAllowlist excludes ctx.ip:
     return DENY IP_NOT_ALLOWED                       # one answer for everything, before the lookup

  # 1. Where is it, and does this principal hold anything there?
  path = snap.tree.pathOf(res)          # [org, site, recorder, camera], from the snapshot's resource index
  if path is null: return DENY NOT_FOUND                    # not in this org (or a camera without a row)
  sources = rightsAt(principal, path, snap) minus gone ones # active AND sleeping sources (below); a source
                                                            # whose validity ended > 30 days ago is gone
  if sources is empty: return DENY NOT_FOUND                # holds nothing here: existence is not revealed,
                                                            # nor the org's plan
  if snap.org.status != 'active' and not session: return DENY ORG_SUSPENDED (403)
  if no source is active: return DENY sleepingReason(sources, perm) ?? NOT_FOUND     # before the plan

  # 2. Layers 1 + 2: the feature, judged on the org that OWNS the resource
  for f in [principal feature (api.keys for an API key, sharing.guestLinks for a guest link), P.feature]:
     e = snap.entitlements.get(f)
     if not e.enabled: return DENY (killswitch ? FEATURE_DISABLED_PLATFORM : parent ? PARENT_CEILING
                                    : NOT_IN_PLAN), 403, {feature: f}

  # 3. Layer 3: an active source holding the permission
  granting = sources where active now and perm in perms
  if granting is empty:
     return DENY sleepingReason(sources, perm) ?? PERMISSION_DENIED, 403
        # sleepingReason: the codes of the sleeping sources that hold perm, in the order
        # IP_NOT_ALLOWED, then OUTSIDE_SCHEDULE, then OUTSIDE_VALIDITY (the first one present wins)

  # 4. Support session mode
  if principal.support and P.is_write and not supportWrites(principal): return DENY SUPPORT_READ_ONLY
        # supportWrites: writeAllowed, and, checked on every call in both the staff record and its role:
        # impersonate -> platform.impersonate.write; enter -> platform.orgs.enter.write (§11.2), never for
        # a role with enterReadOnly (§7.3)
  if P.is_sensitive:
     if principal.support?.mode == 'impersonate': return DENY PERMISSION_DENIED          # never
     if principal.kind in ('apiKey', 'guest'): return DENY PERMISSION_DENIED             # they can't step up
     if not (principal.authAt <= ctx.now and ctx.now - principal.authAt <= 10 min):
        return DENY STEP_UP_REQUIRED (401)                    # a sign-in time in the future is not fresh

  # 5. Obligations from the granting sources (union semantics: the most generous active source wins)
  maxDays = min(max(c.playbackMaxDays ?? ∞), snap.entitlements['limit.playbackDays'] (off = 0))
            # a limit or cap that is NaN, ±Infinity, negative or not a number counts as 0 (cleanLimit)
  until   = max(c.until), null if any source is open-ended; then min with principal.support.expiresAt
            (a source's until is the earlier of its valid_until and the end of its schedule window)
  playbackFrom = maxDays == ∞ ? null : ctx.now - maxDays*86400e3
  guest link: playbackFrom = max(playbackFrom, link.playbackFrom); playbackTo = link.playbackTo
  return ALLOW { playbackFrom, playbackTo?, until, readOnly: support and not supportWrites(principal) }
```

**`rightsAt(principal, path, ctx, snap)`** collects permission sets from every source that applies, each with its
constraints, and marks each one **active now** or sleeping (with the reason):

| Source | Applies when | Gives |
|---|---|---|
| Membership | `principal.userId` is an active member of `snap.org` | the role's permissions on the org node (covers every node below) |
| User grant | `subject_user_id = userId`, and the grant's node is on `path`; the org has `sharing.grants`, and also `sharing.crossOrg` when the user is not an active member of the org | the grant role's permissions |
| Group grant | the subject group is in the user's groups **in the grant's org**; the org has `sharing.grants` | same |
| Org grant | the subject org is one where the user is an active member; the org has `sharing.crossOrg` | grant role ∩ **the user's own role in the subject org** (the receiving org decides who among its people uses it) |
| Staff "enter" | the principal is a signed-in user, `principal.support.mode == 'enter'`, `support.orgId == snap.org.id`, the session has not expired, the staff record **and** its built-in role hold `platform.orgs.enter`, and the org scope covers `snap.org` (directly, or through `include_children` on its parent) | the platform role's "rights when entering" (§7.3) on the org node, until the session ends; the staff member's own membership and grants there count too |
| Impersonation | `mode == 'impersonate'`, the same session checks, and the staff record **and** its role hold `platform.impersonate` | **the target user's** rights only, computed by this same function with `userId = targetUserId`, then the support masks in step 4 |
| API key | `principal.apiKey.orgId == snap.org.id`, and `site_ids` is empty (the whole org) or contains the path's site (a key limited to sites holds nothing on the org node) | `scopes` ∩ what a key may hold (`apiKeyMayHold`: org permissions that are neither sensitive nor management: never `members.manage`, `groups.manage`, `roles.manage`, `grants.manage`, `grants.crossOrg`, `shareLinks.manage`, `apiKeys.manage`, `org.settings`, `org.owner`, `billing.manage`, `customers.manage`, `support.approve`), on the org node; the key's `expires_at` acts as a `valid_until` |
| Share link | the link's ref (or one of `resources`: a view link's cameras, a clip's or evidence pack's camera, resolved at load; a view link gives only the cameras the view had when the link was made, saved on the link as `view_cameras`, that are still in it, so a camera added to the view later never reaches the link) resolves to a **camera** on `path`; an org, site or recorder ref gives nothing | `perms` ∩ its kind's: camera and view links `live.view`, `playback.view`; clip links `exports.download`; evidence links `evidence.download`; an unknown kind gives nothing. The link's validity and `ip_allow` act like a grant's |

Each grant is active now when all of these hold:
1. `valid_from <= now < valid_until` (nulls are open ends);
2. `schedule` matches `now`, in the schedule's time zone (a window like 22:00–06:00 crosses midnight; the day is
   the start day);
3. `ctx.ip` is in `ip_allow`, when set;
4. it is not revoked.

An org whose `security.ipAllowlist` is set applies the same IP check to every source except platform staff, who
are audited instead. For everyone but staff entering the org it is checked first, before the resource is looked
up: outside the list every request gets the one answer `IP_NOT_ALLOWED`, so an off-network caller learns nothing
about which cameras exist (decision 2026-12-22).

Rules settled while building `src/policy` (2026-12-22):
- **Unreadable input fails closed.** A date that can't be read makes the grant invalid; a schedule that can't be
  read (an unknown time zone, a bad time, a day outside 1–7, a window whose start equals its end) never matches;
  an empty IP list allows nowhere, for grants and for the org setting. The settings and grants APIs (T6.3) must
  refuse empty lists so nobody locks themselves out.
- **Schedules:** days are ISO weekdays (1 Monday … 7 Sunday); `to` may be `24:00`. In zones that change their
  clocks, the `until` of a window can be off by the size of the change on that day; long-lived connections
  re-check every 30 s anyway.
- **Restrictions survive losing their feature.** Schedules and IP lists still apply if the org loses
  `sharing.schedules` or `sharing.ipAllowlist`: they only ever narrow access.
- **"View as" checks IPs too.** The target's grant IP lists and the org IP list are checked against the staff
  member's own address; only "enter" (the staff source) is exempt.
- **Sleeping grants tell their holder why** (decisions 2026-12-22). When every right someone holds at a resource
  is asleep, they get the reason (`OUTSIDE_VALIDITY`, `OUTSIDE_SCHEDULE`, `IP_NOT_ALLOWED`) of a sleeping grant
  that holds the asked permission, **before the feature layer**, so the plan is not revealed either. If none of
  the sleeping grants holds that permission, it is `NOT_FOUND`. When some other right there is active, a sleeping
  grant that holds the permission still gives its reason, else `PERMISSION_DENIED`. With several sleeping
  grants, the reason closest to working now wins: a grant refused only for the network would work at once from
  an allowed one; a schedule comes back by itself; a validity window may never come back.
- **Long-expired is gone.** A grant, API key or link whose validity ended more than 30 days ago counts as never
  held (`NOT_FOUND`), not `OUTSIDE_VALIDITY`.
- **Only active orgs.** An org's own people (members, grantees, API keys, guest links) act only while
  `orgs.status = 'active'`; any other status (`suspended`, `pending_deletion`, or an unknown value) gives
  `ORG_SUSPENDED`, checked after "holds anything here" so outsiders still get `NOT_FOUND`. Staff with a live
  support session in scope still act, so they can restore the org or finish its deletion.
- **Grants follow their sharing feature.** User and group grants stop working when the org loses
  `sharing.grants`; org grants, and user grants to non-members, stop when it loses `sharing.crossOrg`. Membership
  roles are not grants and keep working. (Schedules and IP lists on a grant still only narrow, above.)
- **What you give is within your rights.** Roles, grants, share links and API key scopes are checked with one
  helper, `canDelegate(principalRights, wanted)` in `src/policy/delegate.js` (§12.3); platform permissions are
  never givable.
- **Cameras need a row.** A camera is found by uuid or by recorder + `camera_no`; one without a `cameras` row is
  `NOT_FOUND`, so the camera upsert (T1.7) and the snapshot loader (T3.1) must make sure the rows exist.

Inheritance is just "the grant's node is an ancestor-or-self of the resource". There are no deny rules, so order
doesn't matter, and the union is the answer.

### 8.3 Platform permissions

```
platformCan(principal, perm, ctx):                       # as built in src/policy/platform.js
  if principal.kind != 'user' or not principal.staff or principal.support?.mode == 'impersonate':
     DENY PERMISSION_DENIED
  if perm not in principal.staff.platformPerms or perm not in PLATFORM_ROLES[staff.roleKey].platformPerms:
     DENY PERMISSION_DENIED                  # the staff record and its built-in role must both hold it
  if PERMISSIONS[perm].is_sensitive and ctx.now - principal.authAt > 10 min: DENY STEP_UP_REQUIRED
  if perm in {platform.breakGlass, platform.killSwitch, platform.staff.manage} and 'webauthn' not in principal.amr:
     DENY STEP_UP_REQUIRED (with {method: 'passkey'})
        # until passkeys are live (no domain yet): with ctx.totpForPasskey (a config flag) a TOTP step-up
        # ('otp' in amr) is accepted instead; without either, {method: 'totp'}
  ALLOW
```

Org-targeted platform actions (enter, impersonate, break-glass) use `platformCanForOrg`, which also checks the
staff member's org scope against the target org: an org outside the scope is `NOT_FOUND`. `can()` does the same
for a platform permission whenever it is given a snapshot: the snapshot's org is the target, and a resource must
be in it. Platform-wide actions (kill switches, staff, plans) call `can()` with no snapshot and no resource; a
resource without a snapshot is refused. Read-only collections in `src/policy` are facades (`has`, `get`, `size`,
iteration), so not even `Set.prototype.add.call(...)` can change a role or an entitlement.

### 8.4 Snapshots, caching and invalidation

A **policy snapshot** holds everything `can()` needs for one principal in one org:
- the org row;
- its entitlements (§6.1, including the parent's);
- the resource tree (sites → recorders → cameras, by uuid and by `public_id`/`cameraNo`);
- the principal's membership role, groups and grants, with roles expanded to permission sets;
- for org grants, the user's role in each subject org;
- for staff, their scope.

It is loaded by `policy/snapshot.js` through `db.system('policy-load')`: a handful of indexed queries, about 2 ms
on PGlite for an org with 50 recorders.

**Cache:** an LRU of 5,000 entries keyed `(principalKey, orgId)`. `principalKey` is `user:<id>`,
`support:<id>`, `key:<id>` or `link:<id>`. Each snapshot records the **versions it was built from**:
- `orgs.policy_version` of the org and of every org it depended on (subject orgs of org grants; the parent, for
  the ceiling);
- `platform_state.version` (kill switches, plans);
- `users.security_version` (for user principals).

**Validation on every request** costs one query, which the request context already makes:

```sql
select o.id, o.policy_version, o.status, (select version from app.platform_state) pv, u.security_version
  from unnest($1::uuid[]) as want(id) join app.orgs o on o.id = want.id
  left join app.users u on u.id = $2
```

If any version differs, the snapshot is rebuilt. So a revoked grant, a removed member, a flipped kill switch or a
changed plan takes effect **on the next request**, on every process, with no pub/sub. A snapshot is also rebuilt
after 60 s regardless. That bounds anything a trigger missed, plus time-based effects such as overrides that expire.

Long-lived connections (media and talk WebSockets, the alerts SSE stream) re-validate every 30 s, and close when a
decision turns to deny or its `until` passes (§9.4).

What bumps `policy_version` (all by trigger, §3.2): memberships, group_members, grants, role_permissions (for every
org that uses the role; built-in role changes bump `platform_state`), `org_feature_overrides`, recorders (a site
change), the org's `plan_key` and `status`, support session start and end, and staff scope changes (these bump
every org in the scope, or `platform_state` when the scope is "all").

### 8.5 The capability document ("what can I use here")

`GET /api/me/capabilities?org=<id>` (default: the session's active org). The UI loads it once at start and again
when the org changes or the server's `X-Nvr-Policy` response header (a hash of the snapshot's versions) changes.

```json
{
  "version": "b3f1…",
  "mode": "member",                     // legacy | member | enter | impersonate | guest | apiKey
  "user": { "id": "…", "name": "Asha", "email": "asha@…", "mfa": true },
  "org": { "id": "…", "name": "Acme", "kind": "business", "plan": "business", "status": "active" },
  "support": null,                      // or { "id": "…", "mode": "enter", "via": "platform", "staffName": "…", "expiresAt": "…", "writeAllowed": false }
                                        // via: "platform" (staff) or "integrator" (the parent integrator's own people, T7.1)
                                        // id: the support session, for "Request write access" (POST
                                        // /api/platform/support-sessions/:id/elevate) and "Leave" (…/:id/end)
  "features": { "live.view": true, "live.tours": false, "…": true },
  "featureWhyOff": { "live.tours": "NOT_IN_PLAN" },
  "limits": { "limit.recorders": { "max": 25, "used": 3 }, "limit.playbackDays": { "max": 90 } },
  "orgPerms": ["recorders.read", "live.view", "views.read", "…"],   // held on the org node
  "recorderPerms": { "a1b2c3d4": ["settings.read"] },              // extra rights on single recorders
  "cameraPerms": { "a1b2c3d4:3": ["ptz.control"] },                // extra rights on single cameras
  "visible": { "recorders": ["a1b2c3d4", "…"] },                   // set only when not everything is visible
  "constraints": { "playbackMaxDays": 30, "until": null }
}
```

As built (`src/policy/capabilities.js`, T3.14, 2026-12-22): `buildCapabilities({principal, snap, ctx, versions, user,
orgName, staffName, usage})` builds it from `can()` itself, node by node, so the two never disagree. A permission
counts as held when `can()` allows it or only asks for step-up; writes masked by a read-only support session and
permissions behind an off feature are not held. Details: `version` and the `X-Nvr-Policy` header are
`policyVersion(versions)` (16 hex characters; `legacyPolicyVersion(snap)` with auth off); `visible` is `null` when
everything is visible; `constraints.until` is in ms since the epoch (the next lapse, or a grant of theirs
starting); `support.writeAllowed` is the effective value; platform-only features are left out for customer orgs;
one addition: `platformPerms`, the platform permissions usable here (`[]` for everyone but staff). With auth off
the document allows everything the server allows today.

The client helper (`public/js/caps.js`) is `caps.can(perm, { nvrId, cameraNo })`. It does the same union over
org → recorder → camera, but **only to hide controls**. The server always decides. Schedules are evaluated on the
server; the document reflects "now", and `until` tells the UI when to reload it.

---

## 9. Enforcement points

### 9.1 The request pipeline

```
http request
 └ guard.checkRequest (today: Host, Origin, Sec-Fetch-Site, JSON content type)      unchanged
 └ web/context.js      → reads the cookie / API key / share-link session; loads the principal; picks the org
                          (session.active_org_id, or header X-Nvr-Org if the principal can access that org);
                          validates snapshot versions; attaches { principal, org, snap, db, audit, ip, requestId }
 └ router              → finds the route
 └ web/access.js       → enforces the route's `access` declaration (below); 401/403/404 with the codes of §8.1
 └ handler             → uses ctx.db (tenant scope already set from the decision), ctx.audit(…)
```

Every route gains an `access` field. The router refuses to start if a route has none.

```js
{ method: 'PUT', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/settings$/,
  access: { perm: 'settings.write', resource: recorderParam('id') }, handler }
{ method: 'GET', pattern: /^\/api\/nvrs$/,
  access: { perm: 'recorders.read', resource: ORG, filter: true }, handler }   // handler filters with ctx.can
{ method: 'POST', pattern: /^\/api\/auth\/sign-in$/, access: PUBLIC, handler }   // a short, reviewed list
```

Resource resolvers:
- `recorderParam(name)`: the URL `public_id` → snapshot node. If the recorder isn't in the active org's tree, the
  principal's cross-org grants are tried; failing those, 404.
- `cameraParam(rec, no)`, `cameraFromStream(rec, streamId)` (camera = `floor(streamId / 100)`), `cameraFromBody(…)`.
- `clipParam(id)`, `evidenceParam(id)`, `bookmarkParam(id)`: the row is read with RLS, then its camera is checked.

**List endpoints** declare `filter: true`. The handler must pass each item through `ctx.can(perm, ref)`; a test
asserts that every `filter: true` route does so for a fixture with partial rights.

`access.js` also sets the DB scope for the handler (§4.2): `orgIds` = active org + resource org; `writeOrgId` =
resource org if the permission is a write. It also writes the **audit record** for every write permission
(`outcome` success or failure, after the handler) and for every denial of a write. Reads are not audited, except
exports, downloads, evidence, impersonated sessions (everything is audited) and share-link opens.

### 9.2 The legacy principal

In JSON mode, or Postgres mode with `NVR_APP_AUTH=off`, `context.js` returns the legacy principal and a synthetic
snapshot: one org, every org permission, and features computed from today's env flags:
- `settings.writeCpplus` from `NVR_APP_CPPLUS_WRITES`;
- `tools.rpcConsole` and `tools.diagnostics` on (as today; the RPC route also checks `NVR_APP_RPC_CONSOLE`);
- `ai.lab` from `NVR_APP_LAB` (the lab stays server-controlled, as today).

So all routes go through `access.js` from milestone M0, and behaviour is unchanged.

### 9.3 Route table (every existing route)

Resource notation: **O** org, **R** recorder from `:id`, **C** camera (from the path, body or stream id), **F**
filtered list.

| Route | Permission | Resource | Notes |
|---|---|---|---|
| `GET /api/status` | any signed-in principal | – | Fields trimmed: `rpcConsole` only with `platform.diagnostics`; `phoneLinks` as today (local only) |
| `GET /api/views` | `views.read` | O, F | Tiles of cameras without `live.view` come back as `null` (the layout is kept) |
| `PUT /api/views` | `views.manage` (shared) or own personal | O | Needs `If-Match: <list version>`, else `428`; `409 STALE` when another user changed it; `live.customLayouts` for drawn shapes; `limit.views`. **As built:** a tile the saver can't see is put back where it was (the page sent `null` there); a save that puts something else in that place, deletes a view holding such a tile, or adds a camera the saver can't watch is refused `403 PERMISSION_DENIED` (`src/web/layout-visibility.js`) |
| `GET /api/logs`, `GET /api/diagnostics`, `GET /api/live-stats` | `platform.diagnostics` | platform | They hold every org's data. A per-org diagnostics view comes later |
| `GET /api/nvrs` | `recorders.read` | O, F | Plus "shared with me" recorders from other orgs, each with `org` |
| `POST /api/nvrs/test` | `recorders.manage` | site (body `siteId`, default the first site) | + the connection feature |
| `POST /api/nvrs` | `recorders.manage` | site | + connection feature, `limit.recorders`; the device ID must be free platform-wide (§9.7) |
| `PUT /api/nvrs/:id` | `recorders.manage` | R | Moving to another site needs `recorders.manage` on both |
| `DELETE /api/nvrs/:id` | `recorders.manage` | R | Audited, with a name snapshot |
| `GET /api/nvrs/:id/cameras` | `recorders.read`, `live.view` or `playback.view` | R, F | Cameras without any camera right are left out, the rest say `mayWatch` and `mayPlay`; upserts `cameras` |
| `GET /api/nvrs/:id/overview` | `health.view` | R | |
| `GET /api/nvrs/:id/settings` | `settings.read` | R | |
| `PUT /api/nvrs/:id/settings` | `settings.write` | R | + `settings.writeCpplus` for CP Plus |
| `GET /api/nvrs/:id/camera-config` | `settings.read` | R | |
| `POST /api/nvrs/:id/camera-search` | `settings.write` | R | |
| `PUT /api/nvrs/:id/camera-config/:channel` | `settings.write` | C | |
| `POST /api/nvrs/:id/reconnect` | `recorders.reconnect` | R | |
| `PUT /api/nvrs/:id/cameras/:no/name` | `settings.write` | C | |
| `GET /api/nvrs/:id/health` | `recorders.read`, or `health.view`, `live.view` or `playback.view` on it or a camera of it | R | The error's text only with `health.view`; never a guest link |
| `GET /api/nvrs/:id/recorder-health` | `health.view` | R | |
| `GET /api/nvrs/:id/camera-settings/:camera` | `settings.read` | C | |
| `GET /api/nvrs/:id/live-problem/:streamId` | `live.view` | C | |
| `GET /api/nvrs/:id/snapshot/:streamId` | `live.view` (+ `live.hd` for a main stream) | C | |
| `GET /api/nvrs/:id/ptz` | `ptz.control` | R, F | `cameras=` is filtered to permitted cameras |
| `POST /api/nvrs/:id/cameras/:no/ptz` | `ptz.control` | C | Rate limit: 20 per second per user |
| `POST /api/nvrs/:id/rpc` | `platform.diagnostics` + feature `tools.rpcConsole` + env flag | R | Audited with the command name, not its arguments |
| `GET /api/nvrs/:id/recordings/support` | `playback.view` | R, or any camera of it | |
| `GET /api/nvrs/:id/recordings` | `playback.view` | R, F | `cameras` filtered; `from` clamped to `playbackFrom` |
| `GET /api/nvrs/:id/recordings/calendar` | `playback.view` | C | Days before `playbackFrom` are dropped |
| `POST /api/nvrs/:id/playback` | `playback.view` | C (body) | `start >= playbackFrom`, else `403 PLAYBACK_TOO_OLD`; the session is bound to the auth session |
| `DELETE /api/nvrs/:id/playback/:stream`, `POST …/control` | the session that opened it, or `exports.manage` | – | 404 for anyone else |
| `GET /api/nvrs/:id/events` | `events.view` | R, F | Entries with a camera are filtered by `playback.view` on that camera; time is clamped |
| `GET /api/clips` | `exports.read` | O, F | By camera; one's own clips are always listed |
| `POST /api/nvrs/:id/clips` | `clips.record` | C | `limit.storageGb`; `created_by` set |
| `POST /api/nvrs/:id/exports` | `exports.create` + `playback.view` | C | Time ≥ `playbackFrom`; `limit.exportMinutesMonth` |
| `GET /api/clips/:clip` | `exports.read` | clip's C | |
| `POST /api/clips/:clip/stop` | creator, or `exports.manage` | clip | |
| `GET /api/clips/:clip/file` | `exports.download` (`?download=1`) or `exports.read` (inline play) | clip's C | Audited |
| `DELETE /api/clips/:clip` | creator, or `exports.manage` | clip | |
| `GET /api/evidence` | `evidence.read` | O, F | |
| `POST /api/clips/:clip/evidence` | `evidence.create` | clip's C | `exportedBy` comes from the user (the body field is ignored once auth is on) |
| `GET /api/evidence/:pack` | `evidence.read` | pack's C | |
| `GET /api/evidence/:pack/file` | `evidence.download` | pack's C | Audited |
| `DELETE /api/evidence/:pack` | `evidence.manage` | pack | Audited |
| `GET /api/bookmarks` | `bookmarks.read` | O, F | |
| `POST /api/bookmarks` | `bookmarks.write` | C (body) | |
| `PUT/DELETE /api/bookmarks/:id` | `bookmarks.write` (own) or `bookmarks.manage` | bookmark's C | |
| `GET /api/nvrs/:id/certificate` | `recorders.manage` | R | |
| `POST/DELETE /api/nvrs/:id/certificate` | `recorders.approveCertificate` | R | Sensitive: step-up |
| `GET /api/tours` | `views.read` | O, F | Steps pointing at invisible recorders or views are dropped from the answer (every view is visible to `views.read`; its hidden tiles are `null`) |
| `PUT /api/tours` | `tours.manage` | O | `If-Match`, as for views. **As built:** a tour with steps the saver can't see is kept as stored when it comes back as the page saw it; changing or deleting it, or a new step at a recorder the saver can't read, is refused `403 PERMISSION_DENIED` (steps have no fixed place to merge into, so refusing is the safe choice) |
| `POST /api/live-stats` | `live.view` | C (stream) | |
| `POST /api/live-presence` | `live.lowLatency` | C (stream) | |
| `GET /api/previews` | `previews.view` (any camera) | O | |
| `GET /api/nvrs/:id/previews/:no`, `…/times` | `previews.view` | C | `at`/`from` ≥ `playbackFrom` |
| `GET /api/alerts` | `alerts.view` | O, F | |
| `GET /api/alerts/stream` (SSE) | `alerts.view` | O, F | Each event is filtered per subscriber; re-checked every 30 s |
| `GET /api/nvrs/:id/live-alerts`, `…/triggers` | `alerts.view` | R | |
| `PUT /api/nvrs/:id/live-alerts` | `alerts.manage` | R | |
| `GET /api/nvrs/:id/talk` | `talk.use` (any camera of R) | R | |
| `GET /api/nvrs/:id/editable`, `GET …/changes`, `GET …/changes/:change`, `GET …/settings-backups` | `settings.read` | R | |
| `POST /api/nvrs/:id/changes`, `POST …/changes/:change/undo` | `settings.write` | R | + `settings.writeCpplus` for CP Plus |
| `POST /api/nvrs/:id/settings-backups` | `settings.backup` | R | |
| `POST /api/nvrs/:id/settings-backups/:id/restore` | `settings.restore` | R | Step-up |
| `GET /` and static files | public | – | The shell loads, then shows sign-in (§13) |

### 9.4 Media, talk and other WebSockets

**`/media/api/ws?src=<name>`** (`web/media-proxy.js#handleUpgrade`). The upgrade request carries the session
cookie (same origin); API keys and share-link sessions work the same way.
1. `guard.isUpgradeAllowed` (unchanged), then `context.forUpgrade(req)` → the principal and snapshot, or
   `401` / `403` written on the raw socket.
2. Parse `src`:
   - live `nvr_<pid>_<streamId>` → recorder `pid`, camera `floor(streamId / 100)`, main stream when
     `streamId % 100 == 1`;
   - playback `nvr_<pid>_pb_<ch>_<start>_<tag>` → recorder `pid`, camera `ch`.
3. Live: `can('live.view')`, plus `can('live.hd')` for a main stream. Playback: the play session must belong to
   **this auth session** (`playback-streams.js` records `ownerSessionId` when `POST …/playback` opens it), and
   `can('playback.view')` must still hold.
4. `limit.concurrentStreams`: the per-org counter goes up on open and down on close; over the limit →
   `429 LIMIT_REACHED`.
5. **Lease:** the decision's `until` (and the session's idle and absolute expiry) sets a timer that closes the
   socket. A 30 s tick re-validates the snapshot version and re-runs `can()`, closing the socket on deny. The close
   uses WebSocket close code 4401 or 4403 so the player shows "access ended".
6. `live.lowLatency` off: the proxy inspects client→server text frames (masked; `ws-frames.js` gains a client-side
   parser) and closes with 4403 on a `{"type":"webrtc/offer"…}` frame. MSE stays allowed.
7. The `/media/{stream.html, video-stream.js, video-rtc.js}` player files need a signed-in principal (any).

**Talk** (`/api/nvrs/:id/talk/:ch`, `alerts/talk-proxy.js`): the same steps, with `can('talk.use', camera)` and
the lease. Audited at start and end (duration).

**Alerts SSE** (`/api/alerts/stream`): a subscriber registry holds `{principal, snapshot}`. Each event from
`alert-hub` is mapped device → recorder (a system lookup), then delivered only to subscribers where
`can('alerts.view', recorder)` holds.

### 9.5 Files: clips, evidence, previews, snapshots

- Every file route reads the DB row first (RLS-scoped), then checks `can()` on its camera, then streams the file
  by a path derived **only from the row's id** (never from the request), exactly as `send-file.js` does today.
- Previews are keyed by `public_id` and camera on disk. The route resolves the recorder through the snapshot, so a
  `public_id` from another org is 404.
- Evidence packs keep their SHA-256 certificate. The certificate now carries the exporting user's name and the
  org name, taken from the database rather than the browser.

### 9.6 Settings writes

The `settings-change` engine is unchanged. The route layer adds:
- the permission check (§9.3);
- `created_by` on change records and backups;
- an audit event per change, undo and restore, recording the field key, the recorder, and the outcome (no values
  of password-like fields);
- for CP Plus, `settings.writeCpplus`.

### 9.7 Devices dialling in: Auto Connect and ISUP

Connectors are not requests, so they use `db.system('device-lookup')`:
- **CP Plus Auto Connect** (`cpplus/autoconnect.js#findNvr`): `recorders.byDevice('autoconnect', registrationId)`
  → the recorder with its `org_id`. Certificate approval stays per recorder (HIGH-1 fix), now permission-checked
  and audited in the owning org.
- **ISUP** (`isup/key-sync.js`): `recorders.allForKeySync()` decrypts each ISUP key with its org's data key and
  pushes `{deviceId, key}` to the gateway, as today. **`alerts/alert-hub.js#recorderOf`**: `byDevice('isup', id)`.
- **Uniqueness:** the `recorders_device` unique index makes a device ID claimable once on the whole platform. A
  second org trying the same ID gets `409 DEVICE_ID_TAKEN` ("This ID is already registered. Contact support.").
  This reveals that the ID exists, which is acceptable here and closes the hijack. Phase 3 replaces typed IDs with
  **issued** random IDs and per-recorder ISUP keys, which removes the question.
- **Unknown devices** are logged (rate-limited, as today) without any org data.

### 9.8 Share links

- `POST /api/orgs/:org/share-links` → `{ url: "<PUBLIC_URL>/s/<token>", id }`. The token (32 random bytes,
  base64url) is shown once.
- `GET /s/:token`: rate-limited per IP (30 per minute). It looks up `sha256(token)` through
  `db.system('share-link')`, and checks the validity window, uses, IP list and revocation. If the link has a
  password, it shows the password page (argon2id verify, throttled like sign-in). Then it creates a **guest
  session** (`kind = 'guest'`, idle 1 h, absolute `min(valid_until, 12 h)`), increments `use_count`, writes an
  audit event, and redirects to the guest view (`#/guest`).
- The guest principal sees only the link's resource. Every route resolves through the same `can()`, with
  `rightsAt` giving the link's permissions on the link's node, and the org's `sharing.guestLinks` feature must
  still be on. Revoking a link bumps the org's `policy_version`; guest sessions die within 30 s even on an open
  video.

### 9.9 How the UI consumes capabilities

- `public/js/caps.js` loads `/api/me/capabilities`, exposes `caps.can()` and `caps.feature()`, and fires `change`.
- Markup: `data-cap="recordings.export"` (a feature) or `data-perm="settings.write"` (a permission, with
  `data-nvr`/`data-camera` where relevant); `caps.apply(root)` sets `hidden` on what is not allowed. Navigation
  entries (`#nav-lab` → `ai.lab`; Settings parts) use the same mechanism.
- The existing **"technical tools" switch** (`admin.js`) stays as a personal preference. It is shown only when the
  user holds one of `recorders.manage`, `settings.write` or `platform.diagnostics`, and it only reveals tools the
  user may use anyway.
- `write-gate.js` keeps its per-recorder reasons. A new reason "Your role can't change settings here" comes from
  `caps`.
- `api.js` handles the new error codes globally: `401 UNAUTHENTICATED` → the sign-in page with a return hash;
  `401 STEP_UP_REQUIRED` → the re-authentication dialog, then the request is retried once; `403 NOT_IN_PLAN` → an
  "upgrade" hint; `403 SUPPORT_READ_ONLY` → the banner's "request write access".

---

## 10. Identity

ASVS 4.0.3 level 2, chapters V2 (authentication), V3 (sessions) and V4 (access control) are the yardstick. Each
subsection names the requirements it meets.

### 10.1 Sign-up and email verification (V2.1, V2.5)

- `POST /api/auth/sign-up {email, password, displayName, orgName?}` is open only if the platform setting
  `signUp.open` is on (off at first; invitations only). It creates:
  - the user (`status = 'pending'`);
  - a **personal org** (kind `personal`, plan `free`) with them as Owner;
  - an `email_tokens` row for `verify_email` (24 h);
  - the email in the outbox.
- The answer is the same whether or not the email already exists: `202 {"sent": true}`. If the email exists, that
  address gets a "someone tried to sign up with your address" email instead (no account enumeration, V2.5.x).
- `POST /api/auth/verify-email {token}` sets `email_verified_at` and `status = 'active'`. An unverified user may
  sign in but sees only "verify your email"; every other route gives `403 EMAIL_NOT_VERIFIED`.

### 10.2 Passwords (V2.1, V2.4)

- **Policy:** at least 12 characters, at most 128 (more is refused, to bound the hashing cost), any Unicode, NFKC
  normalised before hashing, no composition rules. It is refused when it appears in the bundled list of the
  100,000 most common breached passwords (`src/identity/common-passwords.txt.gz`, about 300 KB, loaded into a
  `Set` at start), or when it contains the email's local part. A strength meter is shown in the UI.
- **Hashing:** `crypto.argon2('argon2id', {message, nonce: 16 random bytes, parallelism: 1, tagLength: 32,
  memory: 19456, passes: 2})`, the OWASP 2024 baseline. The result is stored as a PHC string. A known-answer test
  pins the output against the **RFC 9106 test vector** (computed with `secret` and `associatedData`), so a Node
  upgrade that changes behaviour fails CI.
  - The parameters are encoded in the PHC string. When the configured parameters later get stronger, a successful
    sign-in re-hashes the password (V2.4.x).
  - Hashing runs in libuv's thread pool (async API). A semaphore allows at most 4 hashes at a time (about 80 MB
    peak), and requests beyond that wait in line, so a sign-in flood can't exhaust memory.
- **Why not a library:** verified in the spike on Node 24.15.0 (OpenSSL 3.5.5). Node added `crypto.argon2` and
  `argon2Sync` in v24.7.0. Their doc section has no stability marker of its own, so they are "Stable" like the
  module; no warning is emitted; a hash takes 51 ms here. `@node-rs/argon2` (2.2.2) is the fallback if a platform
  ever lacks it. The `passwords.js` interface hides which one is used.
- **Change password** needs the current password (or a fresh step-up), bumps `security_version` (other sessions
  end), and emails a notification.
- **Reset:** `POST /api/auth/forgot {email}` always answers `202`. If the account exists, it sends a reset token
  (30 min, single use). `POST /api/auth/reset {token, newPassword}` sets the password, bumps
  `security_version`, ends all sessions, and does **not** sign the user in when 2FA is on (they sign in with the
  second factor).

### 10.3 Sign-in (V2.2)

```
POST /api/auth/sign-in {email, password}
  throttle check (§10.7) -> 429 with Retry-After
  user = lookup by email (db.system('auth')); if missing: verify against a dummy hash (equal timing) -> 401
  verify argon2; on failure: record failure, audit 'auth.sign_in' denied -> 401 INVALID_CREDENTIALS
  if user has TOTP or passkeys, or an org they belong to requires 2FA and they have none set up yet:
     create auth_challenges(kind 'mfa_pending', 5 min, max 5 attempts) -> 200 {"next": "mfa", "methods": [...]}
     and set the cookie __Host-nvr_mfa (HttpOnly, Secure, SameSite=Strict, Max-Age 300)
     (an org requiring 2FA from a user without it -> {"next": "mfa_setup"}: they may only set up 2FA)
  every request checks it too (src/web/two-factor-gate.js), since an org can turn it on after a session began
     and someone can join one while signed in: in an org that requires 2FA, a session whose amr has no second
     factor (otp, webauthn, recovery) is, for a member, the setup session there (only TOTP setup; confirming it
     makes the session a full one); for anyone else acting there (Shared with me, X-Nvr-Org) the org's
     permissions answer 403 MFA_SETUP_REQUIRED, and PUT /api/me/active-org into it is refused the same way
  else: create the session -> 200 {"next": "done"} and Set-Cookie __Host-nvr_sid
POST /api/auth/mfa {code} | {webauthnResponse}   with the __Host-nvr_mfa cookie -> the session
POST /api/auth/passkey/options -> WebAuthn authentication options (usernameless, discoverable credentials)
POST /api/auth/passkey/verify  -> the session directly: a passkey counts as two factors (possession + UV)
POST /api/auth/sign-out        -> revokes this session
POST /api/me/sessions/revoke-all -> bumps security_version; every other session ends
```

Error answers never say which part was wrong. Messages are generic and the timing is equal (V2.2.x). A sign-in
from a new device or country sends an email "new sign-in to your account", with a link to the device list (V2.2.3).

### 10.4 TOTP (V2.8)

- `otpauth` 9.6.0: zero dependencies; checked in the spike (`TOTP.generate`, `validate({token, window: 1})`
  returns the step delta; `toString()` gives the `otpauth://` URI for the QR code).
- Setup: `POST /api/me/mfa/totp` generates a 20-byte secret, stored encrypted and unconfirmed, and returns the URI
  and secret. The UI draws the QR code with the app's existing `qr-draw.js`. `POST /api/me/mfa/totp/confirm {code}`
  marks it confirmed and creates **10 recovery codes**, shown once.
- Verify: `window: 1` (±30 s). The matched time step must be greater than `last_step` (replay protection, V2.8.4).
  Attempts are throttled with the sign-in counters.
- Removing TOTP needs step-up and bumps `security_version`.

### 10.5 Passkeys (V2.8, WebAuthn)

`@simplewebauthn/server` 14.2.1. The API was checked in the spike (exports: `generateRegistrationOptions`,
`verifyRegistrationResponse`, `generateAuthenticationOptions`, `verifyAuthenticationResponse`; engines Node ≥ 22).

```js
generateRegistrationOptions({ rpName: 'NVR Viewer', rpID, userName: email, userID: <16 random bytes kept per user>,
  userDisplayName, attestationType: 'none',
  excludeCredentials: creds.map((c) => ({ id: c.credential_id, transports: c.transports })),
  authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  supportedAlgorithmIDs: [-8, -7, -257] })
verifyRegistrationResponse({ response, expectedChallenge, expectedOrigin, expectedRPID, requireUserVerification: true })
  // -> { verified, registrationInfo: { credential: { id, publicKey, counter, transports },
  //      credentialDeviceType, credentialBackedUp } }
generateAuthenticationOptions({ rpID, allowCredentials: [], userVerification: 'required' })
verifyAuthenticationResponse({ response, expectedChallenge, expectedOrigin, expectedRPID,
  credential: { id, publicKey, counter, transports }, requireUserVerification: true })
  // -> { verified, authenticationInfo: { newCounter, … } }
```

- **Pass `supportedAlgorithmIDs` explicitly.** v14's default list includes ML-DSA-44 (-48), and on Node 24 that
  probe prints two `ExperimentalWarning`s. With the explicit list there are none (checked).
- `rpID` and the origin come from `NVR_APP_PUBLIC_URL`. **WebAuthn needs a real domain**: a bare IP such as
  `https://3.110.37.141` is not a valid RP ID. So passkeys, and therefore break-glass (§11.6), wait for the domain
  (open question Q1). TOTP works without one.
- Challenges are kept in `auth_challenges` (5 min, single use). Counter regression is logged and audited but not
  refused, because synced passkeys report 0.

### 10.6 Sessions, cookies, CSRF (V3, V4.2.2, V13)

- **Token:** 32 random bytes, base64url, in cookie `__Host-nvr_sid`:
  `HttpOnly; Secure; SameSite=Lax; Path=/`, no `Domain`. The `__Host-` prefix forces `Path=/`; the app under
  `/nvr` still receives it. The database stores `sha256(token)`. Lookups are by hash; a constant-time compare is
  not needed because the hash is the key.
- **Lifetimes:**
  - idle 30 days, 7 for staff (`last_seen_at` is written at most once a minute);
  - absolute 90 days (changed from 7/30 on 2026-12-24);
  - a 30-day absolute for staff sessions (was 12 hours until 2026-12-24);
  - guests as in §9.8;
  - an org may shorten its idle time (`security.sessionIdleHours`);
  - the session id rotates at sign-in and at privilege changes: 2FA completion, entering or leaving support mode
    (V3.2.1).
- **Device list:** `GET /api/me/sessions` (browser, IP, last seen) and `DELETE /api/me/sessions/:id`.
- **Step-up:** `POST /api/auth/step-up` with a password plus second factor, or a passkey, sets `auth_at = now()`.
  Sensitive permissions need `auth_at` within 10 minutes.
  As built (T2.7, `src/identity/step-up.js`): with TOTP on, the password and a code (`amr` pwd + otp; the code's
  time step is spent); without a second factor, the password alone (`amr` pwd). Every refusal is
  `401 INVALID_CREDENTIALS` (never which part was wrong); attempts count against the sign-in throttle (`429`).
- **CSRF:** the existing guard already refuses cross-origin unsafe methods (`Origin` must match `Host`;
  `Sec-Fetch-Site: cross-site` refused) and requires `application/json` bodies, which a plain HTML form can't
  send. Together with `SameSite=Lax`, that meets V4.2.2 without tokens. Two additions:
  - `checkRequest` compares `Origin` with `NVR_APP_PUBLIC_URL`'s origin when it is set;
  - the sign-in, sign-up and reset endpoints also require `Origin` to be present (browsers always send it on POST).
- **Proxy:** with `NVR_APP_TRUST_PROXY=1` and a matching `X-Nvr-Proxy-Secret`, the client IP is the last
  `X-Forwarded-For` entry Caddy added. Without the secret, the request is refused with `403`. This closes
  security-review MEDIUM-1: nothing on the Docker network can reach the app without going through Caddy.

### 10.7 Rate limits and lockout (V2.2.1, V11)

| What | Limit | On exceeding |
|---|---|---|
| Sign-in failures per account (a wrong password at step-up or `POST /api/me/password` counts too) | 5 free, then a growing delay: 1, 2, 4 … 15 min (`locked_until`) | `429` + `Retry-After`; the account's owner is emailed at the 10th failure |
| Sign-in failures per IP (IPv6: per /64) | 30 per 15 min | `429` |
| Sign-in attempts per email (whether or not it exists) | 10 per 15 min | `429` (stops enumeration through timing of the lock) |
| 2FA codes per pending challenge | 5 | the challenge is dead; start again |
| Forgot-password, sign-up, verify resend | 3 per hour per email, 20 per hour per IP | `202` anyway (silent) |
| Share-link opens | 30 per minute per IP | `429` |
| Invitations sent | 50 per day per org | `429` |
| API keys | 600 requests per minute per key | `429` |
| PTZ commands (`POST /api/nvrs/:id/cameras/:no/ptz`) | 20 per second per user (API key, guest session) | `429 RATE_LIMITED` + `Retry-After`; the camera is not asked |
| The camera list (`GET /api/nvrs/:id/cameras`: it asks the recorder and registers each stream with the video server) | 10 at once per person and recorder, then one every 3 s | `429 RATE_LIMITED` + `Retry-After`; the recorder is not asked |

These are kept in `login_throttle` and `rate_limits` (an upsert into a fixed window, through
`db.system('throttle')`), except the PTZ and camera-list limits: in-memory token buckets in the app's one
process (`src/web/rate-buckets.js`), cheap at 20 a second; a restart starts them full. A daily job deletes old windows. There is never a permanent lockout, so attackers can't
lock out real users for good; a user can always reset their password by email.

### 10.8 Invitations

- `POST /api/orgs/:org/invitations {email, roleId, groupIds?}` needs `members.manage`, a role ≤ the inviter's
  rights, and `limit.members`. It creates the token (7 days) and the email.
- `GET /api/invitations/:token` shows the org name and inviter (rate-limited).
  `POST /api/invitations/:token/accept` works for a signed-in user whose verified email matches the invitation;
  otherwise it sends them through sign-up or sign-in first. Accepting creates the membership and group memberships
  and writes an audit event.
- Invitations can be revoked and resent (a new token; the old one is dead).

### 10.9 OIDC (later, milestone M7)

Authorization code with PKCE, using `openid-client` (the standard library). Accounts link only to a matching
verified email after a signed-in confirmation. An org may require SSO for its members (`security.sso`). Out of
scope for the first release; the table exists so that nothing has to move later.

### 10.10 Email

- `email/outbox.js#enqueue(q, {to, template, params})` renders the template and writes the encrypted body inside
  **the same transaction** as the action that triggers it. So an invitation is never "sent" for a rolled-back
  change.
- The worker, under an advisory lock, every 5 s: picks `pending` rows due now (`for update skip locked`), marks
  them `sending`, sends, marks them `sent` (or retries with backoff: 1 min, 5 min, 30 min, 2 h, then `failed`).
  Bodies are erased 7 days after sending.
- **Mailers:**
  - `dev` appends each message to `/data/mail-outbox.log` (mode 0600) and logs only "mail to a…@example.com
    (invitation) written to the dev outbox". Links never appear in the app log.
  - `ses` comes later (AWS SDK v3 `SESv2Client.SendEmail`, credentials from the instance role).
- **Templates:** verify email, reset password, invitation, new sign-in, password changed, 2FA changed, support
  access started (to org owners), approval request, break-glass used.

---

## 11. Super admin, platform staff and support access

### 11.1 First run: the platform org and the first super admin

1. `npm run migrate` creates the schema. The catalogue sync seeds features, plans, permissions and built-in roles.
2. `docker compose exec nvr-viewer node scripts/bootstrap.js --email you@company.com --name "…"`:
   - refuses to run if any platform staff exists (the one-time rule, enforced by the database: a check inside the
     same transaction, under the advisory lock);
   - creates the platform org if the JSON migration has not already;
   - creates the user (`pending`) and a `setup` email token valid for **30 minutes**;
   - **prints the setup link to the operator's terminal only.** It is not logged and not emailed, because email
     may not be set up yet.
3. The operator opens the link: sets a password, then **must** enrol TOTP (and a passkey once the domain exists).
   The user becomes active, an Owner of the platform org, and `platform_staff` with role Super Admin, scope `all`.
   Audit: `platform.bootstrap`.
4. The super admin then invites the second super admin (break-glass needs two; the console nags until there are
   two, each with a passkey).

### 11.2 "Enter organisation" (staff acting as themselves)

- From the platform console: pick an org, then "Enter". `POST /api/platform/support-sessions {orgId, mode: 'enter',
  reason, ticketRef?, minutes ≤ 240}` checks:
  - `platform.orgs.enter`;
  - the staff member's org scope;
  - if the org has `supportApprovalRequired` (and the feature is on), an approved, unused `approval_requests` row
    (§11.4), or break-glass (§11.6).
- It creates `support_sessions`, links it to the auth session, rotates the session id, and switches
  `active_org_id`. The rights are those of the platform role "when entering" (§7.3), **read-only** until elevated.
- **Billing and the auditor** may enter too, but only ever read-only: their sessions can't be elevated, and
  `can()` masks every write with `SUPPORT_READ_ONLY` even if a session was opened in write mode (§7.3).
- **Write elevation:** `POST /api/platform/support-sessions/:id/elevate {reason}` needs
  `platform.orgs.enter.write` (enter mode; decision 2026-12-22: writing in an org no longer needs the right to
  manage orgs) or `platform.impersonate.write` (impersonation, Super Admin only), plus step-up. It sets
  `write_allowed`. Where the org requires approval (§11.4), an approval binds its write flag, so a read-only
  session needs a new approval that covers write: the first elevate answers `202 {approvalRequestId, existing,
  expiresAt}` and emails the approvers ("… and make changes"); once approved, elevate with that
  `approvalRequestId` spends it. Break-glass sessions skip this; an integrator's own people in a customer org
  are not platform support and are not asked (review fix 2026-12-22).
- **Banner** (every page, cannot be dismissed): "You are in **Acme Ltd** as platform support (read-only) · 37 min
  left · Request write access · Leave". The header uses a distinct colour.
- **Audit:** every request in the session writes `actor_kind = 'staff'` with `support_session_id`, the org's
  `org_id`, and `platform_visible = true`, so the row appears in **both** logs. Start, elevation and end are their
  own events. Org owners get an email when a session starts, unless the org turned that off.
- The org can see and end support sessions: Settings › Security › Support access. Ending one needs
  `support.approve`, or Owner.

### 11.3 "View as user" (impersonation)

- `POST /api/platform/support-sessions {orgId, mode: 'impersonate', targetUserId, reason, minutes ≤ 30 by
  default, ≤ 120 max}` needs `platform.impersonate` plus step-up. The target must be a member of the org; staff
  can't impersonate other staff or a Super Admin.
- Rights: **the target's** rights (§8.2), then:
  - read-only unless elevated (`platform.impersonate.write`, a separate confirmation and step-up);
  - sensitive permissions are **always refused**;
  - the target's account pages (password, 2FA, sessions, email) are refused;
  - recorder secrets are never returned in any mode (they never are).
- The banner says "Viewing as **Ravi Kumar** (Acme Ltd) · read-only · 18 min left · Stop".
- Audit rows carry `actor_kind = 'impersonation'`, `actor_user_id` = the staff member, and
  `details.targetUserId`. They never look like the target's own actions.

### 11.4 "Support access needs our approval" (customer control)

- The org setting `security.supportApprovalRequired`, available when the feature `support.approvalRequired` is on.
- A staff member's enter or impersonate attempt creates an `approval_requests` row (pending, 24 h) instead. It
  emails the org's Owners and anyone with `support.approve`, and shows a notice in their app.
- `POST /api/orgs/:org/approval-requests/:id/approve {note}` or `/deny`. An approval is valid for 1 hour, for that
  staff member, mode, duration and write flag. It becomes `used` when the session starts.
- Default (the setting off): allowed and visible in the customer's audit log, as decided in §6a.3.

### 11.5 Sensitive staff actions

Deleting an org, changing billing, changing owners, kill switches, plan changes and staff changes always need
step-up. Kill switches, staff changes and break-glass need a **passkey** step-up. Recorder passwords are never
returned by any API, including to staff.
Until a domain exists passkeys cannot run, so these three accept a **TOTP step-up** instead while
`NVR_APP_PASSKEY_REQUIRED_STEPUP` is unset (the default; `ctx.totpForPasskey`, `src/web/auth-mode.js`). Set it to
`1` once passkeys are live: a TOTP step-up then answers `STEP_UP_REQUIRED` with `{method: 'passkey'}`.

### 11.6 Break-glass

- For an org that requires approval, in an emergency: `platform.breakGlass` (Super Admins only), a passkey
  step-up, a reason of at least 30 characters, and at most 60 minutes.
- It creates the support session with `break_glass = true`. It **immediately emails every Owner** of the org and
  every other Super Admin, and shows a red banner to the org on their next visit ("Platform staff used emergency
  access on …").
- There are no shared accounts or passwords. The rule "at least 2 Super Admins, each with a passkey" is checked
  by the console, and demoting the second-to-last Super Admin is refused.

### 11.7 Platform console

A new section `#/platform`, visible only with any `platform.*` permission:
- **Orgs:** search, tree (integrators and their customers), plan, status, usage, health; actions enter, suspend,
  change plan.
- **Features:** the catalogue; per-plan switch matrix; per-org overrides with reason and expiry; kill switches.
- **Staff:** platform roles, org scopes.
- **Support sessions:** live and past, with an "end" action.
- **Platform audit log.**
- **Diagnostics:** today's logs, diagnostics and live-stats, moved here.

---

## 12. Management API

**Conventions:**
- Every response uses today's envelope: `{success, data, error, code?, details?}` (`web/http-utils.js`).
- Bodies are validated with **zod** (already a dependency): `.strict()` objects (unknown keys → `400 VALIDATION`
  with `details`), with the length limits of the DDL.
- Ids are uuids (`z.uuid()`), except recorder `public_id`, clip and evidence ids.
- Lists are paginated with `?limit` (1–200, default 50) and `?cursor` (opaque; uuidv7 keyset). The answer is
  `{items, nextCursor}`.
- Writes return the new object.
- Concurrency: `PATCH` takes `If-Match: <updatedAt>` where it matters (roles, org settings); a mismatch is
  `409 STALE`.
- **Every management route is under `/api/orgs/:org/…`.** The org in the path is checked against the principal,
  and becomes the DB context. The existing device routes keep their paths and use the active org (§9.1).

### 12.1 Auth and me

| Method and path | Body → answer | Permission |
|---|---|---|
| `POST /api/auth/sign-up` | `{email, password, displayName}` → `202 {sent}` | public, if sign-up is open |
| `POST /api/auth/verify-email` | `{token}` → `{verified}` | public |
| `POST /api/auth/sign-in` | `{email, password}` → `{next: 'done'|'mfa'|'mfa_setup', methods?}` | public |
| `POST /api/auth/mfa` | `{code}` or `{recoveryCode}` or `{webauthn: AuthenticationResponseJSON}` → `{next: 'done'}` | `mfa_pending` cookie |
| `POST /api/auth/passkey/options` / `…/verify` | → options / `{next: 'done'}` | public |
| `POST /api/auth/step-up` | `{password?, code?, webauthn?}` → `{authAt}` | signed in |
| `POST /api/auth/forgot`, `POST /api/auth/reset` | `{email}` / `{token, password}` | public |
| `POST /api/auth/sign-out` | → `204` | signed in |
| `POST /api/setup/:token` | `{password, displayName}` → `{next: 'mfa_setup'}` | the setup token (§11.1) |
| `GET /api/me` | → `{user, orgs: [{id, name, kind, role, isActive}], staff?: {role}}` | signed in |
| `PATCH /api/me` | `{displayName?, locale?, timezone?}` | signed in |
| `POST /api/me/password` | `{current, next}` | signed in |
| `POST /api/me/email` | `{newEmail}` → `202` (confirmation sent to the new address) | step-up |
| `GET /api/me/capabilities?org=` | → §8.5 | signed in |
| `PUT /api/me/active-org` | `{orgId}` → `{capabilities}` | member, has grants there, or staff in a support session |
| `GET /api/me/sessions`, `DELETE /api/me/sessions/:id`, `POST /api/me/sessions/revoke-all` | | signed in |
| `POST /api/me/mfa/totp`, `POST /api/me/mfa/totp/confirm`, `DELETE /api/me/mfa/totp` | → `{uri, secret}` / `{recoveryCodes}` | step-up |
| `POST /api/me/passkeys/options`, `POST /api/me/passkeys`, `PATCH/DELETE /api/me/passkeys/:id` | | step-up |
| `POST /api/me/recovery-codes` | → `{recoveryCodes}` (new set) | step-up |
| `GET /api/me/shared` | → recorders and cameras shared with me from other orgs, grouped by org | signed in |

### 12.2 Orgs, sites, members, invitations

| Method and path | Body → answer | Permission |
|---|---|---|
| `GET /api/orgs/:org` | → `{id, slug, name, kind, plan, status, parent?, security}` | member (any) |
| `PATCH /api/orgs/:org` | `{name?, security?: {require2fa?, sessionIdleHours?, ipAllowlist?, supportApprovalRequired?}}` | `org.settings`; each key also needs its feature |
| `DELETE /api/orgs/:org` | `{confirmSlug}` → `202` (30-day grace) | `org.owner` |
| `POST /api/orgs/:org/transfer-ownership` | `{userId}` | `org.owner` |
| `GET/POST /api/orgs/:org/sites`, `PATCH/DELETE …/sites/:id` | `{name, timezone, address?}` | `sites.manage` (reading: `recorders.read`) |
| `GET /api/orgs/:org/members` | → `[{user: {id, name, email}, role, groups, status, joinedAt, mfa}]` | `members.read` |
| `PATCH /api/orgs/:org/members/:userId` | `{roleId?, status?}` | `members.manage` (no escalation, §7.3) |
| `DELETE /api/orgs/:org/members/:userId` | | `members.manage`; anyone may remove themselves (not the last Owner) |
| `GET/POST /api/orgs/:org/invitations`, `DELETE …/:id`, `POST …/:id/resend` | `{email, roleId, groupIds?}` | `members.manage` |
| `GET /api/invitations/:token`, `POST /api/invitations/:token/accept` | | the token |
| `POST /api/orgs/:org/children` | `{name, slug, kind: 'business'|'personal', plan, ownerEmail}` → the new org + an invitation | `customers.manage` + `limit.customerOrgs` |
| `GET /api/orgs/:org/children` | → `[{org, usage, health}]` | `customers.manage` |

### 12.3 Roles, groups, grants, share links, API keys, approvals, audit

| Method and path | Body → answer | Permission |
|---|---|---|
| `GET /api/orgs/:org/roles` | → built-in + custom roles, `[{id, key?, name, builtin, permissions[]}]` | `members.read` |
| `POST /api/orgs/:org/roles`, `PATCH …/:id`, `DELETE …/:id` | `{name, description?, permissions: string[]}` | `roles.manage`; permissions ⊆ the org's entitled ones ∩ the caller's own; delete is refused while in use (`409 ROLE_IN_USE` with counts) |
| `GET /api/permissions` | → the catalogue of §7.1 with `feature`, `entitled`, `level`, `write`, `sensitive` | signed in |
| `GET/POST /api/orgs/:org/groups`, `PATCH/DELETE …/:id`, `PUT …/:id/members` | `{name, description?}` / `{userIds: []}` | `groups.manage` |
| `GET /api/orgs/:org/grants?resource=&subject=` | → grants with subject and resource names | `grants.manage` |
| `POST /api/orgs/:org/grants` | `{subject: {type, id}, resource: {type, id}, roleId, validFrom?, validUntil?, schedule?, ipAllow?, playbackMaxDays?, note?}` | `grants.manage`; `grants.crossOrg` if the subject is outside the org; `sharing.schedules` / `sharing.ipAllowlist` for those fields; the role ⊆ the caller's rights on that resource |
| `PATCH /api/orgs/:org/grants/:id` | same fields except subject and resource | same |
| `DELETE /api/orgs/:org/grants/:id` | → `204` (sets `revoked_at`) | same |
| `POST /api/orgs/:org/share-email` | `{email, resource, roleId, …}`: a cross-org grant to the account with that email, or an invitation to sign up first | `grants.crossOrg` |
| `GET/POST /api/orgs/:org/share-links`, `DELETE …/:id` | `{resource: {type, id}, permissions[], validUntil, password?, maxUses?, ipAllow?, playbackFrom?, playbackTo?, label?}` → `{id, url}` (the URL is shown once) | `shareLinks.manage` + `limit.guestLinks`, `limit.guestLinkDays`; the permissions ⊆ the caller's own on the resource |
| `GET /s/:token`, `POST /s/:token` | `{password}` | public, rate-limited |
| `GET/POST /api/orgs/:org/api-keys`, `DELETE …/:id` | `{name, scopes[], siteIds?, expiresAt?}` → `{id, key}` (shown once); the list's keys carry `active` and `paused` (its maker's membership is suspended, so it gives nothing until they are active again) | `apiKeys.manage`, scopes ⊆ the caller's own |
| `GET /api/orgs/:org/approval-requests`, `POST …/:id/approve`, `…/deny` | `{note?}` | `support.approve` |
| `GET /api/orgs/:org/support-sessions`, `POST …/:id/end` | | `support.approve` or `audit.read` (read) |
| `GET /api/orgs/:org/audit?from&to&actor&action&resource&cursor` | → `{items: [{at, actor: {kind, label}, action, outcome, resource, ip, details}], nextCursor}` | `audit.read` |
| `GET /api/orgs/:org/audit/export?from&to` | CSV stream, at most 31 days per request | `audit.read` + `audit.export` |
| `GET /api/orgs/:org/usage` | → `{limits: {key: {max, used}}}` | `members.read` |

**API-key authentication:** `Authorization: Bearer nvrk_<prefix>_<secret>`. The prefix finds the row; the secret's
sha256 is compared in constant time. The principal's `kind` is `apiKey`. API keys cannot reach `/api/auth/*`,
`/api/me/*`, the platform routes, or anything sensitive. A key's scopes were checked against its creator's
rights, so a key goes with its creator: removing a member (or a member leaving) revokes the keys they made in
that org (counted in the audit row's `apiKeysRevoked`), and while a member is suspended their keys give
nothing (they work again once the member is reactivated). A key made by someone with no membership in the org
(platform staff in a support session, an integrator's people) is not affected by this rule.

### 12.4 Platform

| Method and path | Body → answer | Permission |
|---|---|---|
| `GET /api/platform/orgs?q&kind&plan&status&parent&cursor` | → orgs with usage | `platform.orgs.read` |
| `POST /api/platform/orgs` | `{name, slug, kind, plan, parentId?, ownerEmail}` | `platform.orgs.manage` |
| `PATCH /api/platform/orgs/:id` | `{plan?, status?, parentId?}` | `platform.orgs.manage` |
| `DELETE /api/platform/orgs/:id` | `{confirmSlug, reason}` | `platform.orgs.delete` |
| `GET /api/platform/features` | → the catalogue + kill-switch state | `platform.orgs.read` |
| `PUT /api/platform/switches/:key` | `{enabled, reason}` | `platform.killSwitch` |
| `GET/POST /api/platform/plans`, `PUT /api/platform/plans/:key/features` | `{features: {key: {enabled, limit?}}}` | `platform.features.manage` |
| `GET /api/platform/orgs/:id/entitlements` | → effective values with their `source` | `platform.orgs.read` |
| `PUT /api/platform/orgs/:id/overrides/:key`, `DELETE …` | `{enabled, limit?, reason, expiresAt?}` | `platform.features.manage` |
| `GET/POST /api/platform/staff`, `PATCH/DELETE …/:userId` | `{email, roleKey, orgScope, orgIds?}` | `platform.staff.manage` |
| `POST /api/platform/support-sessions` | `{orgId, mode, targetUserId?, reason, ticketRef?, minutes, breakGlass?}` → the session, or `202 {approvalRequestId}` | §11 |
| `POST /api/platform/support-sessions/:id/elevate`, `POST …/:id/end` | `{reason}` | §11 |
| `GET /api/platform/audit?…` | as the org audit, across orgs | `platform.audit.read` |

### 12.9 UI contract as built (2026-12-22)

What the browser code in `public/js/` sends and expects, route by route. The server must match it exactly; where it
differs from the tables above, this section is what the UI was built against (UI lane). Shapes are JSON; `?` marks
an optional field; `→` is the `data` of a `{success: true}` envelope.

**Conventions the UI relies on**
- Every answer is the envelope `{success, data, error, code?, details?}`. A `204` has no body and is read as `null`.
- A list may be `{items, nextCursor}` or a bare array; the UI reads both.
- `401 {code: 'UNAUTHENTICATED'}` on any route except the public ones below: the UI goes to `#/sign-in?return=<hash>`.
- `401 {code: 'STEP_UP_REQUIRED'}`: the UI shows the re-auth dialog (`POST /api/auth/step-up`), then sends the same
  request once more. A second `STEP_UP_REQUIRED` is shown as an error. Never use `403` for step-up.
- `403 {code: 'NOT_IN_PLAN'}` and `403 {code: 'SUPPORT_READ_ONLY'}` get fixed UI wording; the server's `error` text is
  not shown for these two. Other codes show the server's `error` text, which must be plain English.
- `429` carries `Retry-After` (seconds); the UI reads it as `err.retryAfter`.
- `400 {code: 'VALIDATION'}` has one shape on every route: `details.issues: [{path, message}]`, never empty.
  `path` is the field in dot form (`name`, `security.ipAllowlist`, `roleId`), or `''` for the body as a whole or a
  problem not tied to one field; `message` is plain English and never repeats the rejected value. The UI shows each
  message by its field (an unknown or empty `path` goes with `error`, at the top of the form).
- Codes listed for the management routes are the ones the server is expected to send; unless a row says
  otherwise, the UI shows their `error` text as it is.
- Every answer (including errors and `204`) carries `X-Nvr-Policy: <version>`; a value different from the last one
  makes the UI read the capability document again.
- `PATCH` of a role sends `If-Match: <updatedAt>` exactly as the role's `updatedAt` was received; a mismatch is
  `409 {code: 'STALE'}`.
- Token links are `<public url>/#/<page>?token=<base64url 16–256>`; pages: `reset`, `setup`, `verify-email`,
  `invite`. The UI removes the token from the address bar once read.

**Sign-in (public; the UI sends these without the 401 handling)**

| Route | Request | Answer | Codes the UI handles |
|---|---|---|---|
| `GET /api/me` | – | signed in: see below; with `NVR_APP_AUTH=off`: any answer without `user.id`, or `404` | `401 UNAUTHENTICATED` → sign-in page |
| `GET /api/auth/methods` | – | `{passkeys: boolean}` | any error → passkeys hidden |
| `POST /api/auth/sign-in` | `{email, password}` | `{next: 'done'}` or `{next: 'mfa', methods: ('totp'\|'recovery'\|'passkey')[]}` or `{next: 'mfa_setup'}` | `401 INVALID_CREDENTIALS`; `429` + `Retry-After` for throttling and lockout |
| `POST /api/auth/mfa` | `{code: '123456'}` or `{recoveryCode}` or `{webauthn}` | `{next: 'done'}` | `INVALID_CODE`, `INVALID_RECOVERY_CODE`, `MFA_EXPIRED`, `429` |
| `POST /api/auth/passkey/options` | `{}` | WebAuthn `PublicKeyCredentialRequestOptionsJSON` | – |
| `POST /api/auth/passkey/verify` | `{webauthn: AuthenticationResponseJSON}` | `{next: 'done'}` | `PASSKEY_FAILED` |
| `POST /api/auth/step-up` | `{password, code?}` or `{webauthn}` | `{authAt}` | `INVALID_CREDENTIALS` for every refusal, a wrong code included (never says which part; the dialog stays open), `RATE_LIMITED` |
| `POST /api/auth/forgot` | `{email}` | `202`, the same whether or not the email exists | `429` |
| `POST /api/auth/reset` | `{token, password}` | `{}` (never signs in) | `TOKEN_INVALID` or `TOKEN_EXPIRED` (also any `400`/`404`/`410`: "link expired"), `VALIDATION` (`details`: password problems, plain English) |
| `POST /api/auth/verify-email` | `{token}` | `{verified: true}` | `TOKEN_INVALID` |
| `POST /api/setup/:token` | `{password, displayName}` | `{next: 'mfa_setup'}` (signed in, TOTP setup must follow) | `TOKEN_INVALID`, `VALIDATION` |
| `POST /api/auth/sign-out` | `{}` | `204` | – |

**Me (signed in)**

| Route | Request | Answer | Notes |
|---|---|---|---|
| `GET /api/me` | – | `{user: {id, email, displayName, timezone?, mfa: {totp: boolean, passkeys: number}}, orgs: [{id, name, kind, role, isActive}], staff?: {role}, capabilities?}` | `capabilities` (§8.5) saves one request at start; without it the UI calls the next route |
| `GET /api/me/capabilities` | – | §8.5 as built, plus `support.id` (the support session's id) | |
| `PUT /api/me/active-org` | `{orgId}`: an org they are a member of, or one that shares something with them now (a live grant to them, or to an org they belong to; "Shared with me") | `{capabilities}`; in a sharing org the session acts with the grant's rights only (`visible` lists the shared recorders); `404` when there is nothing live there | the UI reloads at `#/home` afterwards |
| `GET /api/me/shared` | – | `[{org: {id, name}, recorders: [{id, name, cameras: number[]}]}]` | only `org` is read today |
| `PATCH /api/me` | `{displayName?, timezone?}` | the new `user` | |
| `POST /api/me/password` | `{current, next}` | `{}` | `INVALID_CREDENTIALS` (wrong current), `VALIDATION` |
| `POST /api/me/email` | `{newEmail}` | `202` | step-up |
| `GET /api/me/sessions` | – | `[{id, current: boolean, userAgent, ip, lastSeenAt, createdAt}]` | |
| `DELETE /api/me/sessions/:id` | – | `204` | |
| `POST /api/me/sessions/revoke-all` | `{}` | `{}` | ends every other session |
| `POST /api/me/mfa/totp` | `{}` | `{uri: 'otpauth://…', secret}` | step-up |
| `POST /api/me/mfa/totp/confirm` | `{code}` | `{recoveryCodes: string[]}` | `INVALID_CODE` |
| `DELETE /api/me/mfa/totp` | – | `204` | step-up |
| `POST /api/me/recovery-codes` | `{}` | `{recoveryCodes: string[]}` | step-up |
| `GET /api/me/passkeys` | – | `[{id, name, createdAt, lastUsedAt?}]` | |
| `POST /api/me/passkeys/options` | `{}` | `PublicKeyCredentialCreationOptionsJSON` | step-up |
| `POST /api/me/passkeys` | `{webauthn: RegistrationResponseJSON, name}` | the passkey | |
| `PATCH /api/me/passkeys/:id` | `{name}` | the passkey | |
| `DELETE /api/me/passkeys/:id` | – | `204` | |

**Members and invitations** (`:org` is the capability document's `org.id`)

| Route | Request | Answer | Codes |
|---|---|---|---|
| `GET /api/orgs/:org/members` | – | `[{user: {id, name, email}, role: {id, name}, groups: [{id, name}], status: 'active'\|'suspended', joinedAt, mfa: boolean, lastActiveAt: string\|null}]` | |
| `PATCH /api/orgs/:org/members/:userId` | `{roleId}` or `{status: 'active'\|'suspended'}` | the member, same shape | `PERMISSION_DENIED` (role above the caller's), `LAST_OWNER` |
| `DELETE /api/orgs/:org/members/:userId` | – | `204` (the caller may remove themselves: "Leave") | `LAST_OWNER` |
| `POST /api/orgs/:org/members/:userId/reset-link` | `{}` | `{link, expiresAt: number (ms)}` | `NOT_FOUND`; `403 MEMBER_ELSEWHERE` when the person is a member of, or holds a live grant from, another org, or is platform staff; needs `members.manage` |
| `GET /api/orgs/:org/invitations` | – | `[{id, email, role: {id, name}, groups?: [{id, name}], createdAt, expiresAt}]` | |
| `POST /api/orgs/:org/invitations` | `{email, roleId, groupIds?: string[]}` | `201 {id, email, role, createdAt, expiresAt, emailed: boolean, link?}` | `VALIDATION`, `ALREADY_MEMBER`, `LIMIT_REACHED` |
| `POST /api/orgs/:org/invitations/:id/resend` | `{}` | `{…invitation, emailed, link?}` | |
| `DELETE /api/orgs/:org/invitations/:id` | – | `204` | |
| `GET /api/orgs/:org/children` | – | `[{org: {id, name, kind, plan, status}}]` | the UI ignores any error (not an integrator) |

`link` is the invitation link (page `invite`). It is returned whenever it could not be emailed (`emailed: false`),
and may be returned also when it was; the UI then shows it with a Copy button.

**Roles and the permission catalogue**

| Route | Request | Answer | Codes |
|---|---|---|---|
| `GET /api/orgs/:org/roles` | – | `[{id, key?: 'owner'\|'admin'\|…, name, description?, builtin: boolean, permissions: string[], updatedAt}]` | |
| `POST /api/orgs/:org/roles` | `{name (1–60), description (0–200), permissions: string[]}` | `201` the role | `VALIDATION`, `PERMISSION_DENIED` (a permission the caller lacks), `NOT_IN_PLAN` |
| `PATCH /api/orgs/:org/roles/:id` + `If-Match` | same as POST | the role, with a new `updatedAt` | `STALE` (409), as POST |
| `DELETE /api/orgs/:org/roles/:id` | – | `204` | `409 ROLE_IN_USE` with `details: {members: n, invitations: n, grants: n}` |
| `GET /api/permissions` | – | `[{key, level, feature: string\|null, write: boolean, sensitive: boolean, entitled: boolean, description}]` | org permissions only; `entitled` for the active org |

Owner (`key: 'owner'`) is offered only to someone holding `org.owner`; other roles only when all their permissions
are in the caller's `orgPerms`. The server still checks (§7.3).

**Audit**

| Route | Request | Answer |
|---|---|---|
| `GET /api/orgs/:org/audit?from&to&actor&action&resource&cursor` | `from`, `to`: ISO times (`to` exclusive: the UI sends the day after the To day); `actor`, `action`, `resource`: free text (the UI does not interpret it; `action` is matched as a prefix); page size: the server's | `{items: [{id, at, actor: {kind: 'user'\|'staff'\|'impersonation'\|'api_key'\|'guest'\|'system', label}, action, outcome: 'success'\|'failure', resource: {type, id, name?}\|null, ip, details: object\|null}], nextCursor: string\|null}` |
| `GET /api/orgs/:org/audit/export?from&to` | as above, at most 31 days (the UI refuses longer) | `text/csv` download (a plain link, not the envelope) |

Rows with `actor.kind` `staff` or `impersonation` are shown as "Platform support".

`outcome` is `success` or `failure` in these answers: a refusal, `denied` in the log itself, is answered as
`failure`. `GET /api/platform/audit` takes the same query and answers the same shape (platform-visible rows of
the staff member's orgs). Empty query parameters are ignored.

**Org, grants (server as built, DB lane)**

| Route | Request | Answer | Codes |
|---|---|---|---|
| `GET /api/orgs/:org` | – | `{id, slug, name, kind, plan, status, parent: {id}\|null, security}` | `NOT_FOUND` (no right in the org) |
| `PATCH /api/orgs/:org` | `{name?, security?: {require2fa?, sessionIdleHours?, ipAllowlist?, supportApprovalRequired?, supportEmails?}}`; `null` clears a key | the org | `VALIDATION`, `NOT_IN_PLAN`, step-up |
| `GET /api/orgs/:org/grants?resource=<type>:<id>&subject=<type>:<id>` | – | `[grant]` with subject, resource and role names | `VALIDATION` |
| `POST /api/orgs/:org/grants` | as §12.3 | `201` the grant | `PERMISSION_DENIED`, `NOT_IN_PLAN`, `VALIDATION` |
| `PATCH /api/orgs/:org/grants/:id` | as §12.3 | the grant | as POST, `NOT_FOUND` |
| `DELETE /api/orgs/:org/grants/:id` | – | `204` | `NOT_FOUND` |

`security.supportEmails` (default on; `false` turns off the "support session started" emails to the Owners
and Admins). `GET /api/me/shared` lists live grants of other orgs to the person or to an org they are an active
member of; `cameras` are the camera numbers the app knows of each recorder (all of them for a site or recorder
share). `GET /api/orgs/:org/sites` is open to anyone signed in to the org and lists only the sites where the
caller has `recorders.read`. A member's `lastActiveAt` is `null` until the sessions side provides it.

**Sharing: the share dialog and the Sharing tab** (T6.5; `public/js/share/*`; Share… on each site and recorder of
`#/settings/sites`, and `#/settings/sharing`; both need `grants.manage` and the feature `sharing.grants`)
- The UI reads `GET /api/orgs/:org/grants` without filters and works out "people with access" itself: the
  resource's own grants (Change…, Remove), then those on its recorder, its site and the whole org, marked "from
  recorder …", "from site …", "from the whole organisation" (changed where they were given). It reads each grant
  as `{id, subject: {type, id, name, email?}, resource: {type, id, name}, role: {id, name}, validFrom, validUntil,
  schedule, ipAllow, playbackMaxDays, note}`; a `null` subject name reads "Someone outside your organisation".
- **Assumed, not built yet:** `GET /api/nvrs` items carry `uuid` (the recorder's id, which grants use) when sign-in
  is on, and `GET /api/nvrs/:id/cameras` items carry `uuid` (the camera's id). A recorder without `uuid` has no
  Share…; a recorder's cameras without `uuid` are not offered in "What to share".
- Create: `POST /api/orgs/:org/grants {subject: {type: 'user'|'group'|'org', id}, resource: {type: 'org'|'site'|'recorder'|
  'camera', id}, roleId, validFrom?, validUntil?, schedule?: {tz, windows: [{days, from: 'HH:00', to: 'HH:00'|'24:00'}]},
  ipAllow?, playbackMaxDays?, note?}`. Empty conditions are left out (never sent as `null` on create). For the
  org, `resource.id` is the org's id. The grid sends whole hours, one window per stretch with all the days that
  share it (at most 28); a stretch through midnight is two windows. The time zone starts as the site's.
- Change: `PATCH /api/orgs/:org/grants/:id` sends every field (`roleId`, `validFrom`, `validUntil`, `schedule`,
  `ipAllow`, `playbackMaxDays`, `note`), `null` for each condition that is off. Remove: `DELETE` (`204`).
- Dates (`validFrom`, `validUntil`) are part of sharing itself: they show whenever `sharing.grants` is on. Only the
  weekly hours (`schedule`) need `sharing.schedules`, and address lists need `sharing.ipAllowlist`; without them
  those parts show "Not in your plan" and are not sent. This is how the server checks them (decided 2026-12-22).
- **Assumed, not built yet:** "Someone else, by email address" (only with `sharing.crossOrg` and `grants.crossOrg`)
  sends `POST /api/orgs/:org/share-email {email, resource, roleId, …the same conditions}` → `201 {grant}` when the
  address has an account, or `201 {invitation: {id, email, link, expiresAt}}` when it has none; the UI shows
  `invitation.link` to copy (no email provider yet).
- **Another organisation** (only with `sharing.crossOrg` and `grants.crossOrg`): "Share with" lists "Other
  organisations": the caller's own other orgs (`GET /api/me` `orgs`) and, with `integrator.customers` and
  `customers.manage`, the active org's customers (`GET /api/orgs/:org/children`); never a directory of every org,
  and never the active org itself. It sends `subject: {type: 'org', id}` to the grants route. Such a grant reads
  "SecureCo (organisation)" (`subject.name` is the org's name). The dialog says that the receiving org's own
  roles decide who there uses it.
- **Groups page** (`#/settings/groups`, with `grants.manage` and `sharing.grants`): under each group, the grants
  whose `subject` is that group ("Viewer on site Main · …"), with Change… and Remove as on the Sharing tab, and
  "Give access…": a place (the whole org, a site, a recorder, then optionally one camera of it, by `uuid`), the role
  and the conditions, sent as `subject: {type: 'group', id}`. Without `grants.manage` the grants are not read.
- "How far back" offers no limit, 1, 7, 30 or 90 days (an existing other value is kept as a choice).

**Guest links and the guest view** (T6.7; `#/settings/links` needs `shareLinks.manage` and `sharing.guestLinks`;
`public/js/share/links.js`, `link-dialog.js`, `public/js/guest/*`)
- List: `GET /api/orgs/:org/share-links` → `[link]` (or `{items}`), each read as `toLinkView` gives it: `{id,
  resource: {type, id, name?}, permissions, validUntil, hasPassword, maxUses, useCount, ipAllow, label, revokedAt,
  active}`. Live links first; Withdraw on a live one sends `DELETE …/:id` (`204`). **Assumed:** `resource.name`
  (the camera's or view's name) when the server can give it; without it the line says "Camera" / "Saved view".
- New link sends `POST /api/orgs/:org/share-links {resource: {type: 'camera'|'view', id}, permissions: ['live.view'
  and/or 'playback.view'], validUntil, password?, maxUses?, ipAllow?, playbackFrom?, playbackTo?, label?}`; empty
  ones are left out. A camera is named by its `uuid` (as for grants); a view by the `id` `GET /api/views` gives.
  `validUntil` is now plus 1 hour, 1, 7, 30, 90 or 365 days, only those within `limits['limit.guestLinkDays'].max`.
  New link… is off when the live links reach `limits['limit.guestLinks'].max`. The answer's `url` is shown once in
  a copy box.
- Clip and evidence links are made where the item is (Recordings › Saved videos and Evidence packs, "Guest
  link…"): `{resource: {type: 'clip', id: <clip id>}, permissions: ['exports.download']}` or `{resource: {type:
  'evidence', id: <pack id>}, permissions: ['evidence.download']}`, with the same length, name, password, opens and
  networks; no recordings stretch. "Guest link…" shows only for a signed-in person with `shareLinks.manage`,
  `sharing.guestLinks` and the download right on that camera (`exports.download` / `evidence.download`); with
  sign-in off it never shows. The link then appears in the Guest links tab ("Saved video" / "Evidence pack").
- The guest view: `boot.js` sends `#/guest` straight to `public/js/guest/guest-view.js`, before `GET /api/me`. It
  reads `GET /api/me/capabilities` without the 401 handling (a guest never goes to sign-in). `mode: 'guest'`: the
  cameras are the `cameraPerms` keys holding `live.view` (`"nvrId:cameraNo"`); each recorder's
  `GET /api/nvrs/:id/cameras` gives the names and `sub.stream` for the player (`media/stream.html?src=…&mode=mse`).
  `mode: 'legacy'` or a `404`: sign-in is off, so the app starts as before. Another mode: a signed-in person, told
  the link opens as them. An error (`401`/`403`): "This link has ended".
- **Assumed, not built yet:** `GET /api/guest/link` (a guest only) → `{kind, label?, expiresAt?, clip?: {name, url}}`:
  the title, the end shown ("Open until 18:30"), and for a clip link the download. Without it the page still shows
  the cameras, titled "Shared camera(s)", ending at `constraints.until`.
- The page stops at the earlier of `expiresAt` and `constraints.until`, and asks for the capability document every
  30 s; when it is no longer a guest's (or reaches fewer cameras) the video stops and "This link has ended" shows.

**Saved views, tours and the remembered wall, per organisation**
- `GET /api/views` → `{views}` and `PUT /api/views {views}` (the whole list), `GET /api/tours` / `PUT /api/tours
  {tours}`, as before; the server answers and stores them for the active org. The UI reads them again after an
  org switch (the page reloads). A view's `id` keeps the form `[a-z0-9-]{1,40}` (a uuid fits).
- "Save as view…", "Save changes" and "Delete" show only with `views.manage` and the feature `live.views`;
  otherwise "Save as view…" is off with "Your role can't change the saved views" / "Saved views are not in your
  plan". "New tour…" needs `tours.manage` and `live.tours`. With sign-in off everything shows, as before.
- What this browser remembers about the wall (`nvr-wall`, `nvr-rail`, `nvr-paused`, `nvr-popout-layout` in
  localStorage) is kept per org: the key gets `@<org id>` once the capability document names the org. Sign-in
  off: the keys are exactly as before. A wall remembered before keys were per org is copied once into the first org
  this browser opens (each old key, unless that org already has its own), and the marker `nvr-wall-adopted`
  (the org's id) stops it happening again; the old keys are left as they are.

**Invitations (public; the page `#/invite?token=…`)**

| Route | Request | Answer | Codes |
|---|---|---|---|
| `GET /api/invitations/:token` | – | `{org: {id, name}, invitedBy: {name}, email, role: {id, name}, expiresAt, accountExists: boolean, requireMfa: boolean}` | `404 TOKEN_INVALID` (unknown, used, revoked or expired; also `400`/`410`) |
| `POST /api/invitations/:token/accept` | signed in with the invited email: `{}`; no account yet: `{displayName (1–100), password}` | `{orgId, next: 'done'\|'mfa_setup'}`; it signs a new account in, joins the org and makes it the session's active org | `TOKEN_INVALID`, `403 EMAIL_MISMATCH` (signed in as another email), `409 ACCOUNT_EXISTS` (signed out, the email has an account), `VALIDATION` (`details`: password problems) |

`next: 'mfa_setup'` (the org requires 2FA and the person has none) makes the UI run `POST /api/me/mfa/totp` and
`…/confirm` straight away; those must not ask for step-up right after the account was made. Sign-in may return to
`#/invite?token=…` (the only auth page allowed as a return address).

**Sites, recorders' sites and groups** (`#/settings/sites`, `#/settings/groups`)

| Route | Request | Answer | Codes |
|---|---|---|---|
| `GET /api/orgs/:org/sites` | – | `[{id, name, timezone, address: string\|null, recorderCount: number, createdAt}]` (the sites where the caller sees recorders) | |
| `POST /api/orgs/:org/sites` | `{name (1–80), timezone (IANA), address? (≤300)}` | `201` the site | `VALIDATION`, `409 NAME_TAKEN`, `NOT_IN_PLAN` |
| `PATCH /api/orgs/:org/sites/:id` | only the changed fields of `{name, timezone, address}`; `address: null` clears it | the site | as POST, `NOT_FOUND` |
| `DELETE /api/orgs/:org/sites/:id` | – | `204` | `409 SITE_NOT_EMPTY` with `details: {recorders: n}` |
| `GET /api/nvrs` | – | as today, plus `siteId` on each recorder when sign-in is on | recorders without a `siteId` the UI knows are listed under "Other recorders" |
| `PUT /api/nvrs/:id/site` | `{siteId}`; `:id` is the recorder's public id (as in every `/api/nvrs/:id` route) | `{id, siteId}` | `PERMISSION_DENIED` (needs `recorders.manage` on both sites), `NOT_FOUND` |
| `GET /api/nvrs/:id/transfer-targets` | – | `{items: [{org: {id, name, slug}, sites: [{id, name}]}], inPlan}`: only places the move would accept (staff with `platform.orgs.manage`: every active org they look after; otherwise the source org's active customer orgs, when its plan has `integrator.transfer`: all their sites for someone holding `customers.manage` in the source org as a member, else the sites where the person holds `recorders.manage`) | `PERMISSION_DENIED` (needs `recorders.manage` on the recorder as a member), `NOT_FOUND` |
| `POST /api/nvrs/:id/transfer` | `{toOrgId, toSiteId}` | the move's summary `{recorderId, fromOrgId, toOrgId, toSiteId, moved, removed, viewsChanged, toursChanged}` | `VALIDATION`, `STEP_UP_REQUIRED`, `NOT_IN_PLAN` `{feature}`, `LIMIT_REACHED` `{limit, used}`, `STALE`, `PERMISSION_DENIED`, `NOT_FOUND` |
| `GET /api/orgs/:org/groups` | – | `[{id, name, description, memberCount: number}]` | needs `groups.manage` |
| `POST /api/orgs/:org/groups` | `{name (1–60), description? (≤300)}` | `201` the group | `VALIDATION`, `409 NAME_TAKEN` |
| `PATCH /api/orgs/:org/groups/:id` | `{name, description}` (both, when either changed) | the group | as POST, `NOT_FOUND` |
| `DELETE /api/orgs/:org/groups/:id` | – | `204` | `NOT_FOUND` |
| `PUT /api/orgs/:org/groups/:id/members` | `{userIds: string[]}` (the whole new list) | `{id, userIds}` | `403 ESCALATION` with `details.missing` (the group holds a grant whose rights the caller lacks; the UI maps it) |

A group's members are read from `GET /api/orgs/:org/members` (each member's `groups`), not from the group routes.
The UI moves a recorder with its own route rather than `PUT /api/nvrs/:id`, which replaces the whole recorder. A
new group with members is two requests (POST, then PUT members); the UI does not repeat the POST when only the
second one failed. The invite form offers groups only to someone holding `groups.manage` with `members.groups` on,
and sends `groupIds` only when some are ticked.

**Feature catalogue for the org (Settings › Usage)**

| Route | Request | Answer |
|---|---|---|
| `GET /api/features` | – | `[{key, kind: 'switch'\|'limit', category, name, description, requires: string[], requiredBy: string[], unit: string\|null}]`; platform-only features left out for any org but the platform org; signed in, no permission needed |

The usage page reads everything else from the capability document (`features`, `featureWhyOff`, `limits`). Reason
words: `NOT_IN_PLAN` "Not in your plan", `FEATURE_DISABLED_PLATFORM` "Switched off for now by the service",
`PARENT_CEILING` "Not included by your integrator".

**Platform console** (`#/platform`; the rail entry appears when `platformPerms` is not empty)

| Route | Request | Answer | Codes |
|---|---|---|---|
| `GET /api/platform/orgs?q&kind&status&plan&parentId&cursor` | all optional | `{items: [{id, slug, name, kind, planKey, status, parentOrgId, parentName, createdAt, usage: {recorders, cameras, members, customerOrgs}}], nextCursor}` (as `src/platform/orgs.js` `list`) | |
| `GET /api/platform/orgs/:id` | – | the org (as above, without `parentName`) with `usage: {<name>: {used, limit: number\|null}}` | `NOT_FOUND` |
| `PATCH /api/platform/orgs/:id` | `{plan?, status?: 'active'\|'suspended', reason}` (the UI always sends `reason`, 3–300) | the org | `VALIDATION`; step-up |
| `GET /api/platform/features` | – | `{features: [catalogue entries as /api/features, plus platformOnly], plans: [{key, name, description, isBuiltin, values: {<key>: {enabled, limit}}}], killSwitches: [{featureKey, enabled, reason, changedAt}]}` | |
| `PUT /api/platform/plans/:plan/features/:key` | a switch: `{on, confirm?}`; a limit: `{limit: number\|null}` | `{planKey, featureKey, on, changes: [{key, on, reason, cause}]}` or `{planKey, featureKey, limit}` | `409 CONFIRMATION_REQUIRED {changes}`, `409 FEATURE_BLOCKED`/`REQUIRED_FEATURE_BLOCKED {blocker, blockedBy}`; step-up |
| `PUT /api/platform/switches/:key` | `{enabled, reason (3–500)}` | `{featureKey, enabled}` | passkey step-up (TOTP stand-in, §11.5) |
| `GET /api/platform/orgs/:id/entitlements` | – | `[{key, plan: {enabled, limit}, override: {enabled, limit, reason, expiresAt}\|null, effective: {enabled, limit, source, requires?}}]` | |
| `PUT /api/platform/orgs/:id/overrides/:key` | a switch: `{on, confirm?, reason, expiresAt?}`; a limit: `{limit, reason, expiresAt?}`; `expiresAt` is the end of the chosen day, UTC | `{orgId, writes: [{key, on, limit?}]}` | as the plan route, `ABOVE_PARENT` |
| `DELETE /api/platform/orgs/:id/overrides/:key` | – | `{orgId, featureKey}` | `NOT_FOUND` |

The UI works out "Turning this on also turns on …" / "Turning this off also turns off …" itself from `requires` and
`requiredBy` (transitively, the same lists as `toggleEffects`) and shows them before saving. The first `PUT` goes
without `confirm`. On `409 CONFIRMATION_REQUIRED {changes}` the UI sends it again with `confirm: true` at once when
every change was already shown; otherwise it lists the extra ones ("More switches change with this one", one line
per switch with its reason) and sends `confirm: true` only after "Save all" (`platform/confirm-changes.js`). A switch that can't
come on is explained from the entitlements table (`source` `killswitch`, `platformOnly` or `parent` on the feature
or on something it requires) and is not sent. Each org has its own address, `#/platform/orgs/<id>` (`[A-Za-z0-9_-]`,
up to 64): the shell keeps it as it is (`router.js` `isItemHash`), the Organisations tab shows that org, and Back
goes to `#/platform`. Opened from its address, the "Customer of …" name comes from `GET /api/platform/orgs/
<parentOrgId>`, because the single-org answer has no `parentName`.

**Contract audit, UI side (2026-12-22)**
- Break glass: the org page's "Break glass…" (`platform.breakGlass`) shows a red warning, then sends
  `POST /api/platform/support-sessions {orgId, mode: 'enter', reason, ticketRef?, minutes, breakGlass: true}`. The
  banner is red when the capability document has `support.breakGlass: true`; the org's own people see a notice from
  `breakGlass: {at, staffName, endedAt}` on their capability document.
- Approvals: a `202 {approvalRequestId}` is kept in the tab (`sessionStorage`) per org, mode and person; the next
  start sends that `approvalRequestId`. `APPROVAL_INVALID` forgets it and sends once more without it.
- Delete and restore: "Delete…" sends `DELETE /api/platform/orgs/:id {confirmSlug, reason, confirmProtected?}`
  (the slug is typed; a protected org also needs a tick) and shows `pending_deletion` with `deletionDueAt`;
  "Restore…" sends `POST /api/platform/orgs/:id/restore {reason}`.
- The switcher opens an integrator's customer with `POST /api/orgs/<integrator>/children/<customer>/enter
  {reason (10–500), minutes}` (15, 30, 60 default, 120, 240), never with `PUT /api/me/active-org`; a `201` reloads
  at `#/home`. That call and the switcher's `GET /api/orgs/<integrator>/children` send `X-Nvr-Org: <integrator>`,
  since the integrator need not be the active org.
- Staff scope: the picker lists every org (`GET /api/platform/orgs?limit=200`, following `nextCursor`, at most 50
  pages) in two lists, "Orgs" and "Also cover the customers of", and sends `orgs: [{orgId, includeChildren}]`.
  Entries for orgs it can't list are kept as they are.
- `VALIDATION`: every form shows each `details.issues` message under its field (`small.field-issue`,
  `aria-invalid`, `aria-describedby`), matching the last segment of `path` to the field's `name` or `data-field`.
  The add-recorder forms also still read the older `details: ["field: message"]`.
- Plain words for `ESCALATION` and `SSO_REQUIRED`; `INVALID_CODE` on the recovery step talks about the recovery
  code; link pages show the server's text except for `TOKEN_INVALID`, `TOKEN_EXPIRED` and `NOT_FOUND`.
  `#/signin` is read as `#/sign-in`; `?sso=mfa|mfa_setup|not_linked|failed|rate_limited` shows a message; the sign-in
  buttons come from `GET /api/auth/oidc` → `{providers: ['google', …]}` and link to
  `api/auth/oidc/<provider>/start?intent=sign-in`.
- Limits checked before sending: IP allow-list entries as `src/policy/cidr.js` (at most 32), a link password up to
  128 characters, a role description up to 300.
- Grant edits send `validUntil` exactly as received when it wasn't touched, check "in the past" only when it was,
  and leave out `schedule` / `ipAllow` when `sharing.schedules` / `sharing.ipAllowlist` are off (the existing
  condition is shown ticked and locked: "Kept as it is").
- No org: `/api/me` with `capabilities: null` (`activeOrgId: null`) gets a document with no rights (`noOrg: true`),
  a Home that lists what is shared with them, no switcher, and no Live or Recordings.
- Invitations: `GET /api/invitations/:token` with `kind: 'share'` reads "<sharer> shared access with you in <org>,
  as <role>. You won't join <org>"; its accept answers `orgId: null`.
- Views and tours: a save with no version known yet reads the list first, so `If-Match` is always sent where the
  server keeps versions; if that read fails, nothing is sent.

**Needs server** (the UI calls or reads these; they are not built, or not as the UI expects, as of 2026-12-22. A
later step checks every UI call against the real routes.)
1. `POST /api/orgs/:org/share-email {email, resource, roleId, …conditions}` → `201 {grant}` (an existing account)
   or `201 {invitation: {id, email, link, expiresAt}}` (no account yet).
2. `GET /api/guest/link` (a guest only) → `{kind, label?, expiresAt?, clip?: {name, url}}`.
3. **Done:** `GET /api/platform/orgs/:id/members?q&limit` → `{items: [{userId, name, email, roleKey, roleName, status}],
   truncated}`, staff left out (`platform.orgs.read` in scope).
4. `PUT /api/nvrs/:id/site {siteId}` → `{id, siteId}` (the service is `tenancy/sites.js` `moveRecorder`).
5. `uuid` (the id grants and links use) on `GET /api/nvrs` items and on `GET /api/nvrs/:id/cameras` items, and
   `siteId` on `GET /api/nvrs` items, when sign-in is on.
6. **Done:** `staffName`, and for View as `targetName`, on the support session lists (`GET /api/platform/support-sessions`
   and `GET /api/orgs/:org/support-sessions`).
7. `resource.name` on share-link items (the camera's, view's, video's or pack's name).
8. `GET /api/me/capabilities` for a guest principal (today `userOnly()` answers 403, so every guest link shows
   "This link has ended").
9. **Done:** `support.breakGlass` on the capability document in a break-glass session, and `breakGlass: {at, staffName,
   endedAt}` for the org's own people after one.
10. **Done:** the OIDC callback redirects to `#/sign-in?sso=<reason>` for every refusal (`mfa`, `mfa_setup`,
   `not_linked`, `failed`, `rate_limited`, `not_set_up`).
11. **Done:** `PUT /api/me/active-org` also takes an org that shares something with the person now (a live grant to
   them, or to an org they are an active member of). The session then acts there with the grant's rights only:
   can() is unchanged, the capability document lists just the shared cameras, and nothing about the org's members
   or settings is reachable. A grant that ended or was withdrawn makes the switch `404`.
12. **Done:** `expiresAt` on the `202` approval answer.
13. **Done:** `GET /api/auth/methods` → `{passkeys, oidc: [providers]}`; `GET /api/auth/oidc` `{providers}` stays.

**Support session (the banner)**

| Route | Request | Answer |
|---|---|---|
| `POST /api/platform/support-sessions/:id/elevate` | `{reason (1–500)}` | `{}` (any); the UI then reads the capability document again; step-up as §11.2 |
| `POST /api/platform/support-sessions/:id/end` | `{}` | `{}` (any); the UI reloads at `#/home` |

`:id` is the capability document's `support.id`; without it the banner shows no buttons.

The same two routes serve every kind of session: an integrator's own people inside a customer org reach the
integrator service through them. `elevate` answers the session (`{id, writeAllowed, …}`); `end` answers
`{session}`. Both set the rotated session cookie when the session was the caller's own. A stale sign-in is
`401 STEP_UP_REQUIRED`.

**Support sessions and approvals, the org's side** (`#/settings/security`, the "Support access" tab; never inside a support session:
`403 PERMISSION_DENIED`)

| Route | Request | Answer | Codes |
|---|---|---|---|
| `GET /api/orgs/:org/support-sessions?live=true&limit` | – | `{items: [{id, staffUserId, orgId, mode, targetUserId, reason, ticketRef, writeAllowed, writeElevatedAt, approvalRequestId, breakGlass, startedAt, expiresAt, endedAt, endedReason, via: 'platform'\|'integrator', staffName, targetName}]}` | needs `support.approve`, Owner or `audit.read` |
| `POST /api/orgs/:org/support-sessions/:id/end` | `{reason?}` | the session (`endedReason: 'revoked_by_org'`) | `NOT_FOUND` (ended, expired or another org's); needs `support.approve` or Owner |
| `GET /api/orgs/:org/approval-requests?status` | – | `[request]` | `NOT_IN_PLAN` without `support.approvalRequired` |
| `POST /api/orgs/:org/approval-requests/:id/approve`, `…/deny` | `{note?}` | the request | `NOT_FOUND` (no longer pending) |

What the Support access tab (`public/js/org/support-access-page.js`, T5.8) sends and reads:
- The tab shows to anyone holding `support.approve`, `audit.read` or `org.owner`. It sits at `#/settings/security`,
  the page the approval email links to (`REVIEW_PAGE`).
- The setting: `GET /api/orgs/:org` → `{id, slug, name, kind, plan, status, parent, security}`; the UI reads
  `security.supportApprovalRequired` (off unless `true`) and `security.supportEmails` (on unless `false`).
  Each switch sends one key: `PATCH /api/orgs/:org {security: {supportApprovalRequired: bool}}` or
  `{security: {supportEmails: bool}}` → the org. Needs `org.settings`; the approval switch also needs the feature
  `support.approvalRequired` (off with "Not in your plan" otherwise). A refusal puts the switch back and shows `error`.
- Requests are read only with `support.approve`. Each item is read as `{id, status, requesterName?, payload: {mode,
  targetUserId?, reason, minutes, write}, decidedAt, decisionNote, expiresAt, createdAt}`; `status` words: `pending`,
  `approved`, `denied`, `used`, `expired`, `cancelled`. Approve/Deny send `{note}` only when one is typed, else `{}`.
- Sessions: the UI shows `via` as "Platform support" or "Your integrator" (and `staffName` before it when the
  server adds one; the org's view has no staff names today). The length is `expiresAt − startedAt`. Live means
  `endedAt` is null and `expiresAt` is in the future; End (holders of `support.approve` or Owners) sends `{}`.
  `endedReason` words: `ended`, `expired`, `revoked_by_platform`, `revoked_by_org`.
- "View as" names come from `GET /api/orgs/:org/members` (only with `members.read`; without it the line says
  "a member").

**An integrator's customers** (`:org` is the integrator; `customers.manage`; not while viewing as someone)

`:org` must be the request's org. Someone whose active org is another one (the org switcher listing an
integrator's customers) sends `X-Nvr-Org: <the integrator>` with these routes; the header is judged like any
other (an org they don't reach is `404`, and `customers.manage` is still needed there).

| Route | Request | Answer | Codes |
|---|---|---|---|
| `GET /api/orgs/:org/children` | – | `[{org: {id, slug, name, kind, plan, status, parentOrgId, …}, usage: {recorders, cameras, members}}]` | `NOT_IN_PLAN`, `NOT_AN_INTEGRATOR` |
| `POST /api/orgs/:org/children` | `{name, slug, kind: 'business'\|'personal', plan, ownerEmail}` | `201 {org, invitation: {id, email, link, expiresAt}}` (show `link`: no email provider yet) | `VALIDATION`, `LIMIT_REACHED`, `409 NAME_TAKEN` (the slug), `409 ABOVE_PARENT` `{limits: [{key, name, plan, yours}]}` (a plan limit above the integrator's own; `null` is unlimited) |
| `PUT /api/orgs/:org/children/:child/overrides/:key` | `{on?, limit?, reason, expiresAt?, confirm?}` | the changes | `ABOVE_PARENT`, `SET_BY_PLATFORM`, `CONFIRMATION_REQUIRED` |
| `DELETE /api/orgs/:org/children/:child/overrides/:key` | – | `204` | |
| `POST /api/orgs/:org/children/:child/enter` | `{reason (10–500), minutes?, write?}` | `201 {session}` and the new session cookie; the UI reloads at `#/home` | `STEP_UP_REQUIRED` (write), `ORG_SUSPENDED` |
| `GET /api/orgs/:org/fleet` | – | `{items: [{org, recorders, health: {recorders, online, offline, cameras, lastSeenAt}\|null}], totals}` | `NOT_IN_PLAN` (`health.fleet`) |

**Platform console** (`#/platform`; staff only; the shapes `public/js/platform/platform-api.js` sends)

| Route | Request | Answer | Permission |
|---|---|---|---|
| `GET /api/platform/orgs?q&kind&plan&status&parentId&limit&cursor` | – | `{items, nextCursor}` | `platform.orgs.read` |
| `POST /api/platform/orgs` | `{name, slug, kind, plan, parentId?, ownerEmail}` | `201 {org, invitation}` | `platform.orgs.manage` |
| `GET /api/platform/orgs/:id` | – | the org with `usage` | `platform.orgs.read` |
| `GET /api/platform/orgs/:id/members?q&limit` | – | `{items: [{userId, name, email, roleKey, roleName, status}], truncated}`: the org's people, staff left out ("View as…"); `limit` 1–200, default 100 | `platform.orgs.read`, within the staff scope (else `404`) |
| `PATCH /api/platform/orgs/:id` | `{plan?, status?: 'active'\|'suspended', parentId?, reason?}` | the org | `platform.orgs.manage` |
| `DELETE /api/platform/orgs/:id` | `{confirmSlug, reason, confirmProtected?}` | the org, `status: 'pending_deletion'`, `deletionDueAt` (30 days) | `platform.orgs.delete`; `PROTECTED_ORG`, `CONFIRMATION_REQUIRED`, `HAS_CUSTOMERS`, `ALREADY_PENDING` |
| `POST /api/platform/orgs/:id/restore` | `{reason}` | the org | `platform.orgs.manage`; `NOT_PENDING` |
| `GET /api/platform/orgs/:id/entitlements` | – | `[{key, plan: {enabled, limit}, override: {enabled, limit, reason, expiresAt}\|null, effective}]` | `platform.orgs.read` |
| `PUT /api/platform/orgs/:id/overrides/:key`, `DELETE …` | `{on?, limit?, reason, expiresAt?, confirm?}` / – (`204`) | the changes | `platform.features.manage` |
| `GET /api/platform/features` | – | `{features, plans: [{key, name, values}], killSwitches}` | `platform.orgs.read` |
| `PUT /api/platform/plans/:plan/features/:key` | `{on, confirm?}` or `{limit}`; for a limit `{on: false}` sets it back to Off (`{on: true}` is `VALIDATION`: set its number) | `{planKey, featureKey, on, changes}` or the limit | `platform.features.manage` |
| `PUT /api/platform/switches/:key` | `{enabled, reason}` | the switch | `platform.killSwitch` (passkey, or TOTP while passkeys are off) |
| `GET /api/platform/staff` | – | `{items, health}` | holding `platform.staff.manage` (no step-up to read) |
| `POST /api/platform/staff`, `PATCH …/:userId`, `DELETE …/:userId` | `{email, roleKey, orgScope, orgs?: [{orgId, includeChildren}], note?}` / the changed fields / `{reason}` | the staff member | `platform.staff.manage` (passkey) |
| `GET /api/platform/support-sessions?orgId&live&limit&cursor` | – | `{items: [{…session, orgName, staffName, targetName}], nextCursor}` (`targetName` null for Enter) | `platform.orgs.read` |
| `POST /api/platform/support-sessions` | `{orgId, mode, targetUserId?, reason (10–500), ticketRef?, minutes?, write?, approvalRequestId?, breakGlass?}` | `201 {session}` and the new session cookie, or `202 {approvalRequestId, existing, expiresAt}`; once the org approves, the same body again with `approvalRequestId` starts the session | §11.2–§11.6 |
| `GET /api/platform/audit?from&to&actor&action&resource&cursor&limit` | – | as the org audit, with `orgId` on each item | `platform.audit.read`, within the staff scope |

What the support and staff screens (T5.7, `public/js/platform/support-dialogs.js`, `support-page.js`,
`staff-page.js`) rely on beyond the rows above:
- `GET /api/platform/orgs/:id/members` (row above) gives the people the "View as…" dialog offers. Platform staff are
  left out by the server (`TARGET_IS_STAFF` if one is sent anyway); the UI also leaves out the caller.
- Enter sends `{orgId, mode: 'enter', reason, ticketRef?, minutes}` with `minutes` one of 15, 30, 60 (default), 120,
  240; View as sends `{orgId, mode: 'impersonate', targetUserId, reason, ticketRef?, minutes}` with 15, 30
  (default), 60, 120. Neither sends `write`: write access is asked for later from the banner. A `202` is read as
  waiting for the org's approval, either `{approvalRequestId, expiresAt?, existing}` or `{pending: {…}}`; the UI
  says so and does not reload. A `201` reloads the page at `#/home`.
- The sessions lists (platform and org side) carry `staffName` and, for View as, `targetName`. The org side never
  gets a staff member's email: a person with no display name reads "Support staff" / "A member". End (own session, or `platform.orgs.manage`) sends `{}`.
- Staff: each item is read as `{userId, email, displayName?, roleKey, roleName?, orgScope: 'all'|'list', orgs:
  [{orgId, name, includeChildren}], hasPasskey, hasTotp}`; `health` as `{superAdmins, ok, passkeysAvailable,
  warnings: [{code, have?}]}`. Remove is `DELETE` with the body `{reason}` (3–500).

---

## 13. UI

All of it uses the existing shell: `index.html` nav, `router.js` sections, `dialog.js`, `ui-kit.js`, `drawer.js`,
the existing icon set and theme. New sections are added to `SECTIONS` in `router.js`. The capabilities document
hides what is not allowed.

| Screen | Where | Contents |
|---|---|---|
| **Sign-in** | a separate full-page view rendered by `public/js/auth/` before the shell starts, when `/api/me` answers 401 | Email and password, "Use a passkey", "Forgot password"; then the 2FA step (code, passkey, recovery code); the setup page (§11.1) and invitation acceptance reuse it. No nav shown. |
| **Account** | `#/account` (avatar menu at the top right of the nav) | Profile; password; 2FA (TOTP QR via `qr-draw.js`, recovery codes, passkeys list); sessions and devices; "sign out everywhere"; my orgs. |
| **Org switcher** | at the top of the nav, above Home | The current org's name and plan badge; a list of my orgs (integrators see their customers as a sub-list); "Shared with me". Switching calls `PUT /api/me/active-org`, reloads the capabilities and resets Live, Recordings and Settings state. |
| **Members** | `#/settings/members` | Table: name, email, role (inline select limited to roles ≤ mine), groups, 2FA status, last active; Invite (email, role, groups); pending invitations (resend, revoke). Overflow-safe: actions in a `…` menu on narrow screens (the button-overflow issue the user just reported is the reason for a menu, not a row of buttons). |
| **Roles editor** | `#/settings/roles` | The list of built-in (read-only, "Copy") and custom roles. The editor groups permissions by category (Live, Recordings, Recorders, Settings, Sharing, Administration). Each permission is a switch; ones the plan lacks are shown disabled with "Not in your plan"; the ones I don't hold can't be granted (disabled, "You don't have this yourself"). |
| **Grants and sharing** | a "Share" button on a recorder, a camera, a site, a view; plus `#/settings/sharing` | "Share 'Front gate'": who (member, group, email of another account, another org), what (role or preset: Live only, Live and recordings…), when (always / from–to / weekly schedule grid), from where (IP list), how far back recordings may go. The list of everyone with access, inherited ones marked "from site Main". Guest-links tab: create, copy, revoke, uses. |
| **Groups** | `#/settings/groups` | Name, members (picker), grants of the group. |
| **Org settings and security** | `#/settings/organisation` | Name; sites (with time zones); require 2FA; idle timeout; IP allowlist; "support access needs our approval"; support sessions (live and past, end); approval requests; API keys; usage against limits. |
| **Audit viewer** | `#/settings/audit` | Filter by time, person, action, resource; rows expand to their details; staff rows marked "Platform support"; CSV export where entitled. |
| **Platform console** | `#/platform` (nav entry only for staff) | §11.7: orgs and the integrator tree, feature matrix, per-org overrides with the effective value and its source, kill switches (passkey step-up), staff, support sessions, the platform audit, diagnostics. |
| **Plans and features editor** | `#/platform/features` | Rows = feature keys grouped by category; columns = plans; each cell a switch (or a number for limits); "unsaved changes" bar; diff and reason before saving. An org's page shows the same keys with plan value, override (editable, with reason and expiry) and the effective result. |
| **Support banner** | fixed at the top of every page while a support session or impersonation is on | Org (and target user), read-only or write, time left, "Request write access", "Leave". A distinct colour that works in both themes. Not dismissible. |
| **Guest view** | `#/guest` | Only what the share link allows: one camera or view live, or one clip, with no nav. Expiry shown. |
| **Re-auth dialog** | a modal used by `api.js` on `STEP_UP_REQUIRED` | Password + code, or passkey. |

Empty and denied states are explicit:
- "You don't have access to recordings on this camera. Ask an admin of Acme.";
- "Tours are not in your plan." (with the source of `featureWhyOff`);
- "This camera is shared with you until 18:00."

---

## 14. Testing strategy

### 14.1 Tiers

| Tier | Database | Runs | What |
|---|---|---|---|
| Unit | none | `npm test` (every commit) | `can()` (table-driven, hundreds of cases), entitlements, schedule maths with time zones and DST-free zones, PHC encoding, argon2 KAT, envelope crypto, token helpers, zod schemas, capability-document building, `caps.js` |
| Integration | **PGlite** in-process | `npm test` | migrations, RLS, repositories (JSON vs Postgres contract suite), identity flows, management API over a real `createApp` with PGlite, the cross-tenant leak suite, the media proxy with a fake go2rtc |
| Integration on real Postgres | `postgres:18-alpine` in Docker, `NVR_TEST_DB_URL` | `npm run test:pg` (before each deploy; CI later) | the same integration files, plus concurrency tests PGlite can't do (two connections: limit races, `skip locked` outbox, advisory locks, invitation-accept races) |
| End-to-end | Docker Postgres + the app + Playwright | `npm run test:e2e` (before each deploy) | sign-in with TOTP, invite and accept, role change hides buttons, share a camera with a schedule, guest link, enter org with the banner, impersonation read-only |

The test network guard (`test/helpers/network-guard.js`) blocks recorder ports only. PGlite needs no network at
all. A local Postgres on 5432 isn't blocked, and doesn't need to be.

### 14.2 The PGlite spike (done for this design)

The spike is in `C:\Users\arsla\AppData\Local\Temp\claude\s\247695463770\scratchpad\spike\rls.mjs` and
`spike2.mjs`. It used `@electric-sql/pglite` 0.6.4, which reports `PostgreSQL 19.0 (PGlite 0.6.4) on wasm32`.

| Check | Result |
|---|---|
| Default user | `postgres`, superuser (so the tests must `SET LOCAL ROLE`) |
| `CREATE ROLE … NOLOGIN`, schema ownership, `GRANT` | work |
| `ENABLE` + `FORCE ROW LEVEL SECURITY`, policies using `current_setting('app.org_ids', true)` | enforced for a non-superuser role switched with `SET LOCAL ROLE` inside `transaction()` |
| Org A sees only its rows; org B only its rows; an empty context sees nothing; an A+B context sees both | as expected |
| A inserts a row with B's `org_id` | refused: "new row violates row-level security policy" |
| A updates B's row | 0 rows affected |
| Context after the transaction | the role is back to `postgres`, the setting is empty |
| `nvr_app` tries `ALTER TABLE … DISABLE ROW LEVEL SECURITY` | refused: "must be owner of table" |
| Two statements in one parameterised query (`reset role; select 1`) | refused: "cannot insert multiple commands into a prepared statement" |
| A `BYPASSRLS` role (`nvr_system`) | sees every row, as on a server |
| `uuidv7()` | available |
| `citext` | available as `@electric-sql/pglite/contrib/citext` (also: `pgcrypto`, `btree_gist`, `ltree`, `pg_trgm`, `uuid_ossp` as contrib imports) |
| Speed | create + schema + 15 checks: 1.4 s for the whole script |

**The DDL of §3 itself was executed** in PGlite
(`C:\Users\arsla\AppData\Local\Temp\claude\s\247695463770\scratchpad\spike\ddl.mjs`, in migration order).
It creates 47 tables with no error. Then, under `nvr_app`:
- a membership insert bumps only that org's `policy_version` (1 → 2; the other org stays at 1);
- an Acme context sees one site of two, only the `acme` org row, and only users who share an org;
- a read-only context (no write org) cannot insert;
- `password_credentials` is refused;
- `UPDATE audit_events` is refused ("permission denied").

The check constraint `is_builtin = (org_id is null)` also caught a bad test row, as intended.

**Consequences:**
1. Tests open PGlite with `{ extensions: { citext } }`. They run the real migration files once per test **file**,
   then use `db.dumpDataDir()` / `loadDataDir` from a cached template (built once per run under the scratch
   folder) so each file starts in about 0.3 s.
2. The adapter `src/db/pglite-adapter.js` maps PGlite's `{rows, affectedRows}` and `transaction()` onto the small
   interface `src/db` exposes (`query`, `tx`). It is ~60 lines; `pg` gets the same.
3. **PGlite is one connection.** Transactions are serialised, so race tests need the Docker tier (§14.1).
4. **The version differs**: PGlite is PG 19, production 18. Rule: no PG 19-only syntax. The Docker tier runs on 18
   before each deploy, which catches any slip.
5. `@electric-sql/pglite` is a **dev** dependency only (about 10 MB of WASM); the production image does not
   contain it.

### 14.3 Fixtures

`test/fixtures/tenancy.js` builds, through the real services (not raw SQL), a world that every suite shares:

```
platform org "platform" (Internal) – staff: super@ (Super Admin), support@ (Support, scope list: [acme]),
                                      auditor@ (Auditor, all)
integrator "SecureCo" (Integrator) – owner: sec-owner@ ; child orgs:
    "Acme" (Business) – owner@acme, admin@acme, operator@acme, viewer@acme, guard@acme (grant on site Gate,
                         schedule 22:00–06:00), group "Managers"; sites Main, Gate; recorders A1 (Main, 4 cams),
                         A2 (Gate, 2 cams); views, tours, bookmarks, a clip, an evidence pack, a settings backup
    "Beta"  (Pro)      – owner@beta, viewer@beta; recorder B1; a camera of B1 granted to viewer@acme (cross-org),
                         with valid_until = now + 1 h
"Solo" (Free personal) – solo@ ; recorder S1
guest link on A1 cam 1 (live only, 1 day)
API key on Acme (scopes: recorders.read, live.view)
```

The clock is injectable (`ctx.now`) everywhere in `policy/` and `identity/`, so time-window tests don't sleep.

### 14.4 The cross-tenant leak suite

`test/tenancy-leak.test.js`. For **every route** the router knows (the test enumerates the route table, so a new
route is covered automatically) and every media path:
1. **Org isolation.** Call it as every principal of org Acme with ids from Beta and Solo (recorders, cameras,
   clips, evidence, bookmarks, views, grants, members, invitations, share links, API keys, audit). Expect `404`
   (never `403`: no existence leak), never a `2xx`, and no Beta or Solo id anywhere in any response body. The
   bodies are searched for every foreign uuid, `public_id` and name.
2. **List endpoints.** Called by viewer@acme, the lists contain only what that viewer may see. This is checked
   against `can()`, computed independently from the fixture's intended rights table (written by hand in the test,
   not derived from the code).
3. **Media.** WebSocket upgrades for B1's live and playback names, as acme users, are refused. A playback stream
   opened by session X is refused to session Y of the same user.
4. **Cross-org grant.** viewer@acme can watch B1's granted camera, but nothing else of Beta. After `valid_until`
   (clock moved) → `404`; an open socket is closed within one tick.
5. **Guard schedule.** guard@acme at 21:59 → `403 OUTSIDE_SCHEDULE`; at 22:00 → allowed; at 06:00 → refused.
6. **Support access.**
   - support@ can enter Acme, but not Beta or Solo.
   - Read-only: a write gives `403 SUPPORT_READ_ONLY`.
   - Audit rows appear in both the Acme log and the platform log.
   - With approval required: entry gives `202` until it is approved.
7. **Integrator.** sec-owner@ sees the child orgs' fleet summary; it can enter children only through
   `customers.manage`, and never sees Solo.
8. **API key and guest link.** Only their scopes or their resource.
9. **RLS backstop.** For each tenant table, `db.tenant({orgIds:[acme]})` + `select *` returns no Beta rows. This
   also covers future tables, because the test lists the tables from the catalogue.

A **meta-test** fails when a route has no `access` declaration, or when a `filter: true` route never calls
`ctx.can` (`ctx.can` is instrumented in tests to count calls).

### 14.5 Security tests (ASVS-driven)

- Timing: sign-in for an unknown vs a known email is within ±15 % (median of 20).
- Session fixation: the id changes after sign-in, 2FA and support entry.
- Expiry: idle and absolute expiry; `security_version` bump ends other sessions.
- Throttling: lockout backoff, per-IP and per-email limits.
- TOTP replay: the same code twice is refused.
- WebAuthn: wrong origin, wrong RP ID and a reused challenge are each refused (using SimpleWebAuthn's own test
  vectors where they exist, or recorded responses from a virtual authenticator in the e2e tier).
- No secrets in logs: run the identity suite with the logger captured, and assert no password, token, TOTP
  secret, cookie or reset link appears (a regex for our token formats plus the known fixture passwords).
- Audit integrity: `nvr_app` UPDATE or DELETE on `audit_events` fails.

---

## 15. Rollout, VM deployment and rollback

### 15.1 Principles

- The app is releasable after **every milestone** (the task list's M0–M7).
- JSON mode remains the default until the VM is switched with one environment change.
- The VM changes only with approval, are recorded in `investigation/vm-footprint.md` (§9 change log), and are
  reversible.
- Caddy Basic Auth stays on until app sign-in has been proven on the VM: a staged soak of at least 3 days, with
  the leak suite green on the deployed build.

### 15.2 Steps on the VM

| Step | Milestone | What | Reversible by |
|---|---|---|---|
| 1 | M1 | Add a `postgres` service to `/opt/nvr-platform/compose.yaml`: `postgres:18-alpine` pinned by digest, volume `nvr-postgres-data`, **no published port**, network `nvr-platform` only, `mem_limit: 1g`, `shm_size: 256m`, `read_only` with tmpfs `/var/run/postgresql`, `cap_drop: [ALL]` + `CHOWN`, `SETUID`, `SETGID`, `DAC_OVERRIDE` (the entrypoint needs them), healthcheck `pg_isready`. 8 GB RAM leaves ample room. | `docker compose stop postgres`; remove the service |
| 2 | M1 | Secrets in `/opt/nvr-platform/secrets/` (root 600): `pg_superuser`, `pg_owner`, `pg_app`, `pg_system` passwords; `nvr_master_key` (32 random bytes, base64, from `openssl rand -base64 32` on the VM, never leaving it except in the encrypted backup); `db_app_url`, `db_system_url`, `db_migrate_url`; `proxy_secret`. Mounted as Docker secrets. | delete the files |
| 3 | M1 | `deploy/postgres/init.sql` (roles, database) runs at first start of the volume. | – |
| 4 | M1 | Back up `nvr-viewer-data` (§6 of the footprint doc). Stop `nvr-viewer`. `npm run migrate`, then `npm run migrate:json -- --data /data` in a one-off container of the new image. Check the counts. Set `NVR_APP_STORAGE=postgres` and start. Check recorders, live, playback, views and tours on the real recorders. | set `NVR_APP_STORAGE=json` and restart: the JSON files are untouched (only the marker file is new). Data written in Postgres mode meanwhile is lost in that case; the window is kept short (§15.4). |
| 5 | M1 | **Backups:** a nightly `pg_dump -Fc` by a small `postgres-backup` service (the same image, a cron loop) into the volume `nvr-backups`, kept 14 days; plus the weekly copy off the box described in the footprint doc. The master key is backed up **separately** from the dumps (a dump without the key can't decrypt recorder secrets; that is intended). Restore is tested once on the PC before M2. | – |
| 6 | M2 | Set `NVR_APP_PUBLIC_URL`, `NVR_APP_TRUST_PROXY=1`, the proxy secret; Caddy adds `header_up X-Nvr-Proxy-Secret {file./run/secrets/proxy_secret}` (or via an env placeholder). Run `scripts/bootstrap.js` for the first super admin. Set `NVR_APP_AUTH=required`. **Caddy Basic Auth stays.** | `NVR_APP_AUTH=off` |
| 7 | M3 | Soak: the users sign in through both layers for at least 3 days; check the audit log; run the leak suite against the deployed image (from the PC, against a staging copy, not the real recorders). | – |
| 8 | after M3 | **Remove Basic Auth** from the Caddyfile (keep the old file as `Caddyfile.bak-<UTC>`); `docker compose restart caddy`. Check: `/nvr/` without a session shows the sign-in page; the API gives 401. | restore `Caddyfile.bak-*` and restart Caddy |
| 9 | M5 | Once the domain exists: passkeys for both super admins (break-glass prerequisite). | – |

### 15.3 What the app checks at startup in Postgres mode

- The schema version matches the shipped migrations.
- The master key file exists and unwraps the platform org's key.
- `nvr_app` really is non-superuser, non-owner, non-BYPASSRLS (it queries `pg_roles`; it refuses to start
  otherwise).
- With `NVR_APP_AUTH=required`, `NVR_APP_PUBLIC_URL` is set, and the proxy secret is set when the server listens
  beyond loopback.

### 15.4 Rollback

- **App code:** the image tag scheme from the footprint doc (`nvr-viewer:vm-<previous>`). Migrations are
  **additive only** within a milestone (new tables, columns and indexes). A column is dropped only one milestone
  after the code stopped using it, so the previous image always runs on the newer schema.
- **Postgres → JSON:** possible until M2, as in step 4. From M2 on (users exist only in Postgres) the way back is
  `NVR_APP_AUTH=off` while staying on Postgres.
- **Data:** restore the latest `pg_dump` into a fresh volume. Point-in-time recovery (WAL archiving) is not
  planned for this VM; it comes with a managed database (RDS) in Phase 4.

---

## 16. Risks and open questions

### 16.1 Risks and how the design handles them

| Risk | Handling |
|---|---|
| A route added later without a check | The router refuses routes without `access`; the meta-test; the leak suite enumerates routes. |
| A query without `org_id` | RLS forced; composite FKs; the RLS backstop test. |
| `db.system()` used casually | A fixed list of reasons; a source-grep test that allows only the listed modules. |
| Stale permissions on open video | 30 s re-validation and `until` leases on sockets. |
| Cache incoherence with several processes later | Versions are checked against the database on every request; there is no pub/sub dependency. |
| Hash-flood DoS on sign-in | Argon2 concurrency semaphore; per-IP throttle; Caddy rate limits later. |
| Losing the master key | It is backed up separately, with a written restore drill; without it, recorder passwords must be re-entered (the data remains). |
| Audio cannot be filtered per user yet | `live.audio` is a UI lock until per-user stream variants exist (go2rtc stream `#noaudio` variant: a separate small task, listed). |
| PGlite vs Postgres 18 drift | The Docker tier before each deploy. |
| The 32-bit `public_id` | Collision retry; the uuid stays the real key; widening `public_id` later needs a stream-name format change (`nvr_` + 8 hex is in `STREAM_NAME_RE`), noted for Phase 4. |

### 16.2 Open questions for the user

1. **Q1: Domain name (blocking passkeys and break-glass).** WebAuthn does not work on a bare IP address. Which domain,
   and by when? Until then: TOTP only, and break-glass is "2 super admins with TOTP" (weaker).
2. **Q2: Where today's recorders live:** this design puts them into the platform org ("our own organisation").
   Alternatively: a separate customer org "Our company" under the platform. Recommendation: the platform org.
3. **Q3: Sign-up:** open self-service sign-up at launch, or invitation-only (we create orgs) at first?
   Recommendation: invitation-only until billing exists.
4. **Q4: Plan defaults:** the plan names (Free, Pro, Business, Integrator, Enterprise) and the switch and limit values
   in §6.2 are placeholders. Confirm, or give the real tiers.
5. **Q5: Integrator limits:** per customer org (this design), or a pooled total across all of an integrator's
   customers? Recommendation: per customer now, pooled later if sales asks.

### 16.3 Answers (user, 2026-12-22)

- **Q2:** today's recorders, views, tours, bookmarks, clips, evidence, settings backups and alert settings migrate into a
  **new separate customer org named "MoreYeahs"**, not into the platform org.
  - It is a top-level org (no parent).
  - The platform org stays for staff, plans and the AI lab only.
  - Platform staff reach MoreYeahs through staff access (§11) like any other org.
  - The M1 migration script (§5) creates MoreYeahs and gives its Owner role to the first super admin's user account, so the same person can work in it directly.
  - The recorders' `public_id`s, stream names and deep links stay unchanged.
- **Q3:** **invitation-only.** No self-service sign-up. Platform staff create orgs and invite their first owner; org admins invite members.
- **Q5:** **per-customer limits.** Each org's limits apply to that org alone; an integrator's own limits do not pool its customers.
- **Q1 (domain):** not decided yet. Until there is one: TOTP only, passkeys and passkey break-glass deferred.
- **Q4 (plans):** the §6.2 values stay as placeholders; every switch stays editable per org.

### 16.4 Decisions on the policy engine (user, 2026-12-22)

- **Billing and the Read-only auditor can enter an org, read-only only** (§7.3, §11.2). Both roles hold
  `platform.orgs.enter`; their enter sessions are always masked with `SUPPORT_READ_ONLY`.
- **Sleeping grants give their holder the real reason** (§8.2): `OUTSIDE_VALIDITY`, `OUTSIDE_SCHEDULE` or
  `IP_NOT_ALLOWED` instead of `NOT_FOUND`, chosen in that documented order; no grant at all is still `NOT_FOUND`.
- **Five more `requires` links** (§6.2): `audit.export` → `audit.log`; `sharing.schedules` and `sharing.crossOrg`
  → `sharing.grants`; `recordings.evidence` → `recordings.export`; `live.customLayouts` → `live.views`.
- **Dependent switches turn on together** (§6.5): turning one on turns on what it needs, turning one off turns off
  what needs it, the UI is told first, and a blocked dependency refuses the whole change.
- **The internal plan turns on `customers.manage`** (via `integrator.customers`, with no customer-org limit);
  `support.approve` stays off for the platform org; `ai.lab` / `lab.use` follow `NVR_APP_LAB` (§6.2, §9.2).

Also recorded from the M0 build (the code is safer than or more precise than the first draft):
1. The feature layer is checked only after "does this principal hold anything here", so someone with no rights at
   a resource gets `NOT_FOUND`, not the org's plan (§8.2).
2. A support session gives rights only in its own org (`support.orgId`) while it lasts, and only while the staff
   member still holds `platform.orgs.enter` (or `platform.impersonate`) and is in scope (§8.1, §8.2).
3. API keys and guest links never use a sensitive permission (`PERMISSION_DENIED`: they can't step up); they also
   need `api.keys` or `sharing.guestLinks` on, and a link carries at most four permissions (§8.2).
4. `platformCan` needs the permission in both the staff record and its built-in role; an org outside a staff
   member's scope is `NOT_FOUND` (§8.3).
5. Unreadable dates, schedules and IP entries fail closed; an empty IP list allows nowhere (§6.1, §8.2).
6. Schedules and IP lists keep applying after the org loses the feature that set them (§8.2).
7. "View as" checks the org and grant IP lists against the staff member's address; "enter" is exempt (§8.2).
8. Shapes: the `platformOnly` entitlement source; a limit that is off is 0; platform permissions at level `org`;
   `playbackTo` on guest-link decisions; `LIMIT_REACHED` is 409 and `STEP_UP_REQUIRED` 401 (§6.1, §7.2, §8.1).

Decided after the independent review of `src/policy` (2026-12-22; §8.2, §8.3):
- **A platform permission through `can()` respects the staff scope and the resource**, and is judged before any
  org status check, so staff can restore a suspended org.
- **Only `status = 'active'` lets an org's own people act**; staff in scope still can.
- **Support needs the role as well as the record**: enter and impersonation need the permission in both; a write
  also needs the elevation permission in both, checked on every request.
- **Support writes in "enter" mode only** (user, 2026-12-22). A dedicated permission, `platform.orgs.enter.write`,
  held by Support, Platform Admin and Super Admin, elevates an enter session (step-up and a reason). Billing and
  the auditor never hold it (`enterReadOnly` stays). `platform.impersonate.write` is Super Admin only, so Support
  never writes while impersonating.
- **Outside the org IP list, one answer**: `IP_NOT_ALLOWED` before the resource lookup (staff entering exempt).
- **All rights asleep**: the sleeping reason or `NOT_FOUND`, before the feature layer. **Expired > 30 days**: gone.
- **Grants need their sharing feature**; **share links** resolve to a camera and carry only their kind's
  permissions; **API keys** never hold management or sensitive permissions (`siteIds: []` = the whole org).
- **Bad numbers fail closed**: a non-finite or negative limit or cap is 0; a future sign-in time is not fresh.
- **`planToggle` needs a ceiling** and repairs switches already on without what they need (reason `repair`).

Decided later the same day (user, 2026-12-22):
- **Customer orgs created from the platform org are top-level orgs.** The org depth rule (§3.4,
  `check_org_parent`) stays as it is: only a top-level integrator has children. Staff already reach every org
  through §11, so `customers.manage` in the platform org covers creating and managing top-level customer orgs; the
  platform org is never their parent.

### 16.5 Recorder transfer between orgs (T7.7): built, and what is pending

**Built (the data part).** `src/repos/recorder-transfer.js` moves a recorder to a site of another org in one
system transaction (`platform-console`):
- It moves the recorder with its cameras, bookmarks, clips, evidence packs, settings backups and live-alert settings.
- Its login and its settings backups are re-encrypted with the new org's key, read back, and checked unchanged inside the transaction (`STALE` otherwise).
- The old org's grants on the recorder and its cameras are removed, and so are its guest links to them, their clips and packs.
- The old org's views (shared and personal) lose those tiles, and its tours those steps; a tour left with no steps is removed. Views are not moved, because one view can mix recorders.
- `limit.recorders` is checked in the target org. The stored bytes move with the clips and packs. Both orgs get a `recorder.transfer` audit row.
- Who may: `recorders.manage` on the recorder in the source org, plus `recorders.manage` on the target site or, for platform staff, `platform.orgs.manage` on the target org.
- **Decision 2026-12-22:** someone holding `customers.manage` in the source org (as an active member, not through a grant) may put it in any site of an active customer org, without being a member there. They can already enter a customer with write access and add recorders, so this gives no new power. The plan feature, the step-up, the target's `limit.recorders` and the audit rows still apply. A suspended customer is refused.
- **Tightened after the second security check (part 7):** never from a support session of any kind (only as oneself); never into a suspended or deleting org, staff included; staff count only for orgs their scope covers (checked before the step-up, so an org they don't look after is "not found") and only with a second factor, and the targets list filters by that scope in SQL before its 200-org cap; the target org's own require-2FA holds (the list leaves it out, the move is 403 `MFA_SETUP_REQUIRED`); and inside the move's transaction the recorder's site and the target org's status and parent must still be what the move was allowed for (`STALE` otherwise).

**The screen (part 6).** Sites → a recorder → **Hand over…** (shown with `recorders.manage` on it and either
`integrator.transfer` in the plan or `platform.orgs.manage`; Postgres mode only). The choices come from
`GET /api/nvrs/:id/transfer-targets`, added for this screen: the site list answers only for the org a request acts
in, so another org's sites had no route. The dialog says what goes and what the organisation loses, and asks for a
tick before it moves. Staff signed in with a password alone are now asked to confirm it's them (`STEP_UP_REQUIRED`)
instead of being told the target is not their customer.

**Pending, waiting for the user's go-ahead:** issued device IDs, per-recorder ISUP keys and QR setup (Phase 3).
These touch the ISUP gateway and real recorders. Until then a moved ISUP or Auto Connect recorder keeps the
device ID and key it had.
