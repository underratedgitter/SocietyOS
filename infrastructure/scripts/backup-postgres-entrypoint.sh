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
exec docker-entrypoint.sh "$@"
