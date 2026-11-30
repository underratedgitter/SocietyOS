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
  compose down --volumes >/dev/null 2>&1 || true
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
    networks: [private]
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
image=$(compose config --images postgres)
docker run --rm --network none -v "$work:/fixture" --entrypoint sh "$image" -ec '
  export GNUPGHOME=$(mktemp -d)
  gpg --batch --passphrase "" --quick-generate-key backup-test@example.invalid rsa2048 encr 0
  gpg --batch --armor --export > /fixture/public.asc
  gpg --batch --armor --export-secret-keys > /fixture/private.asc
'
compose up -d --wait minio postgres
sql() { compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"; }
sql -q -c 'CREATE TABLE backup_probe (id int PRIMARY KEY); INSERT INTO backup_probe VALUES (1), (2), (3);'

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
if sh infrastructure/scripts/restore-postgres.sh --scratch "$scratch" "$work/backup.dump" >/dev/null 2>&1; then
  echo 'Scratch restore reused an existing container' >&2
  exit 1
fi

echo 'PASS encrypted MinIO backup and isolated scratch restore (3 rows)'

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
