#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")/../.."

check_only=false
if [ "${1:-}" = --check-wiring ]; then
  check_only=true
  shift
fi
compose() {
  docker compose --env-file /dev/null -f docker-compose.prod.yml -f docker-compose.observability.yml "$@"
}
plain_compose() { docker compose --env-file /dev/null "$@"; }

# Static checks render Compose with a placeholder archive prefix. The preflight
# below uses the caller's real BACKUP_S3_URI.
(
  export BACKUP_S3_URI=s3://societyos-backups/test

  compose "$@" config --no-env-resolution --format json |
    jq -e '
      ([.services[] | has("env_file")] | any | not)
      and (.services.api.environment.DOTENV_CONFIG_PATH == "/run/secrets/api_config")
      and (.services.postgres.environment.POSTGRES_PASSWORD_FILE == "/run/secrets/postgres_password")
      and (.services.mosquitto.secrets | any(.source == "mqtt_health_options"))
      and (.services.nginx.secrets | any(.source == "nginx_tls_key"))
      and (.services.alertmanager.secrets | any(.source == "alertmanager_webhook_url"))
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
  plain_compose -f docker-compose.prod.yml config --format json |
    jq -e '.services.postgres.environment.WALG_S3_PREFIX == "s3://societyos-backups/test"' >/dev/null

  # The preview overlay runs stock PostgreSQL with no archiving, WAL-G or backup secrets.
  plain_compose -f docker-compose.prod.yml -f docker-compose.preview.yml config --format json |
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
)

fail() {
  echo "$1" >&2
  exit 1
}

if [ "$check_only" = false ]; then
  host=${NGINX_PUBLIC_HOST:-}
  case $host in
    '' | [Ll][Oo][Cc][Aa][Ll][Hh][Oo][Ss][Tt])
      fail 'NGINX_PUBLIC_HOST must be set to the public DNS name, not empty or localhost' ;;
  esac
  case ${NGINX_HTTP_DEVICE_PUSH:-off} in
    on | off) ;;
    *) fail 'NGINX_HTTP_DEVICE_PUSH must be exactly on or off (lowercase); any other value stops Nginx at startup' ;;
  esac
  cert=${NGINX_TLS_CERT_FILE:-infrastructure/docker/secrets/nginx_tls_cert}
  key=${NGINX_TLS_KEY_FILE:-infrastructure/docker/secrets/nginx_tls_key}
  openssl x509 -in "$cert" -noout >/dev/null 2>&1 </dev/null ||
    fail "Nginx TLS certificate $cert is missing, unreadable or not a valid PEM certificate"
  openssl pkey -in "$key" -passin pass: -noout >/dev/null 2>&1 </dev/null ||
    fail "Nginx TLS key $key is missing, unreadable, encrypted or not a valid PEM private key"
  cert_public_key=$(openssl x509 -in "$cert" -noout -pubkey 2>/dev/null </dev/null)
  key_public_key=$(openssl pkey -in "$key" -passin pass: -pubout 2>/dev/null </dev/null)
  [ "$cert_public_key" = "$key_public_key" ] ||
    fail 'Nginx TLS certificate and private key do not match'
  openssl x509 -in "$cert" -noout -checkhost "$host" 2>/dev/null </dev/null |
    grep -q ' does match certificate$' ||
    fail "Nginx TLS certificate does not cover NGINX_PUBLIC_HOST $host"
  compose "$@" run --rm -T --no-deps alertmanager --check
  echo 'PASS: production paging preflight'
fi
