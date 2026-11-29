#!/bin/sh
set -eu

base_url="${1:-http://127.0.0.1:62080}"
health=$(curl -sS -o /dev/null -w '%{http_code}' "$base_url/healthz")
if [ "$health" != 200 ]; then
  printf 'Expected 200 for /healthz, got %s\n' "$health" >&2
  exit 1
fi
for path in /metrics /api/v1/metrics; do
  status=$(curl -sS -o /dev/null -w '%{http_code}' "$base_url$path")
  case "$status" in
    403|404) printf '%s %s\n' "$path" "$status" ;;
    *) printf 'Expected 403 or 404 for %s, got %s\n' "$path" "$status" >&2; exit 1 ;;
  esac
done
