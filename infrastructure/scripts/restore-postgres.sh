#!/usr/bin/env sh
set -eu

# Usage:
#   CONFIRM_RESTORE=yes sh infrastructure/scripts/restore-postgres.sh backups/societyos-....dump
#
# DESTRUCTIVE: drops and recreates objects in the target database. Stop the API
# first and take a fresh backup before restoring.

if [ "${CONFIRM_RESTORE:-}" != "yes" ]; then
  echo "Refusing to restore without CONFIRM_RESTORE=yes" >&2
  exit 1
fi
if [ "$#" -ne 1 ]; then
  echo "Usage: CONFIRM_RESTORE=yes sh infrastructure/scripts/restore-postgres.sh <dump-file>" >&2
  exit 1
fi
if [ ! -f "$1" ] && [ "${DRY_RUN:-}" != "true" ] && [ "${DRY_RUN:-}" != "1" ]; then
  echo "Dump file not found: $1" >&2
  exit 1
fi

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
cd "$ROOT"

COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"
DUMP="$1"

if [ "${DRY_RUN:-}" = "true" ] || [ "${DRY_RUN:-}" = "1" ]; then
  echo "[DRY-RUN] Target dump file: $DUMP"
  echo "[DRY-RUN] Target database: ${POSTGRES_DB:-<container POSTGRES_DB>} as user ${POSTGRES_USER:-<container POSTGRES_USER>}"
  echo "[DRY-RUN] Target compose file: $COMPOSE_FILE"
  echo "[DRY-RUN] Would execute: docker compose -f $COMPOSE_FILE stop api web"
  echo "[DRY-RUN] Would execute: pg_restore -U ${POSTGRES_USER:-<container POSTGRES_USER>} -d ${POSTGRES_DB:-<container POSTGRES_DB>} --clean --if-exists --no-owner --single-transaction --exit-on-error < $DUMP"
  echo "[DRY-RUN] Would execute: docker compose -f $COMPOSE_FILE up -d api web"
  exit 0
fi

# Resolve unset targets from the running service, which owns these settings.
POSTGRES_USER="${POSTGRES_USER:-$(docker compose -f "$COMPOSE_FILE" exec -T postgres printenv POSTGRES_USER)}"
POSTGRES_DB="${POSTGRES_DB:-$(docker compose -f "$COMPOSE_FILE" exec -T postgres printenv POSTGRES_DB)}"
: "${POSTGRES_USER:?Missing PostgreSQL user}" "${POSTGRES_DB:?Missing PostgreSQL database}"

# Writers must be stopped; restoring under a live API interleaves its writes
# with the restore. A no-op if they are already stopped, so do not mask errors.
docker compose -f "$COMPOSE_FILE" stop api web
# One transaction: any error rolls back to the pre-restore state instead of
# leaving a half-dropped schema behind.
if ! docker compose -f "$COMPOSE_FILE" exec -T postgres \
  pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists --no-owner \
  --single-transaction --exit-on-error < "$DUMP"; then
  echo "Restore failed and was rolled back; api and web are left stopped." >&2
  echo "Fix the cause, then rerun or start them with: docker compose -f $COMPOSE_FILE up -d api web" >&2
  exit 1
fi
docker compose -f "$COMPOSE_FILE" up -d api web

echo "Restore complete. Run the readiness probe and a smoke test before reopening."
