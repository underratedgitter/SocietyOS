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

if [ "$check_only" = false ]; then
  compose "$@" run --rm -T --no-deps alertmanager --check
  echo 'PASS: production paging preflight'
fi
