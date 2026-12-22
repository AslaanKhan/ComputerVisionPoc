-- 0016: how a support session was reached (T7.1): 'platform' for platform staff (§11), 'integrator' for an
-- integrator's own people entering one of its customer orgs. And the org purge (platform/org-deletion.js)
-- deletes an org's support sessions as nvr_system.
alter table app.support_sessions add column via text not null default 'platform'
  check (via in ('platform', 'integrator'));
grant delete on app.support_sessions to nvr_system;
