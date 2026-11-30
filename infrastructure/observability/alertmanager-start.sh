#!/bin/sh
set -eu

webhook=/run/secrets/alertmanager_webhook_url
if [ ! -r "$webhook" ] || ! awk '
  NR == 1 && $0 ~ "^https?://[^/?#[:space:]]+" && !/[[:space:][:cntrl:]]/ {valid=1}
  END {exit !(NR == 1 && valid)}
' "$webhook"; then
  echo 'alertmanager_webhook_url must contain one HTTP(S) webhook URL readable by Alertmanager' >&2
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
