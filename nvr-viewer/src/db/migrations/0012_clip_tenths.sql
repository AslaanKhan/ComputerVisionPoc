-- 0012: export notes hold the contained length in tenths of a second (e.g. 12.3); the clips repository
-- reads it with Number(). numeric(9,1) keeps the value exact (no float rounding).
alter table app.clips alter column contained_secs type numeric(9,1);
