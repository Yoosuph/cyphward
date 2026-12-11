#!/usr/bin/env bash
# Copy Cyphward's data (schemas public and supabase_migrations) from one PostgreSQL database to another.
#
#   copy_database.sh SOURCE_VAR TARGET_VAR WORKDIR
#
# SOURCE_VAR and TARGET_VAR name environment variables holding the connection strings; the strings themselves
# never reach a command line or the output (they go into a mode-600 libpq service file inside WORKDIR, removed on
# exit). WORKDIR must be a mode-700 directory: the dump inside it holds every customer record, so encrypt or
# shred it after use.
#
# Steps: custom-format pg_dump without owners -> table of contents minus the patterns in restore-exclude.txt
# (one fixed string per line, # comments; every entry is a recorded ruling) -> pg_restore in one transaction,
# stopping at the first error -> ANALYZE. The target database must already be prepared (prepare_target.sql).
set -euo pipefail

die() { echo "copy_database: $*" >&2; exit 2; }
[[ $# -eq 3 ]] || die "usage: copy_database.sh SOURCE_VAR TARGET_VAR WORKDIR"
SOURCE_VAR=$1 TARGET_VAR=$2 WORKDIR=$3
[[ $SOURCE_VAR =~ ^[A-Z_][A-Z0-9_]*$ && $TARGET_VAR =~ ^[A-Z_][A-Z0-9_]*$ ]] || die "variable names only"
[[ -n ${!SOURCE_VAR:-} ]] || die "$SOURCE_VAR is not set"
[[ -n ${!TARGET_VAR:-} ]] || die "$TARGET_VAR is not set"
[[ -d $WORKDIR ]] || die "$WORKDIR is not a directory"
[[ $(stat -c %a "$WORKDIR") == 700 ]] || die "$WORKDIR must be mode 700"
EXCLUDE="$(cd "$(dirname "$0")" && pwd)/restore-exclude.txt"
[[ -f $EXCLUDE ]] || die "missing $EXCLUDE"

umask 077
SERVICE_FILE="$WORKDIR/pg_service.conf"
cleanup() { rm -f "$SERVICE_FILE"; }
trap cleanup EXIT
python3 -I - "$SOURCE_VAR" "$TARGET_VAR" > "$SERVICE_FILE" <<'PY'
import os, sys
from psycopg.conninfo import conninfo_to_dict
for section, var in (("source", sys.argv[1]), ("target", sys.argv[2])):
    print(f"[{section}]")
    for key, value in conninfo_to_dict(os.environ[var]).items():
        if value is None or "\n" in str(value):
            continue
        print(f"{key}={value}")
PY
export PGSERVICEFILE="$SERVICE_FILE"
unset PGPASSWORD PGDATABASE PGHOST PGHOSTADDR PGPORT PGUSER PGSERVICE

DUMP="$WORKDIR/cyphward.pgdump"
[[ ! -e $DUMP ]] || die "$DUMP already exists; move it away first"
t0=$(date +%s)
pg_dump --format=custom --no-owner --no-statistics --schema=public --schema=supabase_migrations --file="$DUMP" --dbname="service=source"
t1=$(date +%s)
pg_restore --list "$DUMP" > "$WORKDIR/toc.list"
grep -vE '^\s*(#|$)' "$EXCLUDE" > "$WORKDIR/exclude.patterns" || true
if [[ -s "$WORKDIR/exclude.patterns" ]]; then
  grep -v -F -f "$WORKDIR/exclude.patterns" "$WORKDIR/toc.list" > "$WORKDIR/toc.filtered" || true
else
  cp "$WORKDIR/toc.list" "$WORKDIR/toc.filtered"
fi
excluded=$(( $(grep -c -vE '^;' "$WORKDIR/toc.list") - $(grep -c -vE '^;' "$WORKDIR/toc.filtered") ))
pg_restore --exit-on-error --single-transaction --no-owner --use-list="$WORKDIR/toc.filtered" \
  --dbname="service=target" "$DUMP"
t2=$(date +%s)
psql "service=target" -X -q -v ON_ERROR_STOP=1 -c ANALYZE
t3=$(date +%s)
echo "dump $((t1 - t0))s, restore $((t2 - t1))s, analyze $((t3 - t2))s; dump $(stat -c %s "$DUMP") bytes; ${excluded} TOC entries excluded"
