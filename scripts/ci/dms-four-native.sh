#!/usr/bin/env bash
# Run with bash from the Engineering workflow on an Ubuntu runner with Docker.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../supabase"

# Only expose the tested SQL to the server. Preserve the relative paths used by \ir.
files=(
  migrations/20261210090000_dms_scheduled_service_filing.sql
  tests/dms-four-service-policy.sql
  tests/dms-four-service-fixture.sql
  tests/dms-four-exact-original-scope.sql
  migrations/20261210083500_dms_lifecycle_exact_match_scope.sql
  tests/dms-four-fixture.sql
  tests/dms-four-checks.sql
  tests/dms-four-controls-checks.sql
  tests/dms-four-queue-checks.sql
  tests/dms-four-retained-checks.sql
  tests/dms-four-exact-review.native.sql
  migrations/20261203084542_dms_independent_intake_review.sql
  migrations/20261203111944_dms_four_agent_controls.sql
  migrations/20261203112000_dms_four_agent_queue.sql
  migrations/20261203112100_dms_four_fenced_native_fill.sql
  migrations/20261203120003_dms_exact_independent_review.sql
)
mounts=()
for file in "${files[@]}"; do
  if [[ ! -s "$file" || -L "$file" ]]; then
    echo "Expected a nonempty SQL file at $file" >&2
    exit 1
  fi
  mounts+=(--mount "type=bind,src=$PWD/$file,dst=/sql/$file,readonly")
done
sha256sum "${files[@]}"

# Match the native PG17.10 lab and use the same image ID for all runs.
image=postgres:17.10-bookworm
docker pull "$image"
image_id=$(docker image inspect --format '{{.Id}}' "$image")
echo "PostgreSQL test image $image_id"

# All suites require a fresh dms_four_agents_test and create cluster-wide roles.
for suite in exact-match queue-and-fill exact-review service-policy; do
  echo "Running DMS native suite $suite"
  docker run --rm -i --network none --user postgres --cap-drop ALL \
    --security-opt=no-new-privileges --read-only \
    --tmpfs /tmp:rw,nosuid,nodev,noexec,size=256m,mode=1777 \
    "${mounts[@]}" --entrypoint /bin/bash "$image_id" -s -- "$suite" <<'IN_CONTAINER'
set -euo pipefail
umask 077
export PGDATA=/tmp/cluster PGHOST=127.0.0.1 PGPORT=5432 PGUSER=postgres
# The queue's dblink race uses inet_server_port(), so psql must use TCP.
# Loopback is private to this container. No ports or credentials come from CI.
head -c 32 /dev/urandom | base64 > /tmp/pg-password
export PGPASSWORD
PGPASSWORD=$(< /tmp/pg-password)
initdb --no-locale --encoding=UTF8 --auth=scram-sha-256 --pwfile=/tmp/pg-password >/dev/null
pg_ctl -w -t 30 -o "-h 127.0.0.1 -k /tmp -c statement_timeout=45000" -l /tmp/postgres.log start || {
  cat /tmp/postgres.log >&2
  exit 1
}
trap 'pg_ctl -w -t 20 -m fast stop' EXIT

db=dms_four_agents_test
psql -X -w -v ON_ERROR_STOP=1 -d postgres -c "CREATE DATABASE $db TEMPLATE template0"
run_sql() {
  echo "Applying $1"
  psql -X -w -qAt -v ON_ERROR_STOP=1 -d "$db" -o /dev/null -f "/sql/$1"
}
case "$1" in
  exact-match)
    run_sql tests/dms-four-exact-original-scope.sql
    ;;
  queue-and-fill)
    run_sql tests/dms-four-fixture.sql
    run_sql migrations/20261203111944_dms_four_agent_controls.sql
    run_sql migrations/20261203112000_dms_four_agent_queue.sql
    run_sql migrations/20261203112100_dms_four_fenced_native_fill.sql
    run_sql tests/dms-four-checks.sql
    ;;
  exact-review)
    # This suite includes its own fixture, controls, queue and review migrations.
    run_sql tests/dms-four-exact-review.native.sql
    ;;
  service-policy)
    run_sql tests/dms-four-service-fixture.sql
    run_sql migrations/20261210090000_dms_scheduled_service_filing.sql
    run_sql tests/dms-four-service-policy.sql
    ;;
  *) exit 2 ;;
esac
IN_CONTAINER
  echo "Passed DMS native suite $suite"
done
