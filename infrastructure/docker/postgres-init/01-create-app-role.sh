#!/bin/sh
set -eu

: "${APP_DB_USER:?APP_DB_USER is required}"
: "${MIGRATOR_DB_USER:?MIGRATOR_DB_USER is required}"
: "${APP_DB_PASSWORD_FILE:?APP_DB_PASSWORD_FILE is required}"
: "${MIGRATOR_DB_PASSWORD_FILE:?MIGRATOR_DB_PASSWORD_FILE is required}"

if [ ! -r "$APP_DB_PASSWORD_FILE" ]; then
  echo "Application database password secret is not readable" >&2
  exit 1
fi

if [ ! -r "$MIGRATOR_DB_PASSWORD_FILE" ]; then
  echo "Migrator database password secret is not readable" >&2
  exit 1
fi

app_password="$(tr -d '\r\n' < "$APP_DB_PASSWORD_FILE")"
migrator_password="$(tr -d '\r\n' < "$MIGRATOR_DB_PASSWORD_FILE")"

validate_hex_secret() {
  secret_name="$1"
  secret_value="$2"

  case "$secret_value" in
    ''|*[!a-fA-F0-9]*)
      echo "$secret_name must contain only hexadecimal characters" >&2
      exit 1
      ;;
  esac
}

validate_hex_secret APP_DB_PASSWORD "$app_password"
validate_hex_secret MIGRATOR_DB_PASSWORD "$migrator_password"

psql \
  --set=ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" \
  --set=app_user="$APP_DB_USER" \
  --set=app_password="$app_password" \
  --set=migrator_user="$MIGRATOR_DB_USER" \
  --set=migrator_password="$migrator_password" <<'SQL'
SELECT format(
  'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L',
  :'app_user',
  :'app_password'
) \gexec

SELECT format(
  'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L',
  :'migrator_user',
  :'migrator_password'
) \gexec

SELECT format(
  'ALTER DATABASE %I OWNER TO %I',
  current_database(),
  :'migrator_user'
) \gexec

SELECT format(
  'ALTER SCHEMA public OWNER TO %I',
  :'migrator_user'
) \gexec

SELECT format(
  'REVOKE CREATE ON DATABASE %I FROM %I',
  current_database(),
  :'app_user'
) \gexec

REVOKE CREATE ON SCHEMA public FROM PUBLIC;

SELECT format(
  'REVOKE CREATE ON SCHEMA public FROM %I',
  :'app_user'
) \gexec

SELECT format(
  'GRANT CONNECT ON DATABASE %I TO %I',
  current_database(),
  :'app_user'
) \gexec

SELECT format(
  'GRANT USAGE ON SCHEMA public TO %I',
  :'app_user'
) \gexec

SELECT format(
  'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO %I',
  :'app_user'
) \gexec

SELECT format(
  'GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO %I',
  :'app_user'
) \gexec

SELECT format(
  'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I',
  :'migrator_user',
  :'app_user'
) \gexec

SELECT format(
  'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO %I',
  :'migrator_user',
  :'app_user'
) \gexec
SELECT format(
  'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE USAGE ON TYPES FROM PUBLIC',
  :'migrator_user'
) \gexec

SELECT format(
  'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT USAGE ON TYPES TO %I',
  :'migrator_user',
  :'app_user'
) \gexec
SQL