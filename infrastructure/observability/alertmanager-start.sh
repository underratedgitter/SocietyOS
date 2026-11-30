#!/bin/sh
set -eu

webhook=/run/secrets/alertmanager_webhook_url
# Pages carry incident details, so plain HTTP is only for the test sink.
scheme='https'
if [ "${ALERTMANAGER_ALLOW_INSECURE_WEBHOOK:-}" = 1 ]; then
  scheme='https?'
fi
if [ ! -r "$webhook" ] || ! awk -v scheme="$scheme" '
  NR == 1 && $0 ~ "^" scheme "://[^/?#[:space:]]+" && !/[[:space:][:cntrl:]]/ {valid=1}
  END {exit !(NR == 1 && valid)}
' "$webhook"; then
  echo 'alertmanager_webhook_url must contain one https:// webhook URL readable by Alertmanager' >&2
  exit 1
fi

umask 077
config=$(mktemp)
{
  cat /etc/alertmanager/alertmanager.yml
  printf '    email_configs:\n'
  sed 's/^/      /' /run/secrets/alertmanager_email_config
} > "$config"
if ! /bin/amtool check-config "$config" >/dev/null 2>&1; then
  echo 'Invalid Alertmanager configuration. Check the mounted routing and SMTP settings.' >&2
  exit 1
fi
for alert in SocietyOSSyntheticPage SocietyOSApiDown; do
  if ! /bin/amtool config routes test --config.file="$config" --verify.receivers=on-call \
      "alertname=$alert" severity=critical >/dev/null 2>&1; then
    echo "Alertmanager must route $alert to on-call" >&2
    exit 1
  fi
done

if [ "${1:-}" = --check ]; then
  rm -f "$config"
  exit 0
fi
exec /bin/alertmanager --config.file="$config" "$@"
