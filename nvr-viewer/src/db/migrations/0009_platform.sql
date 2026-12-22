-- 0009: approval requests, platform staff and support sessions (spec §3.9).
-- approval_requests comes first so a support session can point at the approval it used.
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
  created_at    timestamptz not null default now(),
  unique (org_id, id)
);
create index approval_requests_org on app.approval_requests (org_id, created_at desc);
select app.tenant_rls('app.approval_requests');

-- platform_staff and platform_staff_orgs: nvr_system only (no RLS: nvr_app has no privilege on them).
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
grant select, insert, update, delete on app.platform_staff, app.platform_staff_orgs to nvr_system;

--! A staff member's role is a built-in platform role.
create function app.check_platform_role() returns trigger language plpgsql as $$
begin
  if not exists (select 1 from app.roles r where r.id = new.platform_role_id and r.scope = 'platform'
                  and r.org_id is null) then
    raise exception 'platform staff hold a built-in platform role' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger platform_staff_role before insert or update of platform_role_id on app.platform_staff
  for each row execute function app.check_platform_role();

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
  check (expires_at <= started_at + interval '8 hours'),
  foreign key (org_id, approval_request_id) references app.approval_requests (org_id, id)
);
create index support_sessions_org on app.support_sessions (org_id, started_at desc);
alter table app.support_sessions enable row level security;
alter table app.support_sessions force row level security;
create policy ss_read   on app.support_sessions for select using (app.org_visible(org_id));
create policy ss_revoke on app.support_sessions for update using (org_id = app.ctx_write_org())
  with check (org_id = app.ctx_write_org());
grant select, update (ended_at, ended_reason) on app.support_sessions to nvr_app;  -- the org can end one
grant select, insert, update on app.support_sessions to nvr_system;
