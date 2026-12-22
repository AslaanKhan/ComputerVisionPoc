-- 0030: "Shared with me" follows the receiving side's status (review 2026-12-22). A grant to an org passes
-- on only while that org is active and the person's membership there is active; a direct grant from an org
-- the person is a member of (suspended included) is never "shared with me": an active member has it as
-- their own org, and a suspended member keeps nothing there.
create or replace function app.shared_with_me()
  returns table (org_id uuid, org_name text, recorder_public_id text, recorder_name text, camera_no int)
  language sql stable security definer set search_path = app, pg_temp as $$
  with me as (select nullif(current_setting('app.user_id', true), '')::uuid as id),
  member_of as (select m.org_id from app.memberships m join me on m.user_id = me.id),
  mine as (select m.org_id from app.memberships m join me on m.user_id = me.id
           join app.orgs so on so.id = m.org_id
           where m.status = 'active' and so.status = 'active'),
  live as (
    select g.* from app.grants g join me on true
    where me.id is not null and g.revoked_at is null
      and (g.valid_from is null or g.valid_from <= now()) and (g.valid_until is null or g.valid_until > now())
      and g.org_id not in (select org_id from member_of)
      and (g.subject_user_id = me.id or g.subject_org_id in (select org_id from mine))),
  recs as (
    select g.org_id, r.id as recorder_id, r.public_id, r.name, g.camera_id from live g
    join app.recorders r on r.org_id = g.org_id and (
         g.resource_type = 'org'
      or (g.resource_type = 'site' and r.site_id = g.site_id)
      or (g.resource_type = 'recorder' and r.id = g.recorder_id)
      or (g.resource_type = 'camera' and r.id = (select c.recorder_id from app.cameras c where c.id = g.camera_id))))
  select distinct o.id, o.name, recs.public_id::text, recs.name, c.camera_no
  from recs join app.orgs o on o.id = recs.org_id and o.status = 'active'
  left join app.cameras c on c.org_id = recs.org_id and c.recorder_id = recs.recorder_id
    and (recs.camera_id is null or c.id = recs.camera_id)
$$;
revoke all on function app.shared_with_me() from public;
grant execute on function app.shared_with_me() to nvr_app;
