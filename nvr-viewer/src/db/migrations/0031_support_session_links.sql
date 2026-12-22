-- 0031: a support session never outlives what it hangs on (review 2026-12-22).
--   * When a support session ends, however it ends (its staff member, other staff, the org, a staff revoke,
--     the expiry job), every sign-in linked to it leaves it AND the org: support_session_id and
--     active_org_id are cleared, so the staff member is back in their own context.
--   * When a sign-in is revoked (sign-out, "sign out everywhere", a password change, ...), the support
--     session linked to it ends ('signed_out'), with a system row in the org's log and the platform's.
-- Both triggers are SECURITY DEFINER (nvr_owner): the org ends a session as nvr_app, which cannot touch
-- app.sessions. These tables have FORCE RLS, so nvr_owner gets policies for exactly what the triggers do;
-- that adds no power (the owner can switch RLS off anyway, and nvr_owner only ever runs migrations).
create policy sessions_owner on app.sessions for select to nvr_owner using (true);
create policy sessions_owner_unlink on app.sessions for update to nvr_owner using (true) with check (true);
create policy ss_owner on app.support_sessions for select to nvr_owner using (true);
create policy ss_owner_end on app.support_sessions for update to nvr_owner using (true) with check (true);
create policy audit_owner_insert on app.audit_events for insert to nvr_owner with check (true);

create function app.support_session_unlink() returns trigger language plpgsql security definer
  set search_path = app, pg_temp as $$
begin
  update app.sessions set support_session_id = null, active_org_id = null where support_session_id = new.id;
  return null;
end $$;
create trigger support_session_unlink after update of ended_at on app.support_sessions
  for each row when (old.ended_at is null and new.ended_at is not null)
  execute function app.support_session_unlink();

create function app.support_session_end_on_sign_out() returns trigger language plpgsql security definer
  set search_path = app, pg_temp as $$
declare
  s app.support_sessions;
begin
  update app.support_sessions set ended_at = new.revoked_at, ended_reason = 'signed_out'
    where id = new.support_session_id and ended_at is null
    returning * into s;
  if s.id is null then return null; end if;
  insert into app.audit_events (org_id, platform_visible, actor_kind, actor_label, session_id, support_session_id,
      action, outcome, resource_type, resource_id, details)
    values (s.org_id, s.via <> 'integrator', 'system', 'System', new.id, s.id, 'support.session.end', 'success',
      'support_session', s.id::text, jsonb_build_object('endedReason', 'signed_out',
        'signInEnded', coalesce(new.revoked_reason, 'revoked'), 'via', s.via));
  return null;
end $$;
create trigger support_session_end_on_sign_out after update of revoked_at on app.sessions
  for each row when (old.revoked_at is null and new.revoked_at is not null and new.support_session_id is not null)
  execute function app.support_session_end_on_sign_out();
