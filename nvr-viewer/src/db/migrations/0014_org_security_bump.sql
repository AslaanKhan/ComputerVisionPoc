-- 0014: an org's security settings (the IP allow list above all) change what can() answers, so changing
-- them bumps the org's policy_version, as a plan or status change does (0011): cached snapshots and
-- capability documents are then rebuilt at once.
create or replace function app.bump_org_on_plan_or_status() returns trigger language plpgsql as $$
begin
  if new.plan_key is distinct from old.plan_key or new.status is distinct from old.status
     or new.security is distinct from old.security then
    new.policy_version := old.policy_version + 1;
  end if;
  return new;
end $$;
drop trigger orgs_plan_status_bump on app.orgs;
create trigger orgs_policy_bump before update of plan_key, status, security on app.orgs
  for each row execute function app.bump_org_on_plan_or_status();
