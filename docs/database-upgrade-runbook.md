# Database upgrade runbook (review P2 — migrations)

One migration in this repo is **destructive by design** and needs a
backup + data decision before it touches any database that already holds
customer data.

## The destructive migration

`supabase/migrations/20260922120000_mvp_spec_alignment.sql` drops the
legacy compliance/Academy-era tables with `CASCADE` before aligning the
MVP schema:

- `threat_ticker`, `copilot_knowledge`, `academy_meta`, `academy_courses`
- `detection_layers`, `alerts`, `policy_drafts`, `remediations`
- `controls`, `frameworks`, `postures`, `scores`
- `profiles` (legacy shape — a new `profiles` table is created by later migrations)
- `tenants`
- plus legacy functions (`DROP FUNCTION ... CASCADE`)

Fresh databases are unaffected: there is no legacy data to lose. Any
database created from the pre-alignment schema (or with rows in those
tables) permanently loses that data when this migration applies.

## Pre-flight: does this database have legacy data?

```sql
SELECT 'threat_ticker' AS t, count(*) FROM threat_ticker
UNION ALL SELECT 'academy_courses', count(*) FROM academy_courses
UNION ALL SELECT 'frameworks', count(*) FROM frameworks
UNION ALL SELECT 'controls', count(*) FROM controls
UNION ALL SELECT 'tenants', count(*) FROM tenants;
```

If every count is 0 (or the tables don't exist), skip to "Apply".
Otherwise make the export-or-transform decision below first.

## 1. Take a restorable backup

- AWS console → RDS → `cyphward-db` → Maintenance & backups: confirm a recent automated
  backup exists and note its timestamp (or take a manual snapshot), **and**
- Logical dump as the RDS admin role. The database is private: connect through an SSM
  port forward via the API instance, with TLS verified against the bundled CA:

```bash
pg_dump "host=cyphward-db.<id>.af-south-1.rds.amazonaws.com hostaddr=127.0.0.1 port=<forwarded port> \
  user=postgres dbname=cyphward sslmode=verify-full sslrootcert=backend/certs/rds-af-south-1-bundle.pem" \
  -Fc -f cyphward-pre-upgrade.dump
```

Verify the dump restores (into a scratch project, never over production):

```bash
pg_restore -d "<scratch-connection-string>" cyphward-pre-upgrade.dump
```

Do not proceed until the restore succeeds.

## 2. Decide: export or transform legacy data

| Data | Suggested handling |
|---|---|
| Academy courses/content (`academy_courses`, `academy_meta`) | `COPY (SELECT ...) TO 'academy_courses.csv' CSV HEADER` — keep for the future Academy track |
| Frameworks/controls/policy drafts (`frameworks`, `controls`, `policy_drafts`, `postures`) | Export CSV; map to the future compliance workspace when it ships (line 35) |
| Scores, alerts, remediations, tickers, copilot knowledge | Export if any customer ever saw them, otherwise drop |
| Legacy `profiles` / `tenants` | These predate the own-auth identity model and are superseded — export, then drop |

Record the decision (what was kept, where the export lives) in the
release notes for the upgrade.

## 3. Apply (in order, as in README)

Production runs on AWS RDS (af-south-1); connect as the RDS admin role. The `supabase` CLI no longer
applies: it targets the old Supabase project.

```bash
# MIGRATION_DATABASE_URL: a role that owns the schema (locally the postgres superuser; in production the RDS
# admin role, after a backup, as in docs/database-upgrade-runbook.md).
for f in supabase/migrations/*.sql; do
  psql "$MIGRATION_DATABASE_URL" -X -q -v ON_ERROR_STOP=1 -f "$f" || { echo "stopped at $f"; break; }
done
```

## 4. Verify

- `organizations`, `organization_members`, `domains`, `scans`,
  `findings`, `assets`, `reports` row counts match pre-upgrade.
- Application health: `GET /health` → `database: connected`; log in,
  list members and scans.
- The destructive tables are gone: the pre-flight query errors with
  "relation does not exist" (expected).

## Scan-admission migration pre-flight

Migration `20261013090000_scan_admission.sql` adds retry mappings and a unique
guard for active scans. Before applying it to an existing database, inspect
active duplicates:

```sql
SELECT org_id, domain_id, array_agg(id ORDER BY created_at, id) AS scan_ids,
       count(*) AS active_count
FROM scans
WHERE status IN ('queued', 'running') AND domain_id IS NOT NULL
GROUP BY org_id, domain_id
HAVING count(*) > 1;
```

The migration intentionally stops if any rows are returned. Review each row
against worker ownership and customer history, then decide whether to let a job
finish, safely cancel a duplicate, or repair a stale status. Record the chosen
scan IDs and reason before applying any data change. Do not bulk-delete scans
or observations to make the unique index succeed. Re-run the query and confirm
it returns no rows before retrying the additive migration. Apply first in a
disposable database, then follow the normal backup and release process.

For an existing, current installation, apply this **new additive migration only**
in a transaction; do not replay the historical destructive migrations or seeds.
Set bounded lock and statement timeouts, and abort if the migration preflight
raises. Verify the index is valid, the retry table has RLS and application-role
grants, and existing application row counts are unchanged. Record the version in
`supabase_migrations.schema_migrations` when using the manual SQL path. Deploy
the API before requiring the new frontend retry behavior. For an application
rollback, retain the additive schema and request mappings; rolling back the code
does not require deleting customer retry/history records.
