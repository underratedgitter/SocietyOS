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

compose "$@" config --no-env-resolution --format json |
  jq -e '
    ([.services[] | has("env_file")] | any | not)
    and (.services.api.environment.DOTENV_CONFIG_PATH == "/run/secrets/api_config")
    and (.services.postgres.environment.POSTGRES_PASSWORD_FILE == "/run/secrets/postgres_password")
    and (.services.mosquitto.secrets | any(.source == "mqtt_health_options"))
    and (.services.nginx.secrets | any(.source == "nginx_tls_key"))
    and (.services.alertmanager.secrets | any(.source == "alertmanager_webhook_url"))
  ' >/dev/null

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
