#!/usr/bin/env sh
set -eu

# Creates or updates the non-owner PostgreSQL role the API connects as, so that
# row-level security applies to it (docs/RLS.md). Safe to re-run: it resets the
# role's attributes and password and re-applies the grants.
#
# The role gets LOGIN, NOBYPASSRLS, CONNECT on the database and DML on the
# application tables and sequences, including tables later migrations create.
# It does not own anything and cannot read _prisma_migrations.
#
# Passwords never appear in process arguments. The app role password comes from
# APP_DB_PASSWORD_FILE, or from standard input when that is unset, and reaches
# psql inside the SQL it reads on standard input.
#
# Compose (default): runs psql in the postgres service over its local socket.
#   APP_DB_PASSWORD_FILE=infrastructure/docker/secrets/postgres_app_password \
#     sh infrastructure/scripts/setup-postgres-app-role.sh
#
# Direct (PGHOST set, e.g. CI or managed PostgreSQL): the owner password comes
# from OWNER_PASSWORD_FILE and is handed to psql through a private PGPASSFILE.
#   PGHOST=localhost PGPORT=5432 POSTGRES_USER=societyos POSTGRES_DB=societyos \
#     OWNER_PASSWORD_FILE=/run/owner-password APP_DB_PASSWORD_FILE=/run/app-password \
#     sh infrastructure/scripts/setup-postgres-app-role.sh
#
# CREATE/ALTER ROLE ... PASSWORD is sent as SQL. If the server logs statements
# (log_statement = 'ddl' or 'all'), the password can reach the server log.

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
cd "$ROOT"

COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"
APP_DB_USER="${APP_DB_USER:-societyos_app}"

case "$APP_DB_USER" in
  ''|[0-9]*|*[!a-z0-9_]*)
    echo "APP_DB_USER must match [a-z_][a-z0-9_]*" >&2
    exit 1
    ;;
esac

# Reads a one-line secret from a regular file ($1) or, with no file, from stdin.
read_secret() {
  if [ -n "$1" ]; then
    if [ ! -f "$1" ] || [ -L "$1" ]; then
      echo "Secret file must be a regular file: $1" >&2
      exit 1
    fi
    value="$(cat -- "$1")"
  elif [ ! -t 0 ]; then
    value="$(cat)"
  else
    echo "Provide the app role password via APP_DB_PASSWORD_FILE or standard input" >&2
    exit 1
  fi
  case "$value" in
    ''|*"$(printf '\r')"*|*'
'*)
      echo "Passwords must be a single nonempty line" >&2
      exit 1
      ;;
  esac
  printf '%s' "$value"
}

app_password="$(read_secret "${APP_DB_PASSWORD_FILE:-}")"

if [ "${DRY_RUN:-}" = "true" ] || [ "${DRY_RUN:-}" = "1" ]; then
  if [ -n "${PGHOST:-}" ]; then
    echo "[DRY-RUN] Would configure role $APP_DB_USER on ${PGHOST}:${PGPORT:-5432}/${POSTGRES_DB:-societyos}"
  else
    echo "[DRY-RUN] Would configure role $APP_DB_USER in the postgres service of $COMPOSE_FILE"
  fi
  exit 0
fi

# psql variables: inside single quotes psql treats \ as an escape and '' as a quote.
psql_quote() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e "s/'/''/g"
}

emit_sql() {
  printf "\\\\set app_user '%s'\n" "$APP_DB_USER"
  printf "\\\\set app_password '%s'\n" "$(psql_quote "$app_password")"
  cat <<'SQL'
\set ON_ERROR_STOP on
SELECT format(
  CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app_user')
    THEN 'ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L'
    ELSE 'CREATE ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L'
  END, :'app_user', :'app_password') \gexec
\unset app_password
SELECT format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), :'app_user') \gexec
SELECT format('GRANT USAGE ON SCHEMA %I TO %I', current_schema(), :'app_user') \gexec
SELECT format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO %I', current_schema(), :'app_user') \gexec
SELECT format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO %I', current_schema(), :'app_user') \gexec
SELECT format('REVOKE ALL ON TABLE %I.%I FROM %I', current_schema(), '_prisma_migrations', :'app_user')
  WHERE to_regclass(format('%I.%I', current_schema(), '_prisma_migrations')) IS NOT NULL \gexec
-- Tables and sequences that later migrations create as this owner.
SELECT format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I', current_schema(), :'app_user') \gexec
SELECT format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO %I', current_schema(), :'app_user') \gexec
SQL
}

if [ -n "${PGHOST:-}" ]; then
  owner_user="${POSTGRES_USER:-societyos}"
  owner_db="${POSTGRES_DB:-societyos}"
  owner_port="${PGPORT:-5432}"
  : "${OWNER_PASSWORD_FILE:?Direct mode needs OWNER_PASSWORD_FILE}"
  owner_password="$(read_secret "$OWNER_PASSWORD_FILE")"
  pgpass="$(mktemp "${TMPDIR:-/tmp}/societyos-pgpass.XXXXXX")"
  trap 'rm -f "$pgpass"' EXIT HUP INT TERM
  chmod 600 "$pgpass"
  # .pgpass fields escape \ and : with a backslash.
  printf '%s:%s:%s:%s:%s\n' '*' '*' '*' "$owner_user" \
    "$(printf '%s' "$owner_password" | sed -e 's/\\/\\\\/g' -e 's/:/\\:/g')" > "$pgpass"
  unset owner_password
  emit_sql | PGPASSFILE="$pgpass" psql -X -q -w -h "$PGHOST" -p "$owner_port" -U "$owner_user" -d "$owner_db"
else
  POSTGRES_USER="${POSTGRES_USER:-$(docker compose -f "$COMPOSE_FILE" exec -T postgres printenv POSTGRES_USER)}"
  POSTGRES_DB="${POSTGRES_DB:-$(docker compose -f "$COMPOSE_FILE" exec -T postgres printenv POSTGRES_DB)}"
  : "${POSTGRES_USER:?Missing PostgreSQL user}" "${POSTGRES_DB:?Missing PostgreSQL database}"
  emit_sql | docker compose -f "$COMPOSE_FILE" exec -T postgres psql -X -q -U "$POSTGRES_USER" -d "$POSTGRES_DB"
fi

unset app_password
echo "Configured PostgreSQL role $APP_DB_USER (LOGIN, NOBYPASSRLS, DML only)."
