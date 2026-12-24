#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
container="print-pantry-restore-test-$$-$RANDOM"
backup_volume="${container}-archive"
fail() { printf 'Restore integration test failed: %s\n' "$1" >&2; exit 1; }
engine="${CONTAINER_ENGINE:-docker}"
command -v "$engine" >/dev/null || fail "$engine is required to run this isolated PostgreSQL integration test."
docker() { command "$engine" "$@"; }

docker run -d --name "$container" -p 127.0.0.1::5432 \
  -e POSTGRES_PASSWORD=synthetic-only \
  -v "$script_dir:/app/scripts:ro" \
  -v "$script_dir/../packages/db/drizzle:/app/packages/db/drizzle:ro" \
  -v "$backup_volume:/backups" \
  postgres:17.6-bookworm >/dev/null ||
  fail "Could not start an isolated PostgreSQL 17 container."
trap 'docker rm -fv "$container" >/dev/null; docker volume rm "$backup_volume" >/dev/null' EXIT
port="$(docker port "$container" 5432/tcp)"
[[ "$port" =~ ^127\.0\.0\.1:([0-9]+)$ ]] || fail "Expected a single loopback PostgreSQL binding."
db_url="postgresql://postgres:synthetic-only@127.0.0.1:${BASH_REMATCH[1]}"

ready=false
for ((attempt = 0; attempt < 30; attempt++)); do
  if docker exec "$container" pg_isready -q -h 127.0.0.1 -U postgres -d postgres; then ready=true; break; fi
  sleep 1
done
[[ "$ready" == true ]] || fail "PostgreSQL fixture did not become ready."

docker exec "$container" createdb -U postgres print_pantry_restore_source_fixture ||
  fail "Could not create the isolated source database."
cd "$script_dir/.."
DATABASE_URL="$db_url/print_pantry_restore_source_fixture" node packages/db/dist/migrate.js
docker exec "$container" psql -X -q -v ON_ERROR_STOP=1 -U postgres \
  -d print_pantry_restore_source_fixture -f /app/scripts/restore-fixture.sql >/dev/null ||
  fail "Synthetic fixture setup failed."

run_verify() {
  docker exec \
    -e SOURCE_PGHOST=localhost -e SOURCE_PGPORT=5432 -e SOURCE_PGUSER=postgres \
    -e SOURCE_PGPASSWORD=synthetic-only \
    -e SOURCE_PGDATABASE="${SOURCE_PGDATABASE:-print_pantry_restore_source_fixture}" \
    -e RESTORE_PGHOST=localhost -e RESTORE_PGPORT=5432 -e RESTORE_PGUSER=postgres \
    -e RESTORE_PGPASSWORD=synthetic-only -e RESTORE_PGDATABASE=postgres \
    -e RESTORE_DATABASE_NAME="${RESTORE_DATABASE_NAME:-print_pantry_restore_fixture}" \
    -e BACKUP_FILE="${BACKUP_FILE:-/backups/fixture.dump}" \
    "$container" bash /app/scripts/verify-restore.sh
}
reject() {
  local expected="$1" output
  if output="$(run_verify 2>&1)"; then fail "Unsafe invocation succeeded: $expected."; fi
  [[ "$output" == *"$expected"* ]] || fail "Expected refusal ($expected), got: $output"
}

RESTORE_DATABASE_NAME=print_pantry_restore_source_fixture reject "Restore target resolves to the live source"
RESTORE_DATABASE_NAME=postgres reject "must be a new"
docker exec "$container" createdb -U postgres print_pantry_restore_existing
RESTORE_DATABASE_NAME=print_pantry_restore_existing reject "already exists"
docker exec "$container" psql -X -q -v ON_ERROR_STOP=1 -U postgres \
  -d print_pantry_restore_existing -c 'CREATE SCHEMA must_remain' >/dev/null
SOURCE_PGDATABASE=postgres reject "missing public.app_metadata"
docker exec "$container" createdb -U postgres -T print_pantry_restore_source_fixture print_pantry_restore_other_schema
docker exec "$container" psql -X -q -v ON_ERROR_STOP=1 -U postgres \
  -d print_pantry_restore_other_schema -c 'CREATE SCHEMA unrelated_app' >/dev/null
SOURCE_PGDATABASE=print_pantry_restore_other_schema reject "unrelated schemas"
docker exec "$container" psql -X -q -v ON_ERROR_STOP=1 -U postgres \
  -d print_pantry_restore_other_schema -c 'DROP SCHEMA unrelated_app; CREATE TABLE unrelated(id int)' >/dev/null
SOURCE_PGDATABASE=print_pantry_restore_other_schema reject "unrelated public tables"

ledger_fixture() {
  docker exec "$container" psql -X -q -v ON_ERROR_STOP=1 -U postgres \
    -d print_pantry_restore_ledger -c "$1" >/dev/null
}
docker exec "$container" createdb -U postgres -T print_pantry_restore_source_fixture print_pantry_restore_ledger
ledger_fixture "UPDATE drizzle.__drizzle_migrations SET hash='changed' WHERE id=2"
SOURCE_PGDATABASE=print_pantry_restore_ledger reject "migration ledger does not match"
ledger_fixture 'DELETE FROM drizzle.__drizzle_migrations WHERE id=(SELECT max(id) FROM drizzle.__drizzle_migrations)'
if migration_error="$(DATABASE_URL="$db_url/print_pantry_restore_ledger" node packages/db/dist/migrate.js 2>&1)"; then
  fail "Migrator accepted an altered intermediate migration."
fi
[[ "$migration_error" == *"migration history"* ]] || fail "Migrator did not reject invalid history before applying SQL."
ledger_fixture "DROP TABLE drizzle.__drizzle_migrations"
SOURCE_PGDATABASE=print_pantry_restore_ledger reject "missing the Drizzle migration ledger"

# Match the catalog row to generated library bytes and recover into a different directory.
docker exec "$container" bash -euc '
  dir=Synthetic/Gadgets/Lamp
  mkdir -p "/fixture/$dir" /restored
  printf "solid lamp\nendsolid lamp\n" > "/fixture/$dir/part.stl"
  touch -d @1700000000 "/fixture/$dir/part.stl"
  tar -C /fixture -cf /backups/library.tar .
  tar -C /restored -xf /backups/library.tar
'
DATABASE_URL="$db_url/print_pantry_restore_source_fixture" node scripts/restore-probe.mjs seed

run_verify
docker exec "$container" test -s /backups/fixture.dump ||
  fail "The private backup archive is missing."
[[ "$(docker exec "$container" stat -c '%a' /backups/fixture.dump)" == 600 ]] ||
  fail "The backup archive is not private to its owner."
if ! docker exec -i "$container" psql -X -q -v ON_ERROR_STOP=1 -U postgres \
  -d print_pantry_restore_fixture >/dev/null <<'SQL'
DO $$
BEGIN
  IF (SELECT value FROM app_metadata WHERE key = 'library_fixture') IS DISTINCT FROM 'synthetic-catalog-v1'
    OR (SELECT name FROM categories WHERE id = '00000000-0000-4000-8000-000000000001') IS DISTINCT FROM 'Gadgets'
    OR (SELECT notes FROM projects WHERE id = 1) IS DISTINCT FROM 'Keep this note'
    OR (SELECT tags FROM projects WHERE id = 1) IS DISTINCT FROM ARRAY['fixture', 'lamp']
    OR (SELECT kind FROM project_boundary_overrides WHERE relative_path = 'Synthetic/Gadgets/Lamp') IS DISTINCT FROM 'project'
    OR (SELECT count(*) FROM asset_versions) IS DISTINCT FROM 2
    OR (SELECT snapshot->>'fixture' FROM legacy_import_sessions) IS DISTINCT FROM 'restore'
    OR (SELECT snapshot->>'fixture' FROM library_reviews) IS DISTINCT FROM 'restore'
    OR (SELECT configuration->>'fixture' FROM site_ai_settings) IS DISTINCT FROM 'restore'
    OR (SELECT count(*) FROM users WHERE role IN ('operator', 'requester')) IS DISTINCT FROM 2
    OR NOT EXISTS (SELECT FROM pending_accounts WHERE username='awaiting-review' AND password_hash='synthetic-password-hash')
    OR NOT EXISTS (SELECT FROM pending_accounts WHERE username='invited-user' AND access='trusted'
                   AND token_hash='synthetic-token-hash' AND expires_at='2099-01-01')
    OR (SELECT count(*) FROM sessions WHERE token_hash = 'not-a-real-session-token-hash') IS DISTINCT FROM 1
    OR (SELECT status FROM print_requests WHERE id = '00000000-0000-4000-8000-000000000009') IS DISTINCT FROM 'queued'
    OR (SELECT quantity FROM print_requests WHERE id = '00000000-0000-4000-8000-000000000009') IS DISTINCT FROM 2
    OR (SELECT f.content_hash FROM print_request_files f JOIN asset_versions v ON v.id = f.version_id
        WHERE f.request_id = '00000000-0000-4000-8000-000000000009' AND v.content_hash = 'fixture-hash-v1') IS DISTINCT FROM 'fixture-hash-v1'
    OR (SELECT string_agg(action, ',' ORDER BY id) FROM print_request_history) IS DISTINCT FROM 'submit,approve,select_next'
    OR (SELECT revision FROM request_queue_state WHERE id = 1) IS DISTINCT FROM 3
    OR (SELECT selected_next_id FROM request_queue_state WHERE id = 1) IS DISTINCT FROM '00000000-0000-4000-8000-000000000009'
    OR NOT EXISTS (SELECT 1 FROM drizzle.__drizzle_migrations)
  THEN RAISE EXCEPTION 'Restore did not preserve synthetic fixture values and references'; END IF;
END $$;
SQL
then
  fail "Restored synthetic metadata, accounts, versions, requests, history or queue state differ."
fi
restored_record="$(docker exec "$container" psql -X -qAt -F '|' -v ON_ERROR_STOP=1 -U postgres \
  -d print_pantry_restore_fixture -c 'SELECT a.relative_path, v.content_hash, v.size_bytes FROM assets a JOIN asset_versions v ON v.id=a.current_version_id')"
IFS='|' read -r path hash size <<< "$restored_record"
[[ "$path" == Synthetic/Gadgets/Lamp/part.stl &&
  "$(docker exec "$container" sha256sum "/restored/$path")" == "$hash  /restored/$path" &&
  "$(docker exec "$container" stat -c %s "/restored/$path")" == "$size" ]] ||
  fail "Restored catalog version does not match restored library bytes."
docker exec "$container" tar -C /restored -cf - . |
  DATABASE_URL="$db_url/print_pantry_restore_fixture" node scripts/restore-probe.mjs download

BACKUP_FILE=/backups/another.dump reject "already exists"
BACKUP_FILE=/backups/fixture.dump RESTORE_DATABASE_NAME=print_pantry_restore_new reject "never overwritten"
[[ "$(docker exec "$container" psql -X -qAt -U postgres -d print_pantry_restore_existing \
  -c "SELECT count(*) FROM pg_namespace WHERE nspname = 'must_remain'")" == 1 ]] ||
  fail "An existing target was modified."
printf 'Isolated PostgreSQL 17 backup/restore, library bytes and refusal checks passed.\n'
