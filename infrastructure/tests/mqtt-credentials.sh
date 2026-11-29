#!/usr/bin/env sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
mkdir -p "$fixture/scripts" "$fixture/docker/mosquitto" "$fixture/bin"
cp "$root/scripts/generate-mqtt-credentials.sh" "$fixture/scripts/"
script="$fixture/scripts/generate-mqtt-credentials.sh"
directory="$fixture/docker/mosquitto"
cat > "$fixture/bin/docker" <<'DOCKER'
#!/bin/sh
set -eu
[ "${MOCK_DOCKER_SUCCESS:-}" = yes ] || exit 99
for argument do
  case "$argument" in
    *fixture-secret*) echo 'Credential passed as a Docker argument' >&2; exit 1 ;;
  esac
done
while [ "$#" -gt 0 ]; do
  case "$1" in
    *:/broker-config) directory="${1%:/broker-config}" ;;
    -c) command="$2"; shift 5; break ;;
  esac
  shift
done
MOCK_BROKER_DIRECTORY="$directory" sh -c "$command" sh "$directory" "${directory%/*}" "$@"
DOCKER
cat > "$fixture/bin/mosquitto_passwd" <<'PASSWD'
#!/bin/sh
set -eu
[ "$#" -eq 2 ] && [ "$1" = -U ]
expected=$(printf '%s\n' 'societyos-api:fixture-secret-api' 'device-fixture-device:fixture-secret-device')
[ "$(cat "$2")" = "$expected" ]
printf 'hashed fixture\n' > "$2"
if [ "${MOCK_CONCURRENT_WRITER:-}" = yes ]; then
  printf 'concurrent password file\n' > "$MOCK_BROKER_DIRECTORY/passwd"
fi
PASSWD
printf '#!/bin/sh\nexit 0\n' > "$fixture/bin/chown"
chmod +x "$fixture/bin/docker" "$fixture/bin/mosquitto_passwd" "$fixture/bin/chown"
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
for staging in "$directory"/.mqtt-credentials.*; do
  if [ -e "$staging" ]; then
    echo 'Expected failed password generation to remove staging files' >&2
    failed=1
  fi
done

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
mkdir "$fixture/fresh"
mv "$directory" "$fixture/fresh/existing"
mkdir "$directory"
if ! MOCK_DOCKER_SUCCESS=yes SOCIETY_ID=fixture-society DEVICE_ID=fixture-device \
  MQTT_API_PASSWORD=fixture-secret-api MQTT_DEVICE_PASSWORD=fixture-secret-device DRY_RUN=false \
  sh "$script" > "$fixture/success.log" 2>&1 ||
  grep -q 'fixture-secret' "$fixture/success.log" ||
  [ "$(cat "$directory/passwd" 2>/dev/null)" != 'hashed fixture' ]; then
  echo 'Expected broker passwords on standard input only, with only hashes persisted' >&2
  failed=1
fi
mv "$directory" "$fixture/fresh/successful"
mkdir "$directory"
if MOCK_DOCKER_SUCCESS=yes MOCK_CONCURRENT_WRITER=yes SOCIETY_ID=fixture-society \
  DEVICE_ID=fixture-device MQTT_API_PASSWORD=fixture-secret-api \
  MQTT_DEVICE_PASSWORD=fixture-secret-device DRY_RUN=false sh "$script" > "$fixture/race.log" 2>&1 ||
  [ -e "$directory/acl" ] ||
  [ "$(cat "$directory/passwd" 2>/dev/null)" != 'concurrent password file' ]; then
  echo 'Expected a concurrently created broker file to remain intact' >&2
  failed=1
fi
exit "$failed"
