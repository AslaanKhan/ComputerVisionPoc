-- 0035: which cameras of a recorder look at the same place from another side ("other angles", shown under
-- a recording): pairs of camera numbers, [[4,13],[16,18]], each pair once and the smaller number first
-- (src/camera-angles.js checks it). It lives on the recorder's row, so it goes with the recorder; the
-- table's row-level security and grants (0006) cover it, and updated_at stays (0011).
alter table app.recorders add column camera_angles jsonb not null default '[]'::jsonb
  check (jsonb_typeof(camera_angles) = 'array');
