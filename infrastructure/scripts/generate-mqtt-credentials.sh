#!/usr/bin/env sh
set -eu

# Usage:
#   MQTT_API_PASSWORD='...' \
#     sh infrastructure/scripts/generate-mqtt-credentials.sh
# Optionally provision a device with SOCIETY_ID, DEVICE_ID and MQTT_DEVICE_PASSWORD.
#
# Both files end up owned by the broker's mosquitto user (uid 1883) with mode
# 600: the broker drops root and must still read them (e.g. on SIGHUP), and
# mosquitto 2.x warns or refuses when they are owned by someone else.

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

: "${MQTT_API_PASSWORD:?Set MQTT_API_PASSWORD}"
DEVICE_PASS=''
if [ -n "$DEVICE_USERNAME" ]; then
  DEVICE_PASS="${MQTT_DEVICE_PASSWORD:?Set MQTT_DEVICE_PASSWORD}"
fi

case "$MQTT_API_PASSWORD$DEVICE_PASS" in
  *'
'*|*"$(printf '\r')"*) echo 'MQTT passwords must be single-line values' >&2; exit 1 ;;
esac

DIR="$(CDPATH= cd -- "$(dirname -- "$0")/../docker/mosquitto" && pwd)"

staging="$DIR/.mqtt-credentials"
if ! mkdir -m 700 "$staging"; then
  echo 'Cannot acquire broker bootstrap staging directory' >&2
  exit 1
fi
trap 'rm -f "$staging/passwd" "$staging/acl"; rmdir "$staging"' EXIT
if [ -e "$DIR/acl" ] || [ -L "$DIR/acl" ] || [ -e "$DIR/passwd" ] || [ -L "$DIR/passwd" ]; then
  echo 'Broker credentials already exist. Update individual users and ACLs instead.' >&2
  exit 1
fi

cat > "$staging/acl" <<ACL
# API service: publishes commands and reads device telemetry/acks.
user societyos-api
topic readwrite society/#
topic read \$SYS/#
ACL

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
  printf '%s:%s\n' societyos-api "$MQTT_API_PASSWORD"
  if [ -n "$DEVICE_USERNAME" ]; then
    printf '%s:%s\n' "$DEVICE_USERNAME" "$DEVICE_PASS"
  fi
} | (
  unset MQTT_API_PASSWORD MQTT_DEVICE_PASSWORD
  docker run --rm -i \
    -v "$DIR:/broker-config" \
    eclipse-mosquitto:2.1.2-alpine \
    sh -c '
      set -e
      umask 077
      staging="$1/.mqtt-credentials"
      credentials=$(mktemp "$2/mqtt-credentials.XXXXXX")
      trap '\''rm -f "$credentials"'\'' EXIT
      cat > "$credentials"
      mosquitto_passwd -U "$credentials"
      cat "$credentials" > "$staging/passwd"
      chown mosquitto:mosquitto "$staging/passwd" "$staging/acl"
      chmod 600 "$staging/passwd" "$staging/acl"
      ln "$staging/acl" "$1/"
      if ! ln "$staging/passwd" "$1/"; then
        if [ "$staging/acl" -ef "$1/acl" ]; then rm -f "$1/acl"; fi
        echo "Could not publish broker credentials without replacing an existing file" >&2
        exit 1
      fi
    ' sh /broker-config /dev/shm
)

echo "Wrote $DIR/passwd and $DIR/acl. Keep both files private and out of git."
