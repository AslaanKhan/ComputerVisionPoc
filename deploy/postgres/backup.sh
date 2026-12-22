#!/bin/sh
# deploy/postgres/backup.sh: the nightly database backup (spec §15.2 step 5), run by the
# postgres-backup service in compose.postgres.yaml (the postgres image, as uid 70, busybox sh).
#
#   backup.sh loop     the service: one pg_dump a day at NVR_BACKUP_AT (UTC, HH:MM)
#   backup.sh once     one dump now (deploy checks, the restore drill's self-test)
#   backup.sh health   the healthcheck: a dump succeeded (or the service started) within 26 hours
#
# Each dump is "pg_dump -Fc" of database nvr as role nvr_backup (BYPASSRLS + pg_read_all_data, so
# every org's rows are in it and it can write nothing), checked with "pg_restore --list", then moved
# into place. Files are 0600 in 0700 folders, owned by uid 70, in the volume nvr-backups:
#   daily/nvr-<UTC time>.dump    the newest NVR_BACKUP_DAILY (7) are kept
#   weekly/nvr-<UTC time>.dump   Sunday's dump is also linked here; the newest NVR_BACKUP_WEEKLY (4) are kept
# The dumps hold recorder secrets only in encrypted form: the master key is NOT in them and is backed
# up separately (investigation/vm-footprint.md). They do hold password hashes, so they stay 0600.
# The password comes from the Docker secret NVR_BACKUP_PASSWORD_FILE and is never printed.
set -eu

DIR="${NVR_BACKUP_DIR:-/var/lib/postgresql}"
AT="${NVR_BACKUP_AT:-02:30}"
KEEP_DAILY="${NVR_BACKUP_DAILY:-7}"
KEEP_WEEKLY="${NVR_BACKUP_WEEKLY:-4}"
STATUS="$DIR/last-ok"
HEALTHY_MINUTES=1560 # 26 hours

log() { echo "backup: $(date -u +%Y-%m-%dT%H:%M:%SZ) $*"; }

setup() {
  umask 077
  chmod 700 "$DIR"
  mkdir -p "$DIR/daily" "$DIR/weekly"
  chmod 700 "$DIR/daily" "$DIR/weekly"
}

# Keeps the newest $2 *.dump files in folder $1 (names sort by time).
prune() {
  ls -1 "$1" | grep '^nvr-.*\.dump$' | sort -r | tail -n "+$(($2 + 1))" | while read -r old; do
    rm -f "$1/$old" && log "removed $1/$old"
  done
}

dump_once() {
  setup
  rm -f "$DIR"/daily/*.partial
  PGPASSWORD="$(cat "${NVR_BACKUP_PASSWORD_FILE:?}")"
  export PGPASSWORD
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  part="$DIR/daily/nvr-$stamp.dump.partial"
  file="$DIR/daily/nvr-$stamp.dump"
  if ! pg_dump --format=custom --no-password --file="$part" nvr; then
    rm -f "$part"; unset PGPASSWORD; log "FAILED: pg_dump"; return 1
  fi
  unset PGPASSWORD
  if ! pg_restore --list "$part" > /dev/null; then
    rm -f "$part"; log "FAILED: the dump does not read back"; return 1
  fi
  mv "$part" "$file"
  chmod 600 "$file"
  if [ "$(date -u +%u)" = 7 ]; then ln -f "$file" "$DIR/weekly/nvr-$stamp.dump"; fi
  prune "$DIR/daily" "$KEEP_DAILY"
  prune "$DIR/weekly" "$KEEP_WEEKLY"
  touch "$STATUS"
  log "ok: daily/nvr-$stamp.dump ($(wc -c < "$file") bytes)"
}

# Seconds until the next $AT (UTC).
seconds_until_next() {
  now="$(date -u +%s)"
  target="$(date -u -d "$(date -u +%Y-%m-%d) $AT:00" +%s)"
  if [ "$target" -le "$now" ]; then target=$((target + 86400)); fi
  echo $((target - now))
}

loop() {
  case "$AT" in [0-2][0-9]:[0-5][0-9]) ;; *) log "NVR_BACKUP_AT must be HH:MM (UTC)"; exit 2 ;; esac
  setup
  touch "$STATUS" # a fresh start counts as healthy for 26 hours; then only a successful dump does
  trap 'log "stopping"; exit 0' TERM INT
  log "started: a dump every day at $AT UTC; keeping $KEEP_DAILY daily and $KEEP_WEEKLY weekly"
  while :; do
    wait_s="$(seconds_until_next)"
    sleep "$wait_s" &
    wait $!
    dump_once || log "will try again at the next $AT UTC"
  done
}

health() {
  [ -n "$(find "$STATUS" -mmin "-$HEALTHY_MINUTES" 2>/dev/null)" ]
}

case "${1:-}" in
  loop) loop ;;
  once) dump_once ;;
  health) health ;;
  *) echo "usage: backup.sh loop|once|health" >&2; exit 2 ;;
esac
