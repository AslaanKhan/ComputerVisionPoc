-- 0006: recorders and cameras (spec §3.5), then grants, which point at both (§3.8).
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

-- updated_at is strictly increasing per row, even for two updates in one transaction (now() is fixed).
create function app.touch_updated_at() returns trigger language plpgsql as $$
begin
  new.updated_at := greatest(clock_timestamp(), old.updated_at + interval '1 microsecond');
  return new;
end $$;
create trigger recorders_touch before update on app.recorders
  for each row execute function app.touch_updated_at();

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
create trigger grants_role before insert or update of role_id, org_id on app.grants
  for each row execute function app.check_org_role();
-- A membership's role acts as an implicit org-level grant; it is not copied into grants.
