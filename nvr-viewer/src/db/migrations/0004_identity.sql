-- 0004: users, credentials, sessions, challenges, tokens, throttling, rate limits and the email outbox
-- (spec §3.6, §3.7). Users are global identities, not tenant rows.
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
-- You always see yourself. users_read (the people who share a visible org with you) is created in
-- 0005_access.sql, after app.memberships exists.
create policy users_read_self on app.users for select using (id = app.ctx_user());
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
create index recovery_codes_user on app.recovery_codes (user_id);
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
create index webauthn_credentials_user on app.webauthn_credentials (user_id);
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
-- token_hash is left out of the column grant: the device list never needs it.
grant select (id, kind, user_id, active_org_id, amr, auth_at, created_at, last_seen_at, idle_expires_at,
  absolute_expires_at, revoked_at, revoked_reason, ip, user_agent, support_session_id),
  update (revoked_at, revoked_reason) on app.sessions to nvr_app;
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
create index email_outbox_due on app.email_outbox (next_attempt_at) where status in ('pending', 'sending');
-- auth_challenges, email_tokens, login_throttle, rate_limits, email_outbox: nvr_system only (no grant to nvr_app).
grant select, insert, update, delete on app.auth_challenges, app.email_tokens, app.login_throttle,
  app.rate_limits, app.email_outbox to nvr_system;
