#!/usr/bin/env bash
# deploy/postgres/selftest.sh: the PC test of the proposed database deploy (T1.14). NEVER run it on the VM.
#
# Stages /opt/nvr-platform's layout in a temp folder (compose.yaml + compose.postgres.yaml +
# compose.postgres-app.yaml + compose.proxy-secret.yaml, deploy/postgres/*, random throwaway secrets),
# checks the merged compose files (the app untouched until the switch overlay), starts the real postgres service (init.sql, pg_hba.conf), runs the migrations through the
# nvr-migrate service, loads fixture rows, makes a dump with the postgres-backup service, restores
# it with restore-drill.sh and compares the counts. Then it removes every container, network and
# volume it made, on success or failure.
#
# Usage (Git Bash on the PC, from anywhere):  bash deploy/postgres/selftest.sh
# Needs: Docker, the images postgres:18-alpine (pinned digest) and nvr-viewer:latest (any recent
# build: only its Node runtime is used; this checkout's nvr-viewer folder is mounted over /app).
set -euo pipefail
export MSYS_NO_PATHCONV=1

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
MIN_FREE_MB=2048
NAMES_CONTAINERS=(nvr-postgres nvr-postgres-backup nvr-viewer nvr-caddy isup-gateway)
NAMES_VOLUMES=(nvr-postgres-data nvr-backups nvr-viewer-data nvr-caddy-data nvr-caddy-config)
PROJECT="nvrselftest$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n')"

say() { echo "selftest: $*"; }
fail() { say "FAIL: $*" >&2; exit 1; }
hostpath() { if command -v cygpath > /dev/null; then cygpath -m "$1"; else echo "$1"; fi; }

[ ! -e /opt/nvr-platform ] || fail "/opt/nvr-platform exists: this looks like the VM; the self-test runs only on the PC"

free_mb() {
  if command -v powershell.exe > /dev/null; then
    powershell.exe -NoProfile -Command '[int]((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory/1024)' | tr -d '\r'
  else
    echo $(( $(awk '/^MemAvailable:/ {print $2}' /proc/meminfo) / 1024 ))
  fi
}
for attempt in $(seq 1 20); do
  mb="$(free_mb)"
  [ "$mb" -ge "$MIN_FREE_MB" ] && break
  [ "$attempt" -lt 20 ] || fail "only $mb MB of memory free after 10 minutes (need $MIN_FREE_MB)"
  say "only $mb MB of memory free (need $MIN_FREE_MB); waiting 30 s"
  sleep 30
done
say "$mb MB of memory free"

# The compose files use fixed names (as on the VM). Refuse to run if any already exists here, so
# the cleanup below can only ever remove what this run made.
for c in "${NAMES_CONTAINERS[@]}"; do
  ! docker container inspect "$c" > /dev/null 2>&1 || fail "a container named $c exists already"
done
for v in "${NAMES_VOLUMES[@]}"; do
  ! docker volume inspect "$v" > /dev/null 2>&1 || fail "a volume named $v exists already"
done
! docker network inspect nvr-platform > /dev/null 2>&1 || fail "a network named nvr-platform exists already"

STAGE="$(mktemp -d)"
STAGE_HOST="$(hostpath "$STAGE")"
# Steps 1-3 and 5 on the VM: compose.yaml + compose.postgres.yaml only (the app is not touched).
compose() {
  docker compose -p "$PROJECT" --project-directory "$STAGE_HOST" \
    -f "$STAGE_HOST/compose.yaml" -f "$STAGE_HOST/compose.postgres.yaml" -f "$STAGE_HOST/compose.selftest.yaml" "$@"
}
# The end state (S3 of vm-footprint.md section 15): every overlay. Used only to check the merge.
compose_all() {
  docker compose -p "$PROJECT" --project-directory "$STAGE_HOST" \
    -f "$STAGE_HOST/compose.yaml" -f "$STAGE_HOST/compose.postgres.yaml" -f "$STAGE_HOST/compose.postgres-app.yaml" \
    -f "$STAGE_HOST/compose.proxy-secret.yaml" -f "$STAGE_HOST/compose.auth.yaml" -f "$STAGE_HOST/compose.selftest.yaml" "$@"
}
cleanup() {
  status=$?
  if [ "$status" -ne 0 ] && docker container inspect nvr-postgres > /dev/null 2>&1; then
    docker logs --tail 40 nvr-postgres >&2 || true
  fi
  compose down --remove-orphans --timeout 5 > /dev/null 2>&1 || true
  docker rm -f nvr-postgres nvr-postgres-backup > /dev/null 2>&1 || true
  docker volume rm nvr-postgres-data nvr-backups > /dev/null 2>&1 || true
  docker network rm nvr-platform > /dev/null 2>&1 || true
  rm -rf "$STAGE"
  left="$(docker ps -a --filter "label=com.docker.compose.project=$PROJECT" -q; docker volume ls -q --filter name=nvr-postgres-data --filter name=nvr-backups)"
  [ -z "$left" ] || say "WARNING: left behind: $left" >&2
  say "cleaned up"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# --- stage /opt/nvr-platform -------------------------------------------------------------------
mkdir -p "$STAGE/postgres" "$STAGE/secrets"
cp "$REPO/deploy/nvr-platform/compose.yaml" "$REPO/deploy/nvr-platform/compose.postgres.yaml" "$REPO/deploy/nvr-platform/compose.postgres-app.yaml" "$REPO/deploy/nvr-platform/compose.auth.yaml" \
   "$REPO/deploy/nvr-platform/compose.proxy-secret.yaml" "$REPO/deploy/nvr-platform/Caddyfile" "$STAGE/"
cp "$REPO/deploy/postgres/init.sql" "$REPO/deploy/postgres/pg_hba.conf" "$REPO/deploy/postgres/backup.sh" "$STAGE/postgres/"
hex() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
for r in superuser owner app system backup; do hex > "$STAGE/secrets/pg_$r"; done
url() { printf 'postgres://%s:%s@postgres:5432/nvr' "$1" "$(cat "$STAGE/secrets/$2")"; }
url nvr_app pg_app > "$STAGE/secrets/db_app_url"
url nvr_system pg_system > "$STAGE/secrets/db_system_url"
url nvr_owner pg_owner > "$STAGE/secrets/db_migrate_url"
head -c 32 /dev/urandom | base64 | tr -d '\n' > "$STAGE/secrets/nvr_master_key"
hex > "$STAGE/secrets/proxy_secret"
: > "$STAGE/secrets/gateway.env"; : > "$STAGE/secrets/isup.env"; : > "$STAGE/secrets/basicauth.caddy"
# Throwaway values: readable by every uid here (the VM uses 0400 with the owners in compose.postgres.yaml).
chmod 644 "$STAGE"/secrets/*
APP_HOST="$(hostpath "$REPO/nvr-viewer")"
cat > "$STAGE/compose.selftest.yaml" <<YAML
services:
  nvr-migrate:
    volumes: ["$APP_HOST:/app:ro"]   # this checkout's code and node_modules over the image's /app
YAML
export PUBLIC_ADDRESS=127.0.0.1

say "1/8 the merged compose files are valid: Postgres alone leaves the app untouched; the switch wires it"
compose config -q
compose_all config -q
viewer() { # $1: compose or compose_all; prints "depends_on | secrets | NVR_APP_STORAGE" of nvr-viewer
  "$1" config --format json | node -e '
    const c = JSON.parse(require("fs").readFileSync(0, "utf8")).services["nvr-viewer"];
    const deps = Object.keys(c.depends_on ?? {}).sort().join(",");
    const secrets = (c.secrets ?? []).map((x) => x.source).sort().join(",");
    console.log(`${deps} | ${secrets} | ${c.environment?.NVR_APP_STORAGE ?? "-"}`);'
}
before="$(viewer compose)"
[ "$before" = "isup-gateway |  | -" ] || fail "with compose.postgres.yaml alone nvr-viewer must be unchanged, got: $before"
after="$(viewer compose_all)"
[ "$after" = "isup-gateway,postgres | db_app_url,db_system_url,nvr_master_key,proxy_secret | postgres" ] \
  || fail "after the switch and step P nvr-viewer should be wired, got: $after"
all_config="$(compose_all config)"
for want in 'NVR_APP_TRUST_PROXY: "1"' 'NVR_APP_AUTH: required' 'NVR_APP_PUBLIC_URL: https://127.0.0.1/nvr' 'api/auth/methods'; do
  grep -q "$want" <<< "$all_config" || fail "the end-state merge lacks: $want"
done
say "   before the switch: $before"
say "   after the switch:  $after"

say "2/8 postgres starts from an empty volume (init.sql, pg_hba.conf)"
compose up -d --wait --wait-timeout 120 postgres
psql_su() { docker exec -i nvr-postgres psql -X -q -At -v ON_ERROR_STOP=1 -U postgres -d nvr "$@"; }
roles="$(psql_su -c "select string_agg(rolname || ':' || rolsuper::int || rolbypassrls::int || rolinherit::int || rolcanlogin::int, ' ' order by rolname) from pg_roles where rolname like 'nvr\_%'")"
# superuser, bypassrls, inherit, login: nvr_app NOINHERIT without BYPASSRLS; only nvr_system and nvr_backup bypass RLS
[ "$roles" = "nvr_app:0001 nvr_backup:0111 nvr_owner:0011 nvr_system:0111" ] || fail "unexpected role attributes: $roles"
say "   roles (super, bypassrls, inherit, login): $roles"
[ "$(psql_su -c "select has_database_privilege('nvr_owner', 'nvr', 'create') and not has_database_privilege('public', 'nvr', 'connect')")" = t ] \
  || fail "database grants are not as init.sql sets them"
if docker exec nvr-postgres psql -X -h 127.0.0.1 -U postgres -d nvr -c 'select 1' > /dev/null 2>&1; then
  fail "the superuser could connect over TCP"
fi
say "   the superuser is refused over TCP"

say "3/8 migrations run as nvr_owner (nvr-migrate service), twice (the second run applies nothing)"
compose run --rm --quiet-pull nvr-migrate
compose run --rm nvr-migrate | tail -n 1

say "4/8 fixture rows"
psql_su <<'SQL'
insert into app.plans (key, name, is_builtin) values ('free', 'Free', true), ('business', 'Business', true)
  on conflict do nothing;
with platform as (insert into app.orgs (slug, name, kind, plan_key) values ('drill-platform', 'Drill platform', 'platform', 'free') returning id),
     moreyeahs as (insert into app.orgs (slug, name, kind, plan_key)
       select 'drill-moreyeahs', 'Drill MoreYeahs', 'business', 'business' from platform returning id),
     site as (insert into app.sites (org_id, name) select id, 'Main' from moreyeahs returning id, org_id),
     rec as (insert into app.recorders (public_id, org_id, site_id, name, vendor, connection)
       select v.p, site.org_id, site.id, 'NVR ' || v.p, 'hikvision', 'direct' from site, (values ('d0000001'), ('d0000002')) v(p)
       returning id, org_id)
insert into app.cameras (org_id, recorder_id, camera_no) select rec.org_id, rec.id, n from rec, generate_series(1, 3) n;
insert into app.users (email, display_name) values ('a@drill.test', 'a'), ('b@drill.test', 'b'), ('c@drill.test', 'c');
SQL
COUNTS="$(psql_su -c "select string_agg(t || '=' || n, ' ') from (select 'orgs' t, count(*) n from app.orgs union all select 'recorders', count(*) from app.recorders union all select 'cameras', count(*) from app.cameras union all select 'users', count(*) from app.users) x")"
say "   $COUNTS"
fatal="$(docker logs nvr-postgres 2>&1 | grep -c 'FATAL' || true)"
[ "$fatal" -le 1 ] || fail "postgres logged $fatal FATAL lines (only the refused superuser test should): the healthcheck must not trip pg_hba"

say "5/8 a dump by the postgres-backup service"
compose up -d --wait --wait-timeout 60 postgres-backup
docker exec nvr-postgres-backup sh /opt/nvr-backup/backup.sh once
perms="$(docker exec nvr-postgres-backup sh -c 'stat -c "%a %u" /var/lib/postgresql/daily/*.dump /var/lib/postgresql/daily /var/lib/postgresql | tr "\n" " "')"
[ "$perms" = "600 70 700 70 700 70 " ] || fail "dump, folder and volume should be 600/700/700 owned by 70: $perms"
docker exec nvr-postgres-backup sh /opt/nvr-backup/backup.sh health || fail "the backup healthcheck fails after a dump"
say "   dump 0600, folders 0700, owner 70; healthcheck OK"

drill() {
  NVR_DRILL_APP_SOURCE="$APP_HOST" NVR_DRILL_APP_IMAGE=nvr-viewer:latest NVR_DRILL_MIN_FREE_MB=0 \
    bash "$HERE/restore-drill.sh" "$@"
}
say "6/8 restore drill, strict: the restored counts equal the live counts"
drill --strict || fail "the strict drill failed"

say "7/8 a row written after the dump: reported, a failure only under --strict"
psql_su -c "insert into app.users (email, display_name) values ('late@drill.test', 'late')"
drill > "$STAGE/drill.out" || fail "the lenient drill failed"
grep -q 'users' "$STAGE/drill.out" && grep -q 'differ' "$STAGE/drill.out" || fail "the difference was not reported"
if drill --strict > /dev/null; then fail "the strict drill passed despite a difference"; fi
say "   reported, and --strict refused it"

say "8/8 a damaged dump fails the drill"
docker exec nvr-postgres-backup sh -c 'f=$(ls -1 /var/lib/postgresql/daily/*.dump | tail -n 1); head -c 2000 "$f" > /var/lib/postgresql/daily/nvr-99991231T000000Z.dump'
if drill > /dev/null 2>&1; then fail "a truncated dump passed the drill"; fi
say "   refused"

say "PASS"
