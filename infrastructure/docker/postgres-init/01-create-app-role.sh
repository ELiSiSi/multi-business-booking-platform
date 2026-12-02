#!/bin/sh
set -eu

: "${APP_DB_USER:?APP_DB_USER is required}"
: "${APP_DB_PASSWORD_FILE:?APP_DB_PASSWORD_FILE is required}"

if [ ! -r "$APP_DB_PASSWORD_FILE" ]; then
  echo "Application database password secret is not readable" >&2
  exit 1
fi

app_password="$(tr -d '\r\n' < "$APP_DB_PASSWORD_FILE")"
case "$app_password" in
  ''|*[!a-fA-F0-9]*)
    echo "Application database password must be hexadecimal" >&2
    exit 1
    ;;
esac

psql \
  --set=ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" \
  --set=app_user="$APP_DB_USER" \
  --set=app_password="$app_password" <<'SQL'
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'app_user', :'app_password') \gexec
SELECT format('ALTER DATABASE %I OWNER TO %I', current_database(), :'app_user') \gexec
SQL
