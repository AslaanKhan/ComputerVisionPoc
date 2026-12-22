-- 0007: today's JSON data as tenant rows (spec §3.11): views, tours, list versions, bookmarks, clips,
-- evidence packs, settings changes and snapshots. The files themselves stay on the data volume.
create table app.views (
  id            uuid primary key default uuidv7(),
  org_id        uuid not null references app.orgs(id),
  slug          text not null check (slug ~ '^[a-z0-9-]{1,40}$'),  -- today's view id (deep links use it)
  name          text not null check (length(name) between 1 and 40),
  layout        int not null,
  shape         jsonb,                 -- a preset id string, or a drawn layout (views.js sanitizeShape)
  focus         boolean not null default false,
  tiles         jsonb not null,        -- [{"nvrId":"<public_id>","cameraNo":3} | null, ...] as today
  owner_user_id uuid references app.users(id) on delete cascade,  -- null: shared with the org
  position      int not null default 0,
  updated_by    uuid,
  updated_at    timestamptz not null default now(),
  unique (org_id, id),                 -- share links point here with (org_id, view_id)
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
  partial            boolean,
  recorder_name      text,
  bytes              bigint,
  created_by         uuid,
  created_at         timestamptz not null default now(),
  deleted_at         timestamptz,
  unique (org_id, id),                  -- share links point here with (org_id, clip_id)
  foreign key (org_id, recorder_id) references app.recorders (org_id, id) on delete set null (recorder_id)
);
create index clips_org on app.clips (org_id, created_at desc);
create table app.evidence_packs (       -- the zips stay in <data>/evidence
  id                  text primary key, -- 'ev_...' as today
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
  deleted_at          timestamptz,
  unique (org_id, id)                   -- share links point here with (org_id, evidence_id)
);
create index evidence_packs_org on app.evidence_packs (org_id, created_at desc);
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
create index settings_changes_recorder on app.settings_changes (recorder_id, created_at desc);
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
create index settings_snapshots_recorder on app.settings_snapshots (recorder_id, created_at desc);
select app.tenant_rls('app.views');      select app.tenant_rls('app.tours');
select app.tenant_rls('app.org_list_versions');
select app.tenant_rls('app.bookmarks');  select app.tenant_rls('app.clips');
select app.tenant_rls('app.evidence_packs');
select app.tenant_rls('app.settings_changes');
select app.tenant_rls('app.settings_snapshots');
--! Personal views and tours: an extra restrictive policy hides other people's personal rows.
create policy views_personal on app.views as restrictive for all
  using (owner_user_id is null or owner_user_id = app.ctx_user());
create policy tours_personal on app.tours as restrictive for all
  using (owner_user_id is null or owner_user_id = app.ctx_user());
