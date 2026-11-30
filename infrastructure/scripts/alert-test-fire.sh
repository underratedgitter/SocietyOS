#!/usr/bin/env sh
set -eu

alertmanager_url=${1:-http://127.0.0.1:62903}
test_id="$(date -u +%Y%m%dT%H%M%SZ)-$$"
jq -n --arg id "$test_id" '[{
  labels: {alertname: "SocietyOSSyntheticPage", severity: "critical", test_id: $id},
  annotations: {summary: ("SocietyOS paging drill " + $id), description: "Synthetic alert. Confirm receipt with the drill coordinator."},
  endsAt: (now + 180 | todateiso8601)
}]' |
  curl -fsS --noproxy 127.0.0.1,localhost --max-time 10 -o /dev/null \
    -H 'Content-Type: application/json' --data-binary @- --url "${alertmanager_url%/}/api/v2/alerts"
printf 'Alertmanager accepted paging drill %s. Confirm receipt with the on-call recipient.\n' "$test_id"
