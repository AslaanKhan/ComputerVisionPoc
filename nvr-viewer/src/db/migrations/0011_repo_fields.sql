-- 0011: what the Postgres repositories need (T1.7-T1.10), and policy-version bumps that fire exactly
-- when access can change: not on churn, and not missed for sites, cameras, cross-org grants, plans and
-- kill switches.

-- 1. recorders.updated_at versions cached sessions and streams by string equality, so it must not move on
--    certificate pins, waiting certificates or live-alert writes (an Auto Connect dial-in would restart
--    them). It moves only when the repository sets it (edits set updated_at = now()), and then by at
--    least a millisecond, because JS reads milliseconds only. Only app.recorders uses this function.
create or replace function app.touch_updated_at() returns trigger language plpgsql as $$
begin
  if new.updated_at is distinct from old.updated_at then
    new.updated_at := greatest(clock_timestamp(), old.updated_at + interval '1 millisecond');
  end if;
  return new;
end $$;

-- 2. Row-level bumps for updates that move a row between sites, recorders or orgs. Inserts and deletes
--    keep (or get) statement-level bumps. An upsert that changes nothing relevant bumps nothing: its
--    insert transition table is empty and the update trigger's WHEN clause is false.
create function app.bump_policy_version_row() returns trigger language plpgsql security definer
  set search_path = app, pg_temp as $$
begin
  update app.orgs set policy_version = policy_version + 1 where id in (old.org_id, new.org_id);
  return null;
end $$;

-- Recorders: bump on a site or org move only (not on pins, alerts, names or the updated_at stamp).
drop trigger policy_bump_update on app.recorders;
create trigger policy_bump_update after update of site_id, org_id on app.recorders
  for each row when (old.site_id is distinct from new.site_id or old.org_id is distinct from new.org_id)
  execute function app.bump_policy_version_row();

-- Sites: a new or deleted site changes the resource tree.
create trigger policy_bump_insert after insert on app.sites referencing new table as changed_rows
  for each statement execute function app.bump_policy_version();
create trigger policy_bump_delete after delete on app.sites referencing old table as changed_rows
  for each statement execute function app.bump_policy_version();
create trigger policy_bump_update after update of org_id on app.sites
  for each row when (old.org_id is distinct from new.org_id) execute function app.bump_policy_version_row();

-- Cameras: a newly listed camera must not stay NOT_FOUND in a cached snapshot. Name, presence and
-- last-seen churn from the camera sync do not bump.
create trigger policy_bump_insert after insert on app.cameras referencing new table as changed_rows
  for each statement execute function app.bump_policy_version();
create trigger policy_bump_delete after delete on app.cameras referencing old table as changed_rows
  for each statement execute function app.bump_policy_version();
create trigger policy_bump_update after update of recorder_id, org_id on app.cameras
  for each row when (old.recorder_id is distinct from new.recorder_id or old.org_id is distinct from new.org_id)
  execute function app.bump_policy_version_row();

-- 3. A cross-org grant (subject_type 'org') changes what the subject org's members can reach, so its
--    create, change and revoke bump the subject org as well as the resource org.
create function app.bump_policy_version_grants() returns trigger language plpgsql security definer
  set search_path = app, pg_temp as $$
begin
  update app.orgs set policy_version = policy_version + 1
   where id in (select org_id from changed_rows union select subject_org_id from changed_rows);
  return null;
end $$;
create function app.bump_policy_version_grants_both() returns trigger language plpgsql security definer
  set search_path = app, pg_temp as $$
begin
  update app.orgs set policy_version = policy_version + 1
   where id in (select org_id from old_rows union select subject_org_id from old_rows
                union select org_id from new_rows union select subject_org_id from new_rows);
  return null;
end $$;
drop trigger policy_bump_insert on app.grants;
drop trigger policy_bump_delete on app.grants;
drop trigger policy_bump_update on app.grants;
create trigger policy_bump_insert after insert on app.grants referencing new table as changed_rows
  for each statement execute function app.bump_policy_version_grants();
create trigger policy_bump_delete after delete on app.grants referencing old table as changed_rows
  for each statement execute function app.bump_policy_version_grants();
create trigger policy_bump_update after update on app.grants referencing old table as old_rows new table as new_rows
  for each statement execute function app.bump_policy_version_grants_both();

-- 4. An org's plan or status change bumps its own policy_version (in the same row write).
create function app.bump_org_on_plan_or_status() returns trigger language plpgsql as $$
begin
  if new.plan_key is distinct from old.plan_key or new.status is distinct from old.status then
    new.policy_version := old.policy_version + 1;
  end if;
  return new;
end $$;
create trigger orgs_plan_status_bump before update of plan_key, status on app.orgs
  for each row execute function app.bump_org_on_plan_or_status();

-- 5. platform_state.version: bumped by any real change to plan_features or platform_switches (the kill
--    switches), and at most once per transaction, however many statements (or the catalogue sync's own
--    explicit bump) ask for it.
create function app.platform_state_once() returns trigger language plpgsql as $$
begin
  if new.version > old.version then
    if coalesce(current_setting('app.platform_state_bumped', true), '') = 'yes' then
      new.version := old.version;  -- already bumped in this transaction
    else
      perform set_config('app.platform_state_bumped', 'yes', true);
    end if;
  end if;
  return new;
end $$;
create trigger platform_state_once before update of version on app.platform_state
  for each row execute function app.platform_state_once();

create function app.bump_platform_state() returns trigger language plpgsql security definer
  set search_path = app, pg_temp as $$
begin
  if exists (select 1 from changed_rows) then
    update app.platform_state set version = version + 1;
  end if;
  return null;
end $$;
create trigger platform_bump_insert after insert on app.plan_features referencing new table as changed_rows
  for each statement execute function app.bump_platform_state();
create trigger platform_bump_delete after delete on app.plan_features referencing old table as changed_rows
  for each statement execute function app.bump_platform_state();
create trigger platform_bump_update after update on app.plan_features referencing new table as changed_rows
  for each statement execute function app.bump_platform_state();
create trigger platform_bump_insert after insert on app.platform_switches referencing new table as changed_rows
  for each statement execute function app.bump_platform_state();
create trigger platform_bump_delete after delete on app.platform_switches referencing old table as changed_rows
  for each statement execute function app.bump_platform_state();
create trigger platform_bump_update after update on app.platform_switches referencing new table as changed_rows
  for each statement execute function app.bump_platform_state();

-- 6. New columns. Table-level grants and the tenant policies of 0007 cover them.
alter table app.clips add column started_at timestamptz;  -- recording time of the first picture (evidence packs)
alter table app.evidence_packs add column detail jsonb not null default '{}';  -- stamp, finishedAt, files[], error
