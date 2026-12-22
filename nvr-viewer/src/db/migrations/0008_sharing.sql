-- 0008: guest share links and API keys (spec §3.8).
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
  revoked_at    timestamptz,
  -- The link names exactly the one resource of its type, and that resource is in the link's org: a link
  -- served through db.system('share-link') must never reach another org's camera, view, clip or pack.
  check (num_nonnulls(camera_id, view_id, clip_id, evidence_id) = 1),
  check ((resource_type = 'camera')   = (camera_id   is not null)),
  check ((resource_type = 'view')     = (view_id     is not null)),
  check ((resource_type = 'clip')     = (clip_id     is not null)),
  check ((resource_type = 'evidence') = (evidence_id is not null)),
  check (valid_until > valid_from),
  check (playback_to is null or playback_from is null or playback_to > playback_from),
  foreign key (org_id, camera_id)   references app.cameras (org_id, id) on delete cascade,
  foreign key (org_id, view_id)     references app.views (org_id, id) on delete cascade,
  foreign key (org_id, clip_id)     references app.clips (org_id, id) on delete cascade,
  foreign key (org_id, evidence_id) references app.evidence_packs (org_id, id) on delete cascade
);
create index share_links_org on app.share_links (org_id) where revoked_at is null;
select app.tenant_rls('app.share_links');

create table app.api_keys (
  id           uuid primary key default uuidv7(),
  org_id       uuid not null references app.orgs(id),
  name         text not null check (length(name) between 1 and 60),
  prefix       text not null unique,      -- 8 base32 characters, shown in lists ("nvrk_ab12cd34_...")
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
create index api_keys_org on app.api_keys (org_id) where revoked_at is null;
select app.tenant_rls('app.api_keys');
