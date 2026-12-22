-- deploy/postgres/init.sql: the cluster roles and the database settings for NVR Viewer (spec §15.2 step 3).
--
-- Runs ONCE, at the first start of an empty data volume: the postgres image runs every file in
-- /docker-entrypoint-initdb.d as the superuser, connected to POSTGRES_DB (nvr), through psql with
-- ON_ERROR_STOP. It never runs again on an existing volume, so changing this file later changes nothing
-- on the VM (change roles there by hand, and record it in investigation/vm-footprint.md).
--
-- Passwords are read from the Docker secret files (owner 70, mode 0400; see compose.postgres.yaml),
-- never written here. If one is missing or too short, init stops with an error. The image does not
-- run init again after a failed first start, so then: fix the secret, remove the volume
-- nvr-postgres-data (it holds nothing yet) and start again.
--
-- Roles (spec §3.13, and the M0 DB lane's notes in investigation/user-management-tasks.md):
--   nvr_owner   owns the schema; runs migrations only (npm run migrate). Not superuser, no BYPASSRLS.
--   nvr_app     the app's tenant pool. NOINHERIT, no BYPASSRLS, owns nothing: row level security applies.
--   nvr_system  the app's system pool (sign-in, share links, the outbox, ...). BYPASSRLS.
--   nvr_backup  pg_dump for the postgres-backup service: BYPASSRLS + pg_read_all_data, read only.
-- The superuser (postgres) is reachable only on the container's own socket (pg_hba.conf), never
-- over the network.

\set ON_ERROR_STOP on

-- psql strips the trailing newline from a backquoted command's output.
\set owner_pw `cat /run/secrets/pg_owner`
\set app_pw `cat /run/secrets/pg_app`
\set system_pw `cat /run/secrets/pg_system`
\set backup_pw `cat /run/secrets/pg_backup`

select length(:'owner_pw') >= 32 and length(:'app_pw') >= 32
   and length(:'system_pw') >= 32 and length(:'backup_pw') >= 32 as passwords_ok \gset
\if :passwords_ok
\else
  \echo 'init.sql: a password file in /run/secrets (pg_owner, pg_app, pg_system, pg_backup) is missing or shorter than 32 characters'
  do $$ begin raise exception 'init.sql stopped: database password secrets are not in place'; end $$;
\endif

create role nvr_owner  login nosuperuser nocreatedb nocreaterole noreplication nobypassrls
  password :'owner_pw';
create role nvr_app    login nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit
  password :'app_pw';
create role nvr_system login nosuperuser nocreatedb nocreaterole noreplication bypassrls
  password :'system_pw';
create role nvr_backup login nosuperuser nocreatedb nocreaterole noreplication bypassrls
  connection limit 2 password :'backup_pw';
grant pg_read_all_data to nvr_backup;

\unset owner_pw
\unset app_pw
\unset system_pw
\unset backup_pw

-- The database nvr itself is made by the image (POSTGRES_DB=nvr) and owned by the superuser, so no
-- app role can drop it or change its settings. Only our roles may connect.
revoke all on database nvr from public;
grant connect on database nvr to nvr_owner, nvr_app, nvr_system, nvr_backup;
-- The migration runner creates schema app itself (M0 note), so the owner needs CREATE on the database.
grant create on database nvr to nvr_owner;

-- citext is created here by the superuser, as the test harness does; 0001_base.sql's
-- "create extension if not exists citext" then finds it.
create extension if not exists citext;
