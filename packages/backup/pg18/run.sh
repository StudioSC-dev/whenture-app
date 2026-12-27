#!/bin/sh
# Runs a PostgreSQL 18 client tool from the postgres:18 image, for a host whose own client tools
# are an older major version (pg_dump refuses a server newer than itself). The connection comes
# from the PG* variables the backup commands set, never from arguments, so no password reaches
# a command line. Host networking lets the tool reach a database on this machine.
# Image override: PG18_IMAGE.
set -eu
tool="$1"
shift
exec docker run --rm -i --network host \
  -e PGHOST -e PGPORT -e PGUSER -e PGPASSWORD -e PGDATABASE -e PGSSLMODE -e PGCONNECT_TIMEOUT \
  "${PG18_IMAGE:-postgres:18}" "$tool" "$@"
