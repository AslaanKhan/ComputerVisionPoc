-- 0005: roles, role permissions, memberships, the users_read policy, groups and invitations (spec §3.8).
create table app.roles (
  id          uuid primary key default uuidv7(),
  org_id      uuid references app.orgs(id),  -- null: a built-in template, visible to every org
  key         text check (key ~ '^[a-z][a-z0-9_]{1,30}$'),  -- built-ins: owner, admin, operator, ...
  name        text not null check (length(name) between 1 and 60),
  description text not null default '',
  scope       text not null check (scope in ('org', 'platform')),
  is_builtin  boolean not null default false,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique nulls not distinct (org_id, name),
  check (is_builtin = (org_id is null)),
  check (org_id is null or scope = 'org')       -- a custom role is always an org role
);
-- The catalogue sync finds built-in roles by key.
create unique index roles_builtin_key on app.roles (key) where org_id is null;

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

-- A role never moves between orgs or between built-in and custom (role_permissions copies org_id).
create function app.check_role_fixed() returns trigger language plpgsql as $$
begin
  if new.org_id is distinct from old.org_id or new.is_builtin <> old.is_builtin or new.scope <> old.scope then
    raise exception 'a role cannot change its org, scope or built-in flag' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger roles_fixed before update of org_id, is_builtin, scope on app.roles
  for each row execute function app.check_role_fixed();

--! role_permissions.org_id is the role's org; a custom role holds only scope 'org' permissions. It holds
--! only permissions whose feature the org is entitled to; the service checks that (entitlements are
--! computed, not stored).
create function app.check_role_permission() returns trigger language plpgsql as $$
declare
  r app.roles%rowtype;
begin
  select * into r from app.roles where id = new.role_id;
  if not found then
    raise exception 'role % does not exist', new.role_id using errcode = 'foreign_key_violation';
  end if;
  if new.org_id is distinct from r.org_id then
    raise exception 'role_permissions.org_id must be the role''s org' using errcode = 'check_violation';
  end if;
  if r.org_id is not null and (select p.scope from app.permissions p where p.key = new.permission) <> 'org' then
    raise exception 'a custom role holds only org permissions' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger role_permissions_check before insert or update on app.role_permissions
  for each row execute function app.check_role_permission();

--! A role given in an org (membership, grant, invitation) is an org-scope role: a built-in, or the org's own.
create function app.check_org_role() returns trigger language plpgsql as $$
begin
  if not exists (select 1 from app.roles r where r.id = new.role_id and r.scope = 'org'
                  and (r.org_id is null or r.org_id = new.org_id)) then
    raise exception 'the role must be a built-in org role or a role of the same org' using errcode = 'check_violation';
  end if;
  return new;
end $$;

create table app.memberships (
  org_id     uuid not null references app.orgs(id),
  user_id    uuid not null references app.users(id) on delete cascade,
  role_id    uuid not null references app.roles(id),
  status     text not null default 'active' check (status in ('active', 'suspended')),
  invited_by uuid,
  joined_at  timestamptz not null default now(),
  primary key (org_id, user_id)
);
create index memberships_user on app.memberships (user_id);
select app.tenant_rls('app.memberships');
select app.policy_bump_triggers('app.memberships');
create trigger memberships_role before insert or update of role_id, org_id on app.memberships
  for each row execute function app.check_org_role();

--! Every org always has at least one active Owner (deferred constraint trigger). Checked when an active
--! Owner membership is removed, demoted or suspended; skipped when the org itself is gone (org deletion).
create function app.check_last_owner() returns trigger language plpgsql as $$
begin
  if old.status <> 'active' or not exists (
       select 1 from app.roles r where r.id = old.role_id and r.key = 'owner' and r.org_id is null) then
    return null;
  end if;
  if not exists (select 1 from app.orgs o where o.id = old.org_id) then
    return null;
  end if;
  if exists (select 1 from app.memberships m join app.roles r on r.id = m.role_id
              where m.org_id = old.org_id and m.status = 'active' and r.key = 'owner' and r.org_id is null) then
    return null;
  end if;
  raise exception 'an organisation must keep at least one active Owner' using errcode = 'check_violation';
end $$;
create constraint trigger memberships_last_owner after update or delete on app.memberships
  deferrable initially deferred for each row execute function app.check_last_owner();

-- You see yourself (0004), and the people who share a visible org with you.
create policy users_read on app.users for select using (
  id = app.ctx_user()
  or exists (select 1 from app.memberships m where m.user_id = users.id and app.org_visible(m.org_id)));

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
create trigger invitations_role before insert or update of role_id, org_id on app.invitations
  for each row execute function app.check_org_role();
