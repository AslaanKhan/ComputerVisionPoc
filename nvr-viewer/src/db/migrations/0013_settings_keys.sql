-- 0013: settings change and snapshot ids are made per recorder (e.g. a timestamp), so they are unique only
-- per recorder. A global primary key let an upsert under one recorder overwrite another recorder's backup,
-- possibly in another org. The key is now (recorder_id, id); recorder ids are global, so org_id adds
-- nothing (and the (org_id, recorder_id) foreign key already ties each row to its recorder's org).
-- Nothing references either table, so no foreign key moves.
alter table app.settings_changes drop constraint settings_changes_pkey, add primary key (recorder_id, id);
alter table app.settings_snapshots drop constraint settings_snapshots_pkey, add primary key (recorder_id, id);
