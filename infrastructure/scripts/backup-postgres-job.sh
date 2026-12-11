#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

case "$1" in
  base)
    exec 9>/run/postgres-backup/base.lock
    flock -n 9 || { echo 'A base backup is already running' >&2; exit 1; }
    export PGHOST=/var/run/postgresql PGUSER="$POSTGRES_USER" PGDATABASE="$POSTGRES_DB"
    wal-g backup-push "$PGDATA"
    wal-g delete retain FULL "$2" --use-sentinel-time --confirm
    exit
    ;;
  fetch)
    # st cat emits the stored bytes without decryption or decompression.
    exec wal-g st cat "$2"
    ;;
  logical) ;;
  *) exit 2 ;;
esac

umask 077
work=$(mktemp -d)
export GNUPGHOME="$work"
trap 'gpgconf --kill all; rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM

gpg --batch --import "$WALG_PGP_KEY_PATH"
recipient=$(gpg --batch --with-colons --list-keys | awk -F: '$1 == "fpr" && !seen++ {print $10}')
[[ -n "$recipient" ]]
stamp=$(date -u +%Y%m%dT%H%M%SZ)
object="logical/societyos-$stamp-${work##*.}.dump.gpg"

# Pipefail prevents upload when either pg_dump or encryption fails. Only the
# ciphertext is ever written to disk. Publish a unique key before pruning.
pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom --no-owner |
  gpg --batch --trust-model always --recipient "$recipient" --compress-algo none \
    --output "$work/backup.gpg" --encrypt
wal-g st put --no-compress --no-encrypt "$work/backup.gpg" "$object" >&2
printf '%s\n' "$object"

cutoff=$(date -u -d "@$(( $(date +%s) - 10#$2 * 86400 ))" +%Y%m%dT%H%M%SZ)
wal-g st ls logical/ |
  while read -r kind size date time offset zone name rest; do
    if [[ "$kind" == obj && "$name" =~ ^societyos-([0-9]{8}T[0-9]{6}Z)-[[:alnum:]]+\.dump\.gpg$ &&
          "${BASH_REMATCH[1]}" < "$cutoff" && "logical/$name" != "$object" ]]; then
      wal-g st rm "logical/$name" >&2
    fi
  done
