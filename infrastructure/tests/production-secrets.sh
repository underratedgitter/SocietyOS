#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")/../.."

export BACKUP_S3_URI=s3://societyos-backups/test
compose() { docker compose --env-file /dev/null "$@"; }

compose -f docker-compose.prod.yml config --no-env-resolution --format json |
  jq -e '
    ([.services[] | has("env_file")] | any | not)
    and (.services.api.environment.DOTENV_CONFIG_PATH == "/run/secrets/api_config")
    and (.services.postgres.environment.POSTGRES_PASSWORD_FILE == "/run/secrets/postgres_password")
    and (.services.mosquitto.secrets | any(.source == "mqtt_health_options"))
  ' >/dev/null

# A missing archive prefix must abort Compose instead of recreating a
# PostgreSQL container that crash-loops in its entrypoint.
missing=$(env -u BACKUP_S3_URI docker compose --env-file /dev/null -f docker-compose.prod.yml config -q 2>&1) && {
  echo 'Production Compose rendered without BACKUP_S3_URI' >&2
  exit 1
}
case "$missing" in
  *BACKUP_S3_URI*) ;;
  *) printf 'Compose failed without naming BACKUP_S3_URI: %s\n' "$missing" >&2; exit 1 ;;
esac
compose -f docker-compose.prod.yml config --format json |
  jq -e '.services.postgres.environment.WALG_S3_PREFIX == "s3://societyos-backups/test"' >/dev/null

# The preview overlay runs stock PostgreSQL with no archiving, WAL-G or backup secrets.
compose -f docker-compose.prod.yml -f docker-compose.preview.yml config --format json |
  jq -e '
    .services.postgres as $pg
    | ($pg | has("build") | not)
    and ($pg.image | startswith("postgres:"))
    and ($pg.command | index("archive_command=wal-g wal-push '"'"'%p'"'"'") | not)
    and ($pg.command | any(startswith("archive_mode")) | not)
    and ($pg.environment | keys | any(startswith("WALG_") or startswith("AWS_")) | not)
    and ($pg.secrets | map(.source) == ["postgres_password"])
    and ($pg.entrypoint == null)
  ' >/dev/null
