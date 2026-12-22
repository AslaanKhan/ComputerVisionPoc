#!/usr/bin/env bash
# deploy/postgres/restore-drill.sh: proves the newest nightly dump can be restored (spec §15.2 step 5).
#
# Restores the newest dump from the volume nvr-backups into a THROWAWAY Postgres (same image as the
# live one, data in memory, on its own --internal Docker network, removed afterwards whatever
# happens), then runs scripts/restore-drill.js from the app image against it: the app's startup
# schema check (checkSchema) and a row count of every table in schema app, side by side with the
# live database's counts. It never writes to the live database: it only reads its row counts.
#
# On the VM:   sudo /opt/nvr-platform/postgres/restore-drill.sh            (report only)
#              sudo /opt/nvr-platform/postgres/restore-drill.sh --strict   (differences fail)
#              ... --dump nvr-20270105T023000Z.dump                      (a given daily dump)
# Exit codes: 0 pass, 1 fail, 2 could not run.
#
# Settings (environment), defaults for the VM:
#   NVR_BACKUP_VOLUME      nvr-backups
#   NVR_LIVE_PG_CONTAINER  nvr-postgres         (its image is used for the drill; "" = no live counts)
#   NVR_DRILL_PG_IMAGE     the live container's image
#   NVR_DRILL_APP_IMAGE    nvr-viewer:latest
#   NVR_DRILL_APP_SOURCE   unset; the PC self-test mounts its nvr-viewer folder at /app with it
#   NVR_DRILL_MIN_FREE_MB  1024: refuse to start with less memory available
set -euo pipefail
export MSYS_NO_PATHCONV=1 # Git Bash on the PC: leave container paths alone

STRICT=()
DUMP=""
while [ $# -gt 0 ]; do
  case "$1" in
    --strict) STRICT=(--strict); shift ;;
    --dump) DUMP="${2:?--dump needs a file name}"; shift 2 ;;
    *) echo "usage: restore-drill.sh [--strict] [--dump <daily file name>]" >&2; exit 2 ;;
  esac
done

VOLUME="${NVR_BACKUP_VOLUME:-nvr-backups}"
LIVE="${NVR_LIVE_PG_CONTAINER-nvr-postgres}"
APP_IMAGE="${NVR_DRILL_APP_IMAGE:-nvr-viewer:latest}"
APP_SOURCE="${NVR_DRILL_APP_SOURCE:-}"
MIN_FREE_MB="${NVR_DRILL_MIN_FREE_MB:-1024}"
ID="$(head -c 4 /dev/urandom | od -An -tx1 | tr -d ' \n')"
NET="nvr-drill-$ID"
DB="nvr-drill-$ID-db"

say() { echo "restore drill: $*"; }
die() { say "$*" >&2; exit 2; }

cleanup() {
  docker rm -f "$DB" > /dev/null 2>&1 || true
  docker network rm "$NET" > /dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT TERM

if [ -r /proc/meminfo ] && grep -q '^MemAvailable:' /proc/meminfo; then
  free_mb=$(( $(awk '/^MemAvailable:/ {print $2}' /proc/meminfo) / 1024 ))
  [ "$free_mb" -ge "$MIN_FREE_MB" ] || die "only ${free_mb} MB of memory available (need ${MIN_FREE_MB}); try later"
fi
docker volume inspect "$VOLUME" > /dev/null 2>&1 || die "no volume $VOLUME"
if [ -n "$LIVE" ] && [ "$(docker inspect -f '{{.State.Running}}' "$LIVE" 2>/dev/null)" != true ]; then
  say "the live container $LIVE is not running: no live counts to compare"
  LIVE=""
fi
PG_IMAGE="${NVR_DRILL_PG_IMAGE:-}"
if [ -z "$PG_IMAGE" ]; then
  [ -n "$LIVE" ] || die "set NVR_DRILL_PG_IMAGE (the live container is not running)"
  PG_IMAGE="$(docker inspect -f '{{.Config.Image}}' "$LIVE")"
fi

# Reads the backup volume as uid 70 (the dumps are 0600, owned by 70), with no network at all.
in_backups() { docker run --rm -i --user 70:70 --network none -v "$VOLUME:/b:ro" "$PG_IMAGE" "$@"; }

if [ -z "$DUMP" ]; then
  DUMP="$(in_backups sh -c 'ls -1 /b/daily 2>/dev/null | grep "^nvr-.*\.dump$" | sort | tail -n 1')"
  [ -n "$DUMP" ] || die "no dump in $VOLUME/daily"
fi
case "$DUMP" in nvr-*.dump) ;; *) die "not a dump name: $DUMP" ;; esac
size="$(in_backups sh -c 'wc -c < "/b/daily/$1"' sh "$DUMP")" || die "no dump $DUMP in $VOLUME/daily"
say "dump daily/$DUMP ($size bytes), image $PG_IMAGE"

docker network create --internal "$NET" > /dev/null
# Throwaway server: trust auth is safe only because nothing but the check container can reach it.
docker run -d --name "$DB" --network "$NET" --network-alias drill-db --user 70:70 \
  --cap-drop ALL --security-opt no-new-privileges:true --memory 768m --pids-limit 256 \
  --tmpfs /var/lib/postgresql:size=512m,uid=70,gid=70,mode=0700 \
  --tmpfs /var/run/postgresql:size=1m,uid=70,gid=70,mode=0775 \
  -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=nvr "$PG_IMAGE" > /dev/null

ready=""
for _ in $(seq 1 60); do
  if docker exec "$DB" pg_isready -h 127.0.0.1 -q 2> /dev/null; then ready=1; break; fi
  sleep 1
done
[ -n "$ready" ] || { docker logs --tail 30 "$DB" >&2; die "the scratch server did not start"; }

# The cluster roles the dump's owners and grants name (init.sql makes them with logins on the VM).
docker exec -i "$DB" psql -q -v ON_ERROR_STOP=1 -U postgres -d nvr > /dev/null <<'SQL'
create role nvr_owner nologin;
create role nvr_app nologin noinherit;
create role nvr_system nologin bypassrls;
create role nvr_backup nologin bypassrls;
grant pg_read_all_data to nvr_backup;
SQL

if ! in_backups cat "/b/daily/$DUMP" | docker exec -i "$DB" pg_restore -U postgres -d nvr --exit-on-error --single-transaction; then
  say "FAIL: pg_restore did not finish"
  exit 1
fi
say "restored"

# Live row counts (read only, as the superuser on the live container's own socket).
COUNT_SQL="select coalesce(json_object_agg(tablename, n order by tablename), '{}')
  from (select tablename, (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from %I.%I',
    schemaname, tablename), false, true, '')))[1]::text::bigint as n
  from pg_catalog.pg_tables where schemaname = 'app') t"
EXPECT=""
if [ -n "$LIVE" ]; then
  EXPECT="$(docker exec "$LIVE" psql -X -At -q -U postgres -d nvr -c "$COUNT_SQL")" || die "could not read the live counts"
fi

MOUNT=()
[ -n "$APP_SOURCE" ] && MOUNT=(-v "$APP_SOURCE:/app:ro")
set +e
docker run --rm --network "$NET" --cap-drop ALL --security-opt no-new-privileges:true --read-only \
  --tmpfs /tmp:size=16m --memory 256m "${MOUNT[@]}" \
  -e NVR_DRILL_DB_URL=postgres://postgres@drill-db:5432/nvr -e NVR_DRILL_EXPECT="$EXPECT" \
  "$APP_IMAGE" node scripts/restore-drill.js "${STRICT[@]}"
status=$?
set -e
exit "$status"
