-- 0001: extensions, schema, the tenant-context helpers and the RLS / policy-version helpers (spec §3.2).
-- The migration runner creates schema app itself (it keeps app.schema_migrations there), hence "if not exists".
-- In production deploy/postgres/init.sql creates citext as the superuser first, so this line is a no-op there.
create extension if not exists citext;
create schema if not exists app;
grant usage on schema app to nvr_app, nvr_system;

-- The tenant context, set per transaction with set_config(..., true) by src/db/tx.js (§4.2).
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

-- Bumps orgs.policy_version whenever something that changes access changes. Statement-level triggers with
-- transition tables, so a bulk change costs one UPDATE. SECURITY DEFINER (runs as nvr_owner, the owner of
-- app.orgs): nvr_app has no UPDATE on policy_version. orgs has FORCE RLS, so 0003 gives nvr_owner its own
-- policy on orgs; without it the bump would silently miss every org outside the caller's write org.
create function app.bump_policy_version() returns trigger language plpgsql security definer
  set search_path = app, pg_temp as $$
begin
  update app.orgs set policy_version = policy_version + 1
   where id in (select org_id from changed_rows);
  return null;
end $$;

-- The UPDATE variant: an update may move a row between orgs, so both the old and the new org are bumped.
create function app.bump_policy_version_both() returns trigger language plpgsql security definer
  set search_path = app, pg_temp as $$
begin
  update app.orgs set policy_version = policy_version + 1
   where id in (select org_id from old_rows union select org_id from new_rows);
  return null;
end $$;

-- Creates the three bump triggers on a table that has an org_id column.
create function app.policy_bump_triggers(t regclass) returns void language plpgsql as $$
begin
  execute format('create trigger policy_bump_insert after insert on %s referencing new table as changed_rows
                  for each statement execute function app.bump_policy_version()', t);
  execute format('create trigger policy_bump_delete after delete on %s referencing old table as changed_rows
                  for each statement execute function app.bump_policy_version()', t);
  execute format('create trigger policy_bump_update after update on %s
                  referencing old table as old_rows new table as new_rows
                  for each statement execute function app.bump_policy_version_both()', t);
end $$;

-- Only migrations (nvr_owner) build tables; nobody else needs these two.
revoke execute on function app.tenant_rls(regclass), app.policy_bump_triggers(regclass) from public;
