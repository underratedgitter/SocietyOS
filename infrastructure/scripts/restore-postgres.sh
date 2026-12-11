#!/usr/bin/env sh
set -eu

usage() {
  echo "Usage: $0 [--scratch CONTAINER | --production] <decrypted-dump>" >&2
  exit 2
}

scratch="societyos-restore-$$"
production=false
case "${1:-}" in
  --scratch) [ "$#" -eq 3 ] || usage; scratch=$2; shift 2 ;;
  --production)
    [ "${CONFIRM_RESTORE:-}" = yes ] || { echo 'Production restore requires CONFIRM_RESTORE=yes' >&2; exit 1; }
    production=true
    shift
    ;;
esac
# Older runbooks selected the production restore with CONFIRM_RESTORE=yes alone.
if [ "$production" = false ] && [ "${CONFIRM_RESTORE:-}" = yes ]; then
  echo 'CONFIRM_RESTORE=yes no longer selects a production restore. Pass --production to restore the live database, or unset CONFIRM_RESTORE for a scratch restore.' >&2
  exit 1
fi
[ "$#" -eq 1 ] || usage
if [ "$production" = false ]; then
  case "$scratch" in ''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9_.-]*) usage ;; esac
fi

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
export COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"
compose() { docker compose --env-file /dev/null --project-directory "$ROOT" "$@"; }
case "${DRY_RUN:-}" in
  1|true)
    if [ "$production" = true ]; then
      printf '[DRY-RUN] Production database restore. Compose files: %s\n' "$COMPOSE_FILE"
    else
      printf '[DRY-RUN] Restore into new scratch container %s. Compose files: %s\n' "$scratch" "$COMPOSE_FILE"
    fi
    exit 0
    ;;
esac
[ -s "$1" ] && [ -f "$1" ] || { echo "Missing or empty dump: $1" >&2; exit 1; }

# $@ is the command prefix that runs pg_restore inside the target container.
# A truncated or empty-database archive must never reach --clean.
verify_dump() {
  if ! toc=$("$@" pg_restore --list < "$dump"); then
    echo "Not a readable PostgreSQL custom-format dump: $dump" >&2
    return 1
  fi
  if ! printf '%s\n' "$toc" | grep -q ' TABLE '; then
    echo "Dump contains no tables, so it is empty or truncated: $dump" >&2
    return 1
  fi
}
dump=$1

if [ "$production" = true ]; then
  verify_dump compose exec -T postgres || exit 1
  compose stop api web
  if ! compose exec -T postgres sh -ec 'exec pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
    --clean --if-exists --no-owner --single-transaction --exit-on-error' < "$1"; then
    echo 'Restore failed. The transaction rolled back and api/web remain stopped.' >&2
    exit 1
  fi
  compose up -d api web
  exit
fi

# Only clean up the container returned by this run. A name collision must never
# attach to or delete an existing database container.
container=$(compose run -d --no-deps --name "$scratch" backup-restore)
trap 'docker rm -fv "$container" >/dev/null 2>&1 || true' EXIT
trap 'exit 1' HUP INT TERM
for attempt in $(seq 1 60); do
  # The entrypoint's temporary init server only listens on a Unix socket.
  if docker exec "$container" pg_isready -h 127.0.0.1 -U restore -d scratch >/dev/null 2>&1; then
    break
  fi
  if [ "$attempt" -eq 60 ]; then
    echo "Scratch PostgreSQL did not become ready: $scratch" >&2
    exit 1
  fi
  sleep 1
done
verify_dump docker exec -i "$container" || exit 1
docker exec -i "$container" pg_restore -U restore -d scratch \
  --no-owner --no-privileges --single-transaction --exit-on-error < "$1"
trap - EXIT
printf 'Restored into scratch container %s, database scratch\n' "$scratch"
