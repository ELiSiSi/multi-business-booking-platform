#!/bin/sh
set -eu

read_secret() {
  secret_file="$1"
  if [ ! -r "$secret_file" ]; then
    echo "Required secret file is not readable: $secret_file" >&2
    exit 1
  fi
  cat "$secret_file"
}

validate_hex_secret() {
  secret_name="$1"
  secret_value="$2"
  case "$secret_value" in
    ''|*[!a-fA-F0-9]*)
      echo "$secret_name must contain only hexadecimal characters (generate it with the supplied script)" >&2
      exit 1
      ;;
  esac
}

if [ -n "${DATABASE_PASSWORD_FILE:-}" ]; then
  database_password="$(read_secret "$DATABASE_PASSWORD_FILE" | tr -d '\r\n')"
  validate_hex_secret DATABASE_PASSWORD "$database_password"
  export DATABASE_URL="postgresql://${POSTGRES_USER:?POSTGRES_USER is required}:${database_password}@postgres:5432/${POSTGRES_DB:?POSTGRES_DB is required}"
fi

if [ -n "${REDIS_PASSWORD_FILE:-}" ]; then
  redis_password="$(read_secret "$REDIS_PASSWORD_FILE" | tr -d '\r\n')"
  validate_hex_secret REDIS_PASSWORD "$redis_password"
  export REDIS_URL="redis://default:${redis_password}@redis:6379"
fi

if [ -n "${ACCESS_TOKEN_PRIVATE_KEY_FILE:-}" ]; then
  export ACCESS_TOKEN_PRIVATE_KEY="$(read_secret "$ACCESS_TOKEN_PRIVATE_KEY_FILE")"
fi

if [ -n "${ACCESS_TOKEN_PUBLIC_KEY_FILE:-}" ]; then
  export ACCESS_TOKEN_PUBLIC_KEY="$(read_secret "$ACCESS_TOKEN_PUBLIC_KEY_FILE")"
fi

exec "$@"
