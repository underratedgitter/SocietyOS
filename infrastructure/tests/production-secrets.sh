#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")/../.."

docker compose --env-file /dev/null -f docker-compose.prod.yml config --no-env-resolution --format json |
  jq -e '
    ([.services[] | has("env_file")] | any | not)
    and (.services.api.environment.DOTENV_CONFIG_PATH == "/run/secrets/api_config")
    and (.services.postgres.environment.POSTGRES_PASSWORD_FILE == "/run/secrets/postgres_password")
    and (.services.mosquitto.secrets | any(.source == "mqtt_health_options"))
  ' >/dev/null
