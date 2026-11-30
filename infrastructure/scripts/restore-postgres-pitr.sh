#!/usr/bin/env sh
set -eu

if [ "$#" -ne 2 ] || ! printf '%s\n' "$1" | grep -Eq '^base_[0-9A-F]{24}$' ||
   ! printf '%s\n' "$2" | grep -Eq '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?Z$'; then
  echo 'Usage: restore-postgres-pitr base_<WAL segment> YYYY-MM-DDTHH:MM:SS[.fraction]Z' >&2
  exit 2
fi
: "${WALG_S3_PREFIX:?Set the S3 prefix for the archived cluster}"
: "${PGDATA:?Set PGDATA to an empty scratch volume}"
target=$(printf '%s\n' "$2" | sed 's/T/ /; s/Z$/+00/')
existing=$(find "$PGDATA" -mindepth 1 -maxdepth 1 -print -quit)
if [ -n "$existing" ]; then
  echo 'PITR requires an empty PostgreSQL data directory' >&2
  exit 1
fi

install -d -o postgres -g postgres -m 0700 "$PGDATA" /run/postgres-backup
export AWS_SHARED_CREDENTIALS_FILE=/run/postgres-backup/credentials
export WALG_PGP_KEY_PATH=/run/postgres-backup/private.asc
install -o postgres -g postgres -m 0400 /run/secrets/backup_s3_credentials "$AWS_SHARED_CREDENTIALS_FILE"
install -o postgres -g postgres -m 0400 /run/secrets/backup_private_key "$WALG_PGP_KEY_PATH"
if [ -f /run/secrets/backup_key_passphrase ]; then
  export WALG_PGP_KEY_PASSPHRASE="$(cat /run/secrets/backup_key_passphrase)"
fi
gosu postgres wal-g backup-fetch "$PGDATA" "$1"
# Force archive recovery even if the source cluster was itself restored.
rm -f "$PGDATA/standby.signal"
gosu postgres touch "$PGDATA/recovery.signal"
exec gosu postgres postgres -c "listen_addresses=" -c archive_mode=off -c hot_standby=on \
  -c "restore_command=wal-g wal-fetch '%f' '%p'" -c "recovery_target_time=$target" \
  -c recovery_target_action=pause
