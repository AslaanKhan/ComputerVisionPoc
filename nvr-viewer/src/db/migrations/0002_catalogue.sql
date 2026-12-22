-- 0002: the feature catalogue, plans, kill switches, the platform version and the permission catalogue
-- (spec §3.3, §3.8). Global tables, not tenant data. Seeded from code by the startup sync (T1.5).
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
insert into app.platform_state (id) values (true);

create table app.permissions (      -- seeded from src/policy/permissions.js (§7)
  key            text primary key,
  scope          text not null check (scope in ('org', 'platform')),
  feature_key    text references app.features(key),  -- the feature it needs (null: a management action)
  resource_level text not null check (resource_level in ('org', 'site', 'recorder', 'camera')),
  is_write       boolean not null,                   -- refused in read-only support sessions
  is_sensitive   boolean not null default false,     -- needs a fresh sign-in (step-up)
  description    text not null
);

grant select on app.features, app.plans, app.plan_features, app.platform_switches, app.platform_state,
  app.permissions to nvr_app;
grant select, insert, update, delete on app.features, app.plans, app.plan_features, app.platform_switches,
  app.platform_state, app.permissions to nvr_system;
