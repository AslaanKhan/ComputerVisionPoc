-- 0034: an invitation can carry the places it gives (Invite and give access). Each entry is a grant to make when
-- the person joins: [{"resource":{"type":"camera","id":"<uuid>"},"roleId":"<uuid>","schedule":{...}}, ...].
-- Everything is checked when the invitation is made and again when it is accepted, with the inviter's rights at
-- that moment (src/identity/invitation-access.js). Null: an invitation made with a role only, as before; an empty
-- list: made with this feature, but nothing beyond the role and the groups.
-- The table's row-level security and its grants (0005) cover the new column.
alter table app.invitations add column access jsonb
  check (access is null or jsonb_typeof(access) = 'array');
