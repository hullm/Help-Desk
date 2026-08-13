#!/usr/bin/env bash
# Apply the schema and (re)provision the least-privilege application role.
#
#   tools/migrate.sh
#
# Safe to re-run: every migration is idempotent, and the grants below are recomputed
# from scratch each time. Run it after `docker compose up -d db` on a fresh deployment
# and after pulling any change that adds a migration.
#
# WHY A SEPARATE ROLE. The app connects as ${APP_DB_USER}, which holds DML on the
# existing tables and nothing else — no CREATE, no DROP, no ALTER. A SQL injection that
# gets past the parameterised queries still cannot drop a table or add one to exfiltrate
# through. The superuser in POSTGRES_USER is used only by this script.
#
# The bootstrap admin account is NOT created here. The app creates it on first boot from
# HD_BOOTSTRAP_ADMIN_EMAIL/PASSWORD, because the password must be scrypt-hashed by the
# same code that later verifies it, and that code is JavaScript.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$HERE"

if [[ ! -f .env ]]; then
  echo "error: $HERE/.env not found. Copy .env.example and fill it in." >&2
  exit 1
fi

set -a
# shellcheck source=/dev/null
source .env
set +a

: "${POSTGRES_DB:?not set in .env}"
: "${POSTGRES_USER:?not set in .env}"
: "${APP_DB_USER:?not set in .env}"
: "${APP_DB_PASSWORD:?not set in .env}"

CONTAINER=helpdesk-db

if ! docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null | grep -q true; then
  echo "error: $CONTAINER is not running. Start it with: docker compose up -d db" >&2
  exit 1
fi

# psql as the superuser, failing on the first error rather than plowing through.
psql_super() {
  docker exec -i -e PGPASSWORD="$DB_PASSWORD" "$CONTAINER" \
    psql -v ON_ERROR_STOP=1 -q -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"
}

echo "-- waiting for postgres --"
for _ in $(seq 1 30); do
  if docker exec "$CONTAINER" pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB" -q; then
    break
  fi
  sleep 1
done
docker exec "$CONTAINER" pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB" -q

echo "-- application role --"
# CREATE ROLE has no IF NOT EXISTS, hence the DO block. The password is set on every run
# so it always matches whatever .env currently holds — that is what keeps this script and
# the app's PGPASSWORD from drifting apart after a rotation.
psql_super <<SQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_DB_USER}') THEN
    CREATE ROLE ${APP_DB_USER} LOGIN;
    RAISE NOTICE 'created role ${APP_DB_USER}';
  END IF;
END
\$\$;
ALTER ROLE ${APP_DB_USER} WITH LOGIN PASSWORD '${APP_DB_PASSWORD}';
SQL

echo "-- migrations --"
for f in migrations/*.sql; do
  echo "   $f"
  psql_super -f - < "$f"
done

echo "-- grants --"
# Recomputed every run so a new table from a new migration is picked up without anyone
# having to remember to grant on it. DEFAULT PRIVILEGES covers tables created later by
# the superuser, but only for objects it creates AFTER the statement runs — so the
# explicit GRANT ON ALL above it is what actually covers this run's new tables.
psql_super <<SQL
GRANT CONNECT ON DATABASE ${POSTGRES_DB} TO ${APP_DB_USER};
GRANT USAGE ON SCHEMA public TO ${APP_DB_USER};

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_DB_USER};
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${APP_DB_USER};

ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${APP_DB_USER};
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO ${APP_DB_USER};

-- Explicitly withhold schema modification. Postgres 15+ already revokes CREATE on public
-- from PUBLIC, but say it out loud so an older base image cannot quietly widen this.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM ${APP_DB_USER};
SQL

echo
echo "-- verification --"
psql_super -Atc "
SELECT 'tables: ' || count(*) FROM information_schema.tables
 WHERE table_schema='public' AND table_type='BASE TABLE';"
psql_super -Atc "SELECT 'templates: ' || count(*) FROM email_templates;"
psql_super -Atc "SELECT 'priorities: ' || count(*) FROM priorities;"
psql_super -Atc "SELECT 'users: ' || count(*) FROM users;"

echo
echo "done. Now start the app:  docker compose up -d app"
