-- 0032: a view guest link keeps the cameras the view had when the link was made (review 2026-12-22).
-- Its maker's right to give each camera was checked then; a camera added to the view later must not reach
-- the link's holders. [{"nvrId":"<public_id>","cameraNo":3}, ...], set for view links only. The guest gets
-- the cameras both here and still in the view. No backfill: share_links has FORCE RLS and no policy for
-- the migration owner, and no Postgres database held links when this was written; a view link without
-- the list gives nothing (make a new link).
alter table app.share_links add column view_cameras jsonb
  check (view_cameras is null or (resource_type = 'view' and jsonb_typeof(view_cameras) = 'array'));
