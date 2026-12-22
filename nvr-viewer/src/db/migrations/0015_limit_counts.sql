-- 0015: limit.views counts shared and personal views (spec §6.3), but nvr_app cannot see other people's
-- personal views (views_personal). app.count_views(org) counts them all, for the org the transaction
-- writes to only, without showing a single row. It runs as nvr_owner, so views gets an owner read policy
-- and the personal-row policies now apply to nvr_app only (nvr_system bypasses RLS anyway).
alter policy views_personal on app.views to nvr_app;
alter policy tours_personal on app.tours to nvr_app;
create policy views_owner on app.views for select to nvr_owner using (true);

create function app.count_views(o uuid) returns bigint language plpgsql stable security definer
  set search_path = app, pg_temp as $$
begin
  if o is null or o is distinct from app.ctx_write_org() then
    raise exception 'count_views: only for the org this transaction writes to' using errcode = 'insufficient_privilege';
  end if;
  return (select count(*) from app.views where org_id = o);
end $$;
revoke execute on function app.count_views(uuid) from public;
grant execute on function app.count_views(uuid) to nvr_app;
