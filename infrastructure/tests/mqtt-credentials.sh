#!/usr/bin/env sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
mkdir -p "$fixture/scripts" "$fixture/docker/mosquitto" "$fixture/bin"
cp "$root/scripts/generate-mqtt-credentials.sh" "$fixture/scripts/"
script="$fixture/scripts/generate-mqtt-credentials.sh"
directory="$fixture/docker/mosquitto"
printf '#!/bin/sh\nexit 99\n' > "$fixture/bin/docker"
chmod +x "$fixture/bin/docker"
export PATH="$fixture/bin:$PATH"

failed=0
if SOCIETY_ID=fixture-society DEVICE_ID= DRY_RUN=true sh "$script" > "$fixture/missing.log" 2>&1; then
  echo 'Expected incomplete MQTT topic IDs to be rejected' >&2
  failed=1
fi
if ! SOCIETY_ID= DEVICE_ID= DEVICE_USERNAME= DRY_RUN=true sh "$script" > "$fixture/api.log" 2>&1 ||
  ! grep -q 'API identity only' "$fixture/api.log"; then
  echo 'Expected a fresh broker to support API-only bootstrap' >&2
  failed=1
fi
SOCIETY_ID=fixture-society DEVICE_ID=fixture-device DRY_RUN=true sh "$script" > "$fixture/dry.log"
grep -q 'society/fixture-society/device/fixture-device/' "$fixture/dry.log"

if SOCIETY_ID=fixture-society DEVICE_ID=fixture-device MQTT_API_PASSWORD=fixture-api \
  MQTT_DEVICE_PASSWORD=fixture-device DRY_RUN=false sh "$script" > "$fixture/docker.log" 2>&1; then
  echo 'Expected failed password generation to be reported' >&2
  failed=1
fi
if [ -e "$directory/acl" ] || [ -e "$directory/passwd" ] || [ -e "$directory/.mqtt-credentials" ]; then
  echo 'Expected failed password generation to leave no broker files' >&2
  failed=1
fi

printf 'original acl\n' > "$directory/acl"
printf 'original passwd\n' > "$directory/passwd"
if SOCIETY_ID=fixture-society DEVICE_ID=fixture-device MQTT_API_PASSWORD=fixture-api \
  MQTT_DEVICE_PASSWORD=fixture-device DRY_RUN=false sh "$script" > "$fixture/existing.log" 2>&1; then
  echo 'Expected existing broker files to be rejected' >&2
  failed=1
fi
if [ "$(cat "$directory/acl")" != 'original acl' ] || [ "$(cat "$directory/passwd")" != 'original passwd' ]; then
  echo 'Expected existing broker files to remain intact' >&2
  failed=1
fi
exit "$failed"
