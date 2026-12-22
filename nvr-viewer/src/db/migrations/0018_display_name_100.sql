-- 0018: a person's display name holds 1-100 characters, as the spec (§12.9) and the UI have it (it was 80).
alter table app.users drop constraint users_display_name_check;
alter table app.users add constraint users_display_name_check check (length(display_name) between 1 and 100);
