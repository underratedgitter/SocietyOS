#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")/../.."

if ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1 ||
   ! docker compose version >/dev/null 2>&1; then
  echo 'SKIP backup-restore: Docker Engine and Docker Compose are required'
  exit 0
fi

# Check the production guard before creating any fixtures.
if DRY_RUN=1 sh infrastructure/scripts/restore-postgres.sh --production missing.dump > /dev/null 2>&1; then
  echo 'Production restore accepted without confirmation' >&2
  exit 1
fi
DRY_RUN=1 sh infrastructure/scripts/restore-postgres.sh --scratch backup-test missing.dump
CONFIRM_RESTORE=yes DRY_RUN=1 sh infrastructure/scripts/restore-postgres.sh --production missing.dump > /dev/null
# Old runbooks exported CONFIRM_RESTORE=yes without a mode flag. That must fail loudly.
for args in 'missing.dump' '--scratch backup-test missing.dump'; do
  # shellcheck disable=SC2086
  if message=$(CONFIRM_RESTORE=yes DRY_RUN=1 sh infrastructure/scripts/restore-postgres.sh $args 2>&1); then
    echo "CONFIRM_RESTORE=yes was accepted without --production: $args" >&2
    exit 1
  fi
  case "$message" in
    *'CONFIRM_RESTORE=yes'*'--production'*) ;;
    *) printf 'Unclear CONFIRM_RESTORE error for "%s": %s\n' "$args" "$message" >&2; exit 1 ;;
  esac
done

umask 077
work=$(mktemp -d)
export COMPOSE_PROJECT_NAME="backup-test-$$"
export COMPOSE_PATH_SEPARATOR=:
export COMPOSE_FILE="docker-compose.prod.yml:$work/store.yml:$work/secrets.yml"
export BACKUP_S3_URI=s3://societyos-backups/test
export BACKUP_S3_ENDPOINT=http://minio:9000
export BACKUP_S3_PATH_STYLE=true
export POSTGRES_USER=backup_owner POSTGRES_DB=backup_source
scratch="$COMPOSE_PROJECT_NAME-scratch"
pitr="$COMPOSE_PROJECT_NAME-pitr"
compose() { docker compose --env-file /dev/null "$@"; }
cleanup() {
  docker rm -fv "$scratch" "$pitr" >/dev/null 2>&1 || true
  compose down --volumes --rmi local >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

cat > "$work/store.yml" <<'YAML'
services:
  minio:
    image: bitnamilegacy/minio:2025.7.23@sha256:8935e75fa5d11295c17171e4aa49efe390a1193cd7f12e4d21b92af9ffef09d7
    environment:
      MINIO_ROOT_USER: backup-test
      MINIO_ROOT_PASSWORD: backup-test-password
      MINIO_DEFAULT_BUCKETS: societyos-backups
    # A new data directory checks the archive prefix before starting, so the
    # bucket must exist first.
    healthcheck:
      test: [CMD-SHELL, "test -d /bitnami/minio/data/societyos-backups && curl -fsS http://127.0.0.1:9000/minio/health/ready"]
      interval: 2s
      timeout: 3s
      retries: 30
    networks: [private]
  postgres:
    depends_on:
      minio: {condition: service_healthy}
  # The production restore restarts api and web. Idle stand-ins keep the test
  # off the application images while exercising the real stop and start.
  api:
    image: postgres:17.11-alpine3.24
    build: !reset null
    entrypoint: [sleep, infinity]
    environment: !reset null
    secrets: !reset null
    depends_on: !override
      postgres: {condition: service_healthy}
    healthcheck: !override
      test: [CMD, "true"]
      interval: 1s
      timeout: 1s
      retries: 3
  web:
    image: postgres:17.11-alpine3.24
    build: !reset null
    entrypoint: [sleep, infinity]
    environment: !reset null
    healthcheck: !override
      test: [CMD, "true"]
      interval: 1s
      timeout: 1s
      retries: 3
YAML
cat > "$work/secrets.yml" <<YAML
secrets:
  postgres_password:
    file: $work/postgres_password
  backup_s3_credentials:
    file: $work/credentials
  backup_public_key:
    file: $work/public.asc
YAML
printf '%s\n' postgres-test-password > "$work/postgres_password"
cat > "$work/credentials" <<'INI'
[default]
aws_access_key_id = backup-test
aws_secret_access_key = backup-test-password
INI
compose build postgres
image="$COMPOSE_PROJECT_NAME-postgres"
docker run --rm --network none -v "$work:/fixture" --entrypoint sh "$image" -ec '
  export GNUPGHOME=$(mktemp -d)
  gpg --batch --passphrase "" --quick-generate-key backup-test@example.invalid rsa2048 encr 0
  gpg --batch --armor --export > /fixture/public.asc
  gpg --batch --armor --export-secret-keys > /fixture/private.asc
'
compose up -d --wait minio postgres api web
sql() { compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"; }
sql -q -c 'CREATE TABLE backup_probe (id int PRIMARY KEY); INSERT INTO backup_probe VALUES (1), (2), (3);'

# Back up the real migrated schema, including its row-level security policies,
# helper functions and grants to the API's non-owner role.
for migration in apps/api/prisma/migrations/*/migration.sql; do
  sql -q < "$migration" >/dev/null
done
printf '%s\n' app-test-password > "$work/app_password"
compose config > "$work/rendered.yml"
COMPOSE_FILE="$work/rendered.yml" APP_DB_PASSWORD_FILE="$work/app_password" \
  sh infrastructure/scripts/setup-postgres-app-role.sh >/dev/null
fingerprint_sql="
  SELECT md5(string_agg(line, E'\n' ORDER BY line)) || ' ' ||
         count(*) FILTER (WHERE line LIKE 'pol:%') || ' ' ||
         count(*) FILTER (WHERE line LIKE 'rls:%:true:%')
  FROM (
    SELECT 'rls:' || relname || ':' || relrowsecurity::text || ':' || relforcerowsecurity::text AS line
      FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
    UNION ALL SELECT 'pol:' || tablename || ':' || policyname || ':' || cmd || ':' ||
      coalesce(qual, '') || ':' || coalesce(with_check, '') FROM pg_policies WHERE schemaname = 'public'
    UNION ALL SELECT 'fn:' || proname || ':' || md5(prosrc) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
    UNION ALL SELECT 'col:' || table_name || '.' || column_name || ':' || data_type
      FROM information_schema.columns WHERE table_schema = 'public'
  ) t"
grants_sql="SELECT count(*) FROM information_schema.role_table_grants WHERE grantee = 'societyos_app'"
source_fp=$(sql -At -c "$fingerprint_sql")
source_grants=$(sql -At -c "$grants_sql")
# Fail if the fixture silently lost its policies, so the equality checks mean something.
set -- $source_fp
[ "$2" -gt 0 ] && [ "$3" -gt 0 ] && [ "$source_grants" -gt 0 ] || {
  echo "Migrated schema has no policies, RLS tables or app grants: $source_fp / $source_grants" >&2
  exit 1
}

object=$(sh infrastructure/scripts/backup-postgres.sh)
sh infrastructure/scripts/backup-postgres.sh --fetch "$object" > "$work/backup.dump.gpg"
if compose exec -T postgres pg_restore --list < "$work/backup.dump.gpg" >/dev/null 2>&1; then
  echo 'The offsite object is a plaintext PostgreSQL dump' >&2
  exit 1
fi
docker run --rm --network none -v "$work:/fixture:ro" --entrypoint sh "$image" -ec '
  export GNUPGHOME=$(mktemp -d)
  gpg --batch --import /fixture/private.asc
  gpg --batch --decrypt /fixture/backup.dump.gpg
' > "$work/backup.dump"
sh infrastructure/scripts/restore-postgres.sh --scratch "$scratch" "$work/backup.dump"
rows=$(docker exec "$scratch" psql -X -At -U restore -d scratch -c 'SELECT count(*) FROM backup_probe;')
[ "$rows" = 3 ] || { echo "Expected 3 restored rows, got $rows" >&2; exit 1; }
[ "$(sql -At -c 'SELECT count(*) FROM backup_probe;')" = 3 ]
scratch_fp=$(docker exec "$scratch" psql -X -At -U restore -d scratch -c "$fingerprint_sql")
[ "$scratch_fp" = "$source_fp" ] || { echo "Scratch restore changed the migrated schema: $scratch_fp != $source_fp" >&2; exit 1; }
if sh infrastructure/scripts/restore-postgres.sh --scratch "$scratch" "$work/backup.dump" >/dev/null 2>&1; then
  echo 'Scratch restore reused an existing container' >&2
  exit 1
fi

echo 'PASS encrypted MinIO backup and isolated scratch restore (3 rows)'

# Unusable archives must be refused before anything is stopped or restored.
running() { compose ps --status running --services | grep -E '^(api|web)$' | sort | tr '\n' ' ' || true; }
: > "$work/empty.dump"
printf 'not a dump\n' > "$work/garbage.dump"
head -c 300 "$work/backup.dump" > "$work/truncated.dump"
compose exec -T postgres createdb -U "$POSTGRES_USER" empty_db
compose exec -T postgres pg_dump -U "$POSTGRES_USER" -d empty_db --format=custom > "$work/empty-db.dump"
compose exec -T postgres dropdb -U "$POSTGRES_USER" empty_db
for bad in empty garbage truncated empty-db; do
  if sh infrastructure/scripts/restore-postgres.sh --scratch "$scratch-bad" "$work/$bad.dump" >/dev/null 2>&1; then
    echo "Scratch restore accepted a $bad dump" >&2
    exit 1
  fi
  if docker inspect "$scratch-bad" >/dev/null 2>&1; then
    echo "Scratch restore left a container behind after a $bad dump" >&2
    exit 1
  fi
  if CONFIRM_RESTORE=yes sh infrastructure/scripts/restore-postgres.sh --production "$work/$bad.dump" >/dev/null 2>&1; then
    echo "Production restore accepted a $bad dump" >&2
    exit 1
  fi
  [ "$(running)" = 'api web ' ] || { echo "Rejected $bad dump still stopped services: $(running)" >&2; exit 1; }
done
[ "$(sql -At -c 'SELECT count(*) FROM backup_probe;')" = 3 ]
echo 'PASS empty, garbage, truncated and tableless dumps are refused before any change'

# Production restore: damage the database after the backup, then restore into a
# cluster that lacks the app role. The restore must roll back completely and leave
# api and web stopped. After the documented role script it must succeed.
rls_table=$(sql -At -c "SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relrowsecurity ORDER BY 1 LIMIT 1")
sql -q -c "INSERT INTO backup_probe VALUES (99); ALTER TABLE \"$rls_table\" DISABLE ROW LEVEL SECURITY; DROP OWNED BY societyos_app; DROP ROLE societyos_app;"
damaged_fp=$(sql -At -c "$fingerprint_sql")
[ "$damaged_fp" != "$source_fp" ]
if message=$(CONFIRM_RESTORE=yes sh infrastructure/scripts/restore-postgres.sh --production "$work/backup.dump" 2>&1); then
  echo 'Production restore succeeded without the app role' >&2
  exit 1
fi
case "$message" in *'rolled back'*) ;; *) printf 'Missing rollback message: %s\n' "$message" >&2; exit 1 ;; esac
[ -z "$(running)" ] || { echo "Failed restore left services running: $(running)" >&2; exit 1; }
[ "$(sql -At -c 'SELECT count(*) FROM backup_probe;')" = 4 ]
[ "$(sql -At -c "$fingerprint_sql")" = "$damaged_fp" ] || { echo 'Failed restore was not rolled back' >&2; exit 1; }
COMPOSE_FILE="$work/rendered.yml" APP_DB_PASSWORD_FILE="$work/app_password" \
  sh infrastructure/scripts/setup-postgres-app-role.sh >/dev/null
CONFIRM_RESTORE=yes sh infrastructure/scripts/restore-postgres.sh --production "$work/backup.dump" >/dev/null
[ "$(running)" = 'api web ' ] || { echo "Restore did not restart api and web: $(running)" >&2; exit 1; }
[ "$(sql -At -c 'SELECT count(*) FROM backup_probe;')" = 3 ]
restored_fp=$(sql -At -c "$fingerprint_sql")
[ "$restored_fp" = "$source_fp" ] || { echo "Production restore changed the migrated schema: $restored_fp != $source_fp" >&2; exit 1; }
[ "$(sql -At -c "$grants_sql")" = "$source_grants" ]
echo 'PASS transactional production restore of the migrated schema with RLS and grants'

# Expire only objects under the logical backup naming convention.
stale=logical/societyos-20000101T000000Z-stale.dump.gpg
current=logical/societyos-20000101T000000Z-foreign.dump
for key in "$stale" "$current"; do
  compose exec -T --user postgres postgres sh -ec '
    input=$(mktemp)
    trap '\''rm -f "$input"'\'' EXIT
    cat > "$input"
    wal-g st put --no-compress --no-encrypt "$input" "$1"
  ' sh "$key" < "$work/backup.dump.gpg"
done
new_object=$(sh infrastructure/scripts/backup-postgres.sh)
listing=$(compose exec -T --user postgres postgres wal-g st ls logical/)
if printf '%s\n' "$listing" | grep -Fq "${stale#logical/}"; then
  echo 'Logical backup retention left an expired object' >&2
  exit 1
fi
printf '%s\n' "$listing" | grep -Fq "${current#logical/}"
printf '%s\n' "$listing" | grep -Fq "${new_object#logical/}"

sh infrastructure/scripts/backup-postgres.sh --base
base=$(compose exec -T --user postgres postgres wal-g backup-list | awk '$1 ~ /^base_/ {print $1}')
sql -q -c 'INSERT INTO backup_probe VALUES (4);'
target=$(sql -At -c "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"');")
sql -q -c 'INSERT INTO backup_probe VALUES (5);'
segment=$(sql -At -c 'SELECT pg_walfile_name(pg_switch_wal());')
for attempt in $(seq 1 60); do
  if [ "$(sql -At -c 'SELECT last_archived_wal FROM pg_stat_archiver;')" = "$segment" ]; then
    break
  fi
  [ "$attempt" -lt 60 ] || { echo "WAL segment $segment was not archived" >&2; exit 1; }
  sleep 1
done
# PostgreSQL re-runs archive_command after an interrupted attempt. The host holds
# only the public key, so WAL-G cannot decrypt a stored segment to compare it.
# Keep WALG_PREVENT_WAL_OVERWRITE off: with it, this identical re-push fails
# ("openpgp: incorrect key") and archiving would stall after a routine restart.
compose exec -T --user postgres postgres sh -ec '
  cd "$PGDATA/pg_wal"
  wal-g wal-push "$1"
  wal-g wal-push "$1"
' sh "$segment"
# Base backup parts and WAL are stored as OpenPGP ciphertext, never as bare lz4.
compose exec -T --user postgres postgres sh -ec '
  export GNUPGHOME=$(mktemp -d)
  trap '\''rm -rf "$GNUPGHOME"'\'' EXIT
  encrypted() {
    wal-g st cat "$1" | head -c 4096 > "$GNUPGHOME/head"
    [ "$(wc -c < "$GNUPGHOME/head")" -gt 64 ] || return 1
    [ "$(head -c 4 "$GNUPGHOME/head" | od -An -tx1 | tr -d " ")" != 04224d18 ] || return 1
    gpg --batch --list-packets "$GNUPGHOME/head" 2>/dev/null | grep -q "pubkey enc packet"
  }
  if printf "plaintext" | gpg --batch --list-packets 2>/dev/null | grep -q "pubkey enc packet"; then
    echo "Encryption probe accepts plaintext" >&2; exit 1
  fi
  objects=0
  for dir in wal_005/ "basebackups_005/$1/tar_partitions/"; do
    for name in $(wal-g st ls "$dir" | awk '\''$1 == "obj" {print $7}'\''); do
      objects=$((objects + 1))
      encrypted "$dir$name" || { echo "Stored object is not OpenPGP encrypted: $dir$name" >&2; exit 1; }
    done
  done
  [ "$objects" -ge 3 ] || { echo "Too few archive objects checked: $objects" >&2; exit 1; }
' sh "$base"
echo 'PASS base backup and WAL objects in MinIO are OpenPGP ciphertext'
network=$(docker network ls -q --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME" \
  --filter label=com.docker.compose.network=private)
docker run -d --name "$pitr" --network "$network" \
  -e WALG_S3_PREFIX="$BACKUP_S3_URI" -e AWS_ENDPOINT="$BACKUP_S3_ENDPOINT" \
  -e AWS_REGION=us-east-1 -e AWS_S3_FORCE_PATH_STYLE=true -e AWS_EC2_METADATA_DISABLED=true \
  --tmpfs /run/postgres-backup \
  -v "$work/credentials:/run/secrets/backup_s3_credentials:ro" \
  -v "$work/private.asc:/run/secrets/backup_private_key:ro" \
  --entrypoint restore-postgres-pitr "$image" "$base" "$target" >/dev/null
pitr_sql() { docker exec "$pitr" psql -X -At -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"; }
for attempt in $(seq 1 90); do
  if [ "$(pitr_sql 'SELECT pg_get_wal_replay_pause_state();' 2>/dev/null)" = paused ]; then
    break
  fi
  if [ "$attempt" -eq 90 ] || [ "$(docker inspect -f '{{.State.Running}}' "$pitr")" != true ]; then
    docker logs --tail 25 "$pitr" >&2
    echo 'PITR did not reach the requested timestamp' >&2
    exit 1
  fi
  sleep 1
done
[ "$(pitr_sql "SELECT string_agg(id::text, ',' ORDER BY id) FROM backup_probe;")" = '1,2,3,4' ]
[ "$(sql -At -c 'SELECT count(*) FROM backup_probe;')" = 5 ]
echo 'PASS retention pruning and timestamp recovery with pre-target row present and post-target row absent'

# A fresh data directory must refuse a prefix that already holds archives: its
# temporary init server would archive from segment 1 into another cluster's WAL.
store_ls() {
  docker run --rm --network "$network" -v "$work/credentials:/credentials:ro" \
    -e WALG_S3_PREFIX="$1" -e AWS_ENDPOINT="$BACKUP_S3_ENDPOINT" -e AWS_REGION=us-east-1 \
    -e AWS_S3_FORCE_PATH_STYLE=true -e AWS_SHARED_CREDENTIALS_FILE=/credentials \
    -e AWS_EC2_METADATA_DISABLED=true --entrypoint sh "$image" -c '
      for dir in wal_005/ basebackups_005/ logical/; do wal-g st ls "$dir" | sed 1d; done'
}
compose rm -sfv api web postgres >/dev/null
docker volume rm "${COMPOSE_PROJECT_NAME}_postgres_data" >/dev/null
# Shutdown archives the last segments, so snapshot only after PostgreSQL stopped.
before=$(store_ls "$BACKUP_S3_URI")
[ -n "$before" ] || { echo 'The archive under test is empty' >&2; exit 1; }
compose up -d postgres >/dev/null
for attempt in $(seq 1 60); do
  if compose logs postgres 2>&1 | grep -Fq 'is already in use'; then
    break
  fi
  [ "$attempt" -lt 60 ] || { compose logs --tail 25 postgres >&2; echo 'Re-initialization into a used prefix was not refused' >&2; exit 1; }
  sleep 1
done
compose rm -sf postgres >/dev/null
[ "$(store_ls "$BACKUP_S3_URI")" = "$before" ] || { echo 'A refused re-initialization changed the archive' >&2; exit 1; }
reinit_uri="$BACKUP_S3_URI-reinit"
# A subshell keeps the new prefix from leaking into later commands.
(BACKUP_S3_URI=$reinit_uri; export BACKUP_S3_URI; compose up -d --wait postgres)
sql -q -c 'CREATE TABLE reinit_probe (id int);'
segment=$(sql -At -c 'SELECT pg_walfile_name(pg_switch_wal());')
for attempt in $(seq 1 60); do
  if store_ls "$reinit_uri" | grep -Fq "$segment"; then
    break
  fi
  [ "$attempt" -lt 60 ] || {
    sql -c 'SELECT * FROM pg_stat_archiver;' >&2
    store_ls "$reinit_uri" >&2
    echo "WAL segment $segment was not archived under the new prefix" >&2
    exit 1
  }
  sleep 1
done
echo 'PASS fresh cluster is refused an in-use prefix and archives into a new one'
