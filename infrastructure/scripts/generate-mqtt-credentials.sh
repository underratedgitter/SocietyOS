#!/usr/bin/env sh
set -eu

# Usage:
#   MQTT_API_PASSWORD='...' \
#     sh infrastructure/scripts/generate-mqtt-credentials.sh
# Optionally provision a device with SOCIETY_ID, DEVICE_ID and MQTT_DEVICE_PASSWORD.
# Set MQTT_ADD_DEVICE=1 to add a new device to existing credentials.
#
# Both files end up owned by the broker's mosquitto user (uid 1883) with mode
# 600: the broker drops root and must still read them (e.g. on SIGHUP), and
# mosquitto 2.x warns or refuses when they are owned by someone else.

add_device="${MQTT_ADD_DEVICE:-0}"
case "$add_device" in
  0|1) ;;
  *) echo 'MQTT_ADD_DEVICE must be 0 or 1' >&2; exit 1 ;;
esac

DEVICE_USERNAME="${DEVICE_USERNAME:-}"
if [ -n "${SOCIETY_ID:-}${DEVICE_ID:-}$DEVICE_USERNAME" ]; then
  : "${SOCIETY_ID:?Set SOCIETY_ID}"
  : "${DEVICE_ID:?Set DEVICE_ID}"
  DEVICE_USERNAME="${DEVICE_USERNAME:-device-${DEVICE_ID}}"
  case "$SOCIETY_ID$DEVICE_ID$DEVICE_USERNAME" in
    *[!a-zA-Z0-9_-]*) echo 'MQTT IDs and username must use letters, digits, underscores or hyphens' >&2; exit 1 ;;
  esac
  if [ "$DEVICE_USERNAME" = 'societyos-api' ]; then
    echo 'DEVICE_USERNAME is reserved for the API' >&2
    exit 1
  fi
fi
if [ "$add_device" = 1 ] && [ -z "$DEVICE_USERNAME" ]; then
  echo 'MQTT_ADD_DEVICE requires SOCIETY_ID and DEVICE_ID' >&2
  exit 1
fi

if [ "${DRY_RUN:-}" = "true" ] || [ "${DRY_RUN:-}" = "1" ]; then
  DIR="$(CDPATH= cd -- "$(dirname -- "$0")/../docker/mosquitto" && pwd)"
  echo "[DRY-RUN] Target mosquitto directory: $DIR"
  echo "[DRY-RUN] Would generate ACL configuration at $DIR/acl"
  if [ -n "$DEVICE_USERNAME" ]; then
    echo "[DRY-RUN] Isolated topic scope: society/$SOCIETY_ID/device/$DEVICE_ID/# for $DEVICE_USERNAME"
  else
    echo '[DRY-RUN] API identity only'
  fi
  echo "[DRY-RUN] Would run eclipse-mosquitto:2.1.2-alpine container to generate hashed password file $DIR/passwd"
  exit 0
fi

if [ "$add_device" = 0 ]; then
  : "${MQTT_API_PASSWORD:?Set MQTT_API_PASSWORD}"
fi
DEVICE_PASS=''
if [ -n "$DEVICE_USERNAME" ]; then
  DEVICE_PASS="${MQTT_DEVICE_PASSWORD:?Set MQTT_DEVICE_PASSWORD}"
fi

case "${MQTT_API_PASSWORD:-}$DEVICE_PASS" in
  *'
'*|*"$(printf '\r')"*) echo 'MQTT passwords must be single-line values' >&2; exit 1 ;;
esac

DIR="$(CDPATH= cd -- "$(dirname -- "$0")/../docker/mosquitto" && pwd)"

lock="$DIR/.mqtt-credentials"
if ! mkdir -m 700 "$lock"; then
  echo 'Cannot acquire broker credentials staging directory' >&2
  exit 1
fi
staging=
trap 'if [ -n "$staging" ]; then rm -rf "$staging"; fi; rmdir "$lock"' EXIT
# Use a fresh path for each container bind mount, while keeping one writer.
staging=$(mktemp -d "$DIR/.mqtt-credentials.XXXXXX")

if [ "$add_device" = 1 ]; then
  if [ ! -f "$DIR/acl" ] || [ -L "$DIR/acl" ] || [ ! -f "$DIR/passwd" ] || [ -L "$DIR/passwd" ]; then
    echo 'Adding a device requires existing broker passwd and acl files' >&2
    exit 1
  fi
else
  if [ -e "$DIR/acl" ] || [ -L "$DIR/acl" ] || [ -e "$DIR/passwd" ] || [ -L "$DIR/passwd" ]; then
    echo 'Broker credentials already exist. Use MQTT_ADD_DEVICE=1 to add a device.' >&2
    exit 1
  fi
  cat > "$staging/acl" <<ACL
# API service: publishes commands and reads device telemetry/acks.
user societyos-api
topic readwrite society/#
topic read \$SYS/#
ACL
fi

if [ -n "$DEVICE_USERNAME" ]; then
  cat >> "$staging/acl" <<ACL

# Isolated device identity for controller $DEVICE_ID in society $SOCIETY_ID.
# Least privilege: subscribe to its own commands, publish only its reports.
# No catch-all: device/<id>/# would let it publish onto its own command topic.
user $DEVICE_USERNAME
topic read society/$SOCIETY_ID/device/$DEVICE_ID/commands
topic write society/$SOCIETY_ID/device/$DEVICE_ID/acknowledgements
topic write society/$SOCIETY_ID/device/$DEVICE_ID/events
topic write society/$SOCIETY_ID/device/$DEVICE_ID/health
topic write society/$SOCIETY_ID/device/$DEVICE_ID/telemetry
ACL
fi

chmod 600 "$staging/acl"

{
  if [ "$add_device" = 0 ]; then
    printf '%s:%s\n' societyos-api "$MQTT_API_PASSWORD"
  fi
  if [ -n "$DEVICE_USERNAME" ]; then
    printf '%s:%s\n' "$DEVICE_USERNAME" "$DEVICE_PASS"
  fi
} | (
  unset MQTT_API_PASSWORD MQTT_DEVICE_PASSWORD
  docker run --rm -i --name "mqtttls-credentials-$$" \
    -v "$DIR:/broker-config" \
    eclipse-mosquitto:2.1.2-alpine \
    sh -c '
      set -e
      umask 077
      staging="$1/$3"
      add_device="$4"
      username="$5"
      credentials=$(mktemp "$2/mqtt-credentials.XXXXXX")
      trap '\''rm -f "$credentials"'\'' EXIT
      cat > "$credentials"
      if [ "$add_device" = 1 ]; then
        if grep -q "^$username:" "$1/passwd" ||
          awk -v user="$username" '\''$1 == "user" && $2 == user { found = 1 } END { exit !found }'\'' "$1/acl"; then
          echo "Broker identity already exists: $username" >&2
          exit 1
        fi
        cp -p "$1/acl" "$staging/previous-acl"
        {
          cat "$staging/previous-acl"
          cat "$staging/acl"
        } > "$staging/acl.next"
        mv "$staging/acl.next" "$staging/acl"
        awk 1 "$1/passwd" > "$staging/passwd"
      fi
      mosquitto_passwd -U "$credentials"
      cat "$credentials" >> "$staging/passwd"
      chown mosquitto:mosquitto "$staging/passwd" "$staging/acl"
      chmod 600 "$staging/passwd" "$staging/acl"
      if [ "$add_device" = 1 ]; then
        # Publish the ACL first. Until the new password exists, the identity cannot connect.
        mv -f "$staging/acl" "$1/acl"
        if ! mv -f "$staging/passwd" "$1/passwd"; then
          mv -f "$staging/previous-acl" "$1/acl"
          echo "Could not publish the new password file" >&2
          exit 1
        fi
        exit 0
      fi
      ln "$staging/acl" "$1/"
      if ! ln "$staging/passwd" "$1/"; then
        if [ "$staging/acl" -ef "$1/acl" ]; then rm -f "$1/acl"; fi
        echo "Could not publish broker credentials without replacing an existing file" >&2
        exit 1
      fi
    ' sh /broker-config /dev/shm "${staging##*/}" "$add_device" "$DEVICE_USERNAME"
)

echo "Wrote $DIR/passwd and $DIR/acl. Keep both files private and out of git."
