-- 0003: organisations (with the depth-2 rule), sites, org data keys, per-org overrides and usage
-- (spec §3.4, §3.9, §3.10).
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
--! There is exactly one platform org at most.
create unique index orgs_one_platform on app.orgs ((true)) where kind = 'platform';
create index orgs_parent on app.orgs (parent_org_id) where parent_org_id is not null;

--! Maximum depth 2: a parent is an integrator at the top; its children are personal or business orgs.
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

-- An integrator with customer orgs cannot change kind (its children would be left under a non-integrator).
create function app.check_org_children() returns trigger language plpgsql as $$
begin
  if old.kind = 'integrator' and new.kind <> 'integrator'
     and exists (select 1 from app.orgs c where c.parent_org_id = new.id) then
    raise exception 'org hierarchy: an integrator with customer orgs must stay an integrator'
      using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger orgs_children_check before update of kind on app.orgs
  for each row execute function app.check_org_children();

alter table app.orgs enable row level security;
alter table app.orgs force row level security;
create policy org_read  on app.orgs for select using (app.org_visible(id));
create policy org_write on app.orgs for update using (id = app.ctx_write_org()) with check (id = app.ctx_write_org());
-- The owner's own policy, for app.bump_policy_version() (SECURITY DEFINER as nvr_owner). It adds no power:
-- the owner of a table can switch its RLS off anyway, and nvr_owner only ever runs migrations.
create policy org_owner on app.orgs for all to nvr_owner using (true) with check (true);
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

-- Org data keys (§3.10). nvr_app has no access at all, so no RLS: only src/crypto reads them, as nvr_system.
create table app.org_keys (
  org_id      uuid not null references app.orgs(id) on delete cascade,
  version     int not null check (version > 0),
  wrapped_dek bytea not null,  -- AES-256-GCM(master key, DEK), AAD "nvr:dek:<org id>:v<version>"
  kek_id      text not null,   -- 'file:v1' now; 'kms:<key arn>' later
  created_at  timestamptz not null default now(),
  retired_at  timestamptz,
  primary key (org_id, version)
);
grant select, insert, update on app.org_keys to nvr_system;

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

create table app.usage_counters (  -- metered usage; counts of rows (recorders, members...) are queried, not stored
  org_id uuid not null references app.orgs(id) on delete cascade,
  metric text not null check (metric in ('export_minutes', 'storage_bytes', 'evidence_packs', 'emails')),
  period text not null check (period ~ '^(all|\d{4}-\d{2})$'),   -- 'all', or a month such as '2026-12'
  value  bigint not null default 0,
  primary key (org_id, metric, period)
);
select app.tenant_rls('app.usage_counters');
