#!/usr/bin/env sh
set -eu

usage() {
  echo "Usage: $0 [--base | --fetch logical/<object>.dump.gpg]" >&2
  exit 2
}

job=logical
value=${RETENTION_DAYS:-30}
case "$#:${1:-}" in
  0:) ;;
  1:--base) job=base; value=${PITR_RETAIN_FULL:-31} ;;
  2:--fetch)
    job=fetch
    value=$2
    if ! printf '%s\n' "$value" | grep -Eq '^logical/societyos-[0-9]{8}T[0-9]{6}Z-[[:alnum:]]+\.dump\.gpg$'; then
      usage
    fi
    ;;
  *) usage ;;
esac
if [ "$job" != fetch ] && ! printf '%s\n' "$value" | grep -Eq '^[1-9][0-9]{0,3}$'; then
  echo 'Retention must be a positive integer (1–9999)' >&2
  exit 2
fi
if [ "$job" = base ] && [ "$value" -lt 2 ]; then
  echo 'PITR_RETAIN_FULL must keep at least two full backups' >&2
  exit 2
fi

cd "$(dirname "$0")/../.."
export COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"
case "${DRY_RUN:-}" in
  1|true) printf '[DRY-RUN] %s backup (%s), Compose files: %s\n' "$job" "$value" "$COMPOSE_FILE"; exit 0 ;;
esac
exec docker compose --env-file /dev/null exec -T --user postgres postgres backup-postgres-job "$job" "$value"
