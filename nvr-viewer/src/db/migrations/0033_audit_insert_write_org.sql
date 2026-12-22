-- 0033: who may write which audit row (review L2, spec §3.12). The tenant role (nvr_app) wrote rows of no org,
-- platform-visible rows, and rows of any org in its context. Now it writes only rows of its write org, and a
-- platform-visible one only for a support session of that org:
--   * the staff member themself, acting in their live support session (the row of a change commits with it);
--   * the org ending a support session (support.session.end, 'revoked_by_org'), so the platform sees it.
-- Every other row of no org or for the platform log is written by nvr_system (BYPASSRLS): the platform
-- console, the identity lane through the audit module's own capability (src/audit/audit.js).

-- Security invoker: it reads support_sessions as the caller, so only sessions of orgs in its context count.
create function app.audit_platform_row_ok(sid uuid, org uuid, act text, kind text, actor uuid) returns boolean
  language sql stable parallel safe
  set search_path = app, pg_temp as $$
  select exists (
    select 1 from app.support_sessions s
     where s.id = sid and s.org_id = org and actor = app.ctx_user()
       and ((kind in ('staff', 'impersonation') and s.staff_user_id = actor and s.ended_at is null and s.expires_at > now())
         or (kind = 'user' and act = 'support.session.end' and s.ended_reason = 'revoked_by_org')))
$$;
grant execute on function app.audit_platform_row_ok(uuid, uuid, text, text, uuid) to nvr_app;

drop policy audit_insert on app.audit_events;
create policy audit_insert on app.audit_events for insert with check (
  org_id is not null and org_id = app.ctx_write_org()
  and (not platform_visible or app.audit_platform_row_ok(support_session_id, org_id, action, actor_kind, actor_user_id)));
