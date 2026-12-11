#!/usr/bin/env sh
set -eu
case "${WALG_S3_PREFIX:-}" in
  s3://?*/?*) ;;
  *) echo 'Set BACKUP_S3_URI to s3://<bucket>/<cluster-prefix>' >&2; exit 1 ;;
esac

# Compose mounts file secrets with the host's ownership and mode. Give the
# PostgreSQL OS user read access without changing the host files.
install -d -o postgres -g postgres -m 0700 /run/postgres-backup
install -o postgres -g postgres -m 0400 /run/secrets/backup_s3_credentials "$AWS_SHARED_CREDENTIALS_FILE"
if ! grep -qx -- '-----BEGIN PGP PUBLIC KEY BLOCK-----' /run/secrets/backup_public_key ||
   grep -q -- 'PRIVATE KEY BLOCK' /run/secrets/backup_public_key; then
  echo 'backup_public_key must contain an ASCII-armored OpenPGP public key' >&2
  exit 1
fi
install -o postgres -g postgres -m 0400 /run/secrets/backup_public_key "$WALG_PGP_KEY_PATH"

# docker-entrypoint.sh starts a temporary server with archive_command enabled
# while it initializes an empty data directory. A new cluster restarts at the
# first WAL segment, so it must never archive into a prefix that already holds
# another cluster's WAL, base backups or logical dumps.
if [ ! -s "$PGDATA/PG_VERSION" ]; then
  for dir in wal_005/ basebackups_005/ logical/; do
    if ! listing=$(wal-g st ls "$dir"); then
      echo "Cannot list $WALG_S3_PREFIX/$dir to check that the prefix is unused" >&2
      exit 1
    fi
    if printf '%s\n' "$listing" | grep -Eq '^(obj|dir) '; then
      echo "BACKUP_S3_URI prefix $WALG_S3_PREFIX is already in use ($dir). A new cluster needs a new prefix; set a new BACKUP_S3_URI." >&2
      exit 1
    fi
  done
fi
exec docker-entrypoint.sh "$@"
