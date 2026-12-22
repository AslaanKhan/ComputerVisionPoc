-- 0019: sharing with someone who has no account yet (spec §12.9 POST /api/orgs/:org/share-email). The grant
-- to give waits here until they open the link and make their account. It is then given as the person who
-- shared it, with that person's rights at that moment (src/identity/share-email.js). They do not join the org,
-- so these are not app.invitations: no role in the org, not counted against limit.members.
create table app.share_invitations (
  id          uuid primary key default uuidv7(),
  org_id      uuid not null references app.orgs(id),
  email       citext not null,
  grant_spec  jsonb not null check (jsonb_typeof(grant_spec) = 'object'),  -- {resource, roleId, validUntil?, …}
  token_hash  bytea not null unique,
  invited_by  uuid not null,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,       -- 7 days
  accepted_at timestamptz,
  accepted_by uuid,
  revoked_at  timestamptz
);
create index share_invitations_org on app.share_invitations (org_id, created_at desc);
select app.tenant_rls('app.share_invitations');
