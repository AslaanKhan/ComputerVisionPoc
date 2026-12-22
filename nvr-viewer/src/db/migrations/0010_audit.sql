-- 0010: the audit log (spec §3.12). Rows are never changed; nvr_system deletes old ones (retention job).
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
grant select, insert on app.audit_events to nvr_app;              --! no update or delete for nvr_app
grant select, insert, delete on app.audit_events to nvr_system;   -- delete: the retention job only
create function app.audit_immutable() returns trigger language plpgsql as $$
begin raise exception 'audit events cannot be changed'; end $$;
create trigger audit_no_update before update on app.audit_events
  for each row execute function app.audit_immutable();
