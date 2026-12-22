-- 0017: "Shared with me" (spec §12.9 GET /api/me/shared): the cameras other orgs share with the signed-in
-- user, directly or through an org they are an active member of. Those grants live in other orgs, which the
-- request's own org scope cannot see, so app.shared_with_me() reads them for the user in app.user_id only
-- and answers nothing else: the org, the recorder (public id and name) and the camera numbers. Live grants
-- only (not revoked, inside their validity); the weekly schedule is not applied to a listing. Groups are
-- left out: a group belongs to its own org, where the user is a member anyway.
-- SECURITY DEFINER runs as nvr_owner, and these tables have FORCE RLS, so nvr_owner gets read policies
-- (as app.orgs has had since 0003).
create policy grants_owner on app.grants for select to nvr_owner using (true);
create policy recorders_owner on app.recorders for select to nvr_owner using (true);
create policy cameras_owner on app.cameras for select to nvr_owner using (true);
create policy memberships_owner on app.memberships for select to nvr_owner using (true);

create function app.shared_with_me()
  returns table (org_id uuid, org_name text, recorder_public_id text, recorder_name text, camera_no int)
  language sql stable security definer set search_path = app, pg_temp as $$
  with me as (select nullif(current_setting('app.user_id', true), '')::uuid as id),
  mine as (select m.org_id from app.memberships m join me on m.user_id = me.id where m.status = 'active'),
  live as (
    select g.* from app.grants g join me on true
    where me.id is not null and g.revoked_at is null
      and (g.valid_from is null or g.valid_from <= now()) and (g.valid_until is null or g.valid_until > now())
      and g.org_id not in (select org_id from mine)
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
