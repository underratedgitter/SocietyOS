#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")/../.."

base=docker-compose.prod.yml
export BACKUP_S3_URI=s3://societyos-backups/test
override=docker-compose.mqtt-tls.yml
config=infrastructure/docker/mosquitto/mosquitto.prod.conf
project="mqtttls-$$"
image=eclipse-mosquitto:2.1.2-alpine
host_port=61883

render() {
  docker compose --env-file /dev/null "$@" config --no-env-resolution --format json
}

awk '
  $1 == "listener" { port = $2 }
  $1 == "listener" && $2 == "1883" { plain = 1 }
  $1 == "listener" && $2 == "8883" { tls = 1 }
  $1 == "allow_anonymous" && $2 == "false" { auth = 1 }
  $1 == "allow_anonymous" && $2 != "false" { exit 1 }
  $1 == "per_listener_settings" && $2 == "false" { shared = 1 }
  port == "8883" && $1 == "tls_version" && $2 == "tlsv1.2" { minimum = 1 }
  port == "8883" && $1 == "certfile" && $2 == "/run/secrets/mqtt_tls_cert" { cert = 1 }
  port == "8883" && $1 == "keyfile" && $2 == "/run/secrets/mqtt_tls_key" { key = 1 }
  END { if (!(plain && tls && auth && shared && minimum && cert && key)) exit 1 }
' "$config"

render -f "$base" | jq -e '
  .services.mosquitto
  | ((.ports // []) | length == 0)
    and (.networks | keys == ["private"])
    and ([.secrets[].source] | contains(["mqtt_tls_cert", "mqtt_tls_key"]))
' >/dev/null
unset MQTT_TLS_BIND
render -f "$base" -f "$override" | jq -e '
  .services.mosquitto.ports | length == 1 and
  (.[0] | .host_ip == "127.0.0.1" and .published == "8883" and .target == 8883)
' >/dev/null
MQTT_TLS_BIND="127.0.0.1:$host_port" render -f "$base" -f "$override" |
  jq -e --arg port "$host_port" '
    .services.mosquitto.ports | length == 1 and
    (.[0] | .host_ip == "127.0.0.1" and .published == $port and .target == 8883)
  ' >/dev/null
echo 'PASS: broker TLS configuration and production port publishing defaults'

if ! docker info >/dev/null 2>&1; then
  echo 'SKIP: live MQTT TLS checks (Docker daemon unavailable)'
  exit 0
fi

fixture=$(mktemp -d)
export MQTT_TLS_BIND="127.0.0.1:$host_port"
compose() {
  docker compose --env-file /dev/null -p "$project" -f "$fixture/$base" -f "$fixture/$override" "$@"
}
trap 'compose down -v >/dev/null 2>&1; rm -rf "$fixture"' EXIT
mkdir -p "$fixture/infrastructure/docker/mosquitto" "$fixture/infrastructure/docker/secrets" \
  "$fixture/infrastructure/scripts"
cp "$base" "$override" "$fixture/"
cp "$config" "$fixture/infrastructure/docker/mosquitto/"
cp infrastructure/scripts/generate-mqtt-credentials.sh "$fixture/infrastructure/scripts/"
credentials="$fixture/infrastructure/scripts/generate-mqtt-credentials.sh"

sh infrastructure/scripts/generate-mqtt-dev-certificates.sh "$fixture/tls"
export MQTT_TLS_CERT_FILE="$fixture/tls/server.crt" MQTT_TLS_KEY_FILE="$fixture/tls/server.key"
if [ "$(uname -s)" = Linux ]; then
  docker run --rm --name "$project-tls-permissions" -v "$fixture/tls:/tls" "$image" \
    chown 1883:1883 /tls/server.key
fi
printf '%s\n' '-u societyos-api' '-P api-fixture-password' \
  > "$fixture/infrastructure/docker/secrets/mqtt_health_options"
MQTT_API_PASSWORD=api-fixture-password sh "$credentials"
add_device() {
  MQTT_ADD_DEVICE=1 SOCIETY_ID="$1" DEVICE_ID="$2" MQTT_DEVICE_PASSWORD="$3" sh "$credentials"
}
add_device society-a gate-a gate-a-fixture-password
add_device society-b gate-b gate-b-fixture-password
if add_device society-a gate-a replacement-fixture-password; then
  echo 'FAIL: device provisioning replaced an existing identity' >&2
  exit 1
fi

compose up -d --no-deps --wait --wait-timeout 30 mosquitto
broker=$(compose ps -q mosquitto)
docker inspect --format '{{json .HostConfig.PortBindings}}' "$broker" |
  jq -e 'keys == ["8883/tcp"]' >/dev/null
docker cp "$fixture/tls/ca.crt" "$broker:/tmp/mqtt-test-ca.crt"

publish() {
  docker exec "$broker" mosquitto_pub -h localhost -p 8883 -V mqttv5 -q 1 \
    --cafile /tmp/mqtt-test-ca.crt -m tls-test "$@"
}
if publish -t society/society-a/device/gate-a/health > "$fixture/anonymous.log" 2>&1 ||
  ! grep -qi 'connection error: not authorized' "$fixture/anonymous.log"; then
  cat "$fixture/anonymous.log" >&2
  echo 'FAIL: expected anonymous MQTT CONNECT to be refused' >&2
  exit 1
fi

expect_allowed() {
  if ! publish "$@" > "$fixture/allowed.log" 2>&1 ||
    grep -qi 'publish .* failed' "$fixture/allowed.log"; then
    cat "$fixture/allowed.log" >&2
    echo 'FAIL: expected successful MQTT publish' >&2
    exit 1
  fi
}

expect_denied() {
  # mosquitto_pub can exit successfully after a negative MQTT 5 PUBACK.
  publish "$@" > "$fixture/denied.log" 2>&1 || true
  if ! grep -qi 'publish .* failed: not authorized' "$fixture/denied.log"; then
    cat "$fixture/denied.log" >&2
    echo 'FAIL: expected MQTT publish to be denied by the ACL' >&2
    exit 1
  fi
}
expect_allowed -u device-gate-a -P gate-a-fixture-password -t society/society-a/device/gate-a/health
expect_allowed -u device-gate-b -P gate-b-fixture-password -t society/society-b/device/gate-b/health
expect_denied -u device-gate-a -P gate-a-fixture-password -t society/society-a/device/gate-b/health
expect_denied -u device-gate-a -P gate-a-fixture-password -t society/society-b/device/gate-a/health
expect_denied -u device-gate-a -P gate-a-fixture-password -t society/society-a/device/gate-a/commands

broker_ip=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$broker")
outside_status=0
docker run --rm --name "$project-outside" --network bridge "$image" \
  sh -c 'status=0; timeout -s KILL 3 "$@" || status=$?; exit "$status"' sh mosquitto_pub \
  -h "$broker_ip" -p 1883 -q 1 -u societyos-api -P api-fixture-password \
  -t society/healthcheck -m outside > "$fixture/outside.log" 2>&1 || outside_status=$?
case "$outside_status" in
  0) echo 'FAIL: plaintext MQTT reachable from outside the private network' >&2; exit 1 ;;
  137) ;;
  *) grep -Ei 'connection refused|unreachable' "$fixture/outside.log" || {
    cat "$fixture/outside.log" >&2
    exit 1
  } ;;
esac

NODE_EXTRA_CA_CERTS="$fixture/tls/ca.crt" MQTT_TEST_PORT="$host_port" node <<'NODE'
const tls = require('node:tls');
const socket = tls.connect({
  host: '127.0.0.1',
  port: Number(process.env.MQTT_TEST_PORT),
  servername: 'localhost',
  minVersion: 'TLSv1.2',
  maxVersion: 'TLSv1.2',
});
socket.setTimeout(5000, () => socket.destroy(new Error('MQTT TLS handshake timed out')));
socket.once('secureConnect', () => socket.end());
socket.once('error', (error) => {
  console.error(error);
  process.exitCode = 1;
});
NODE
echo 'PASS: TLS 1.2 and private CA, anonymous refusal, device ACLs, and plaintext network isolation'
