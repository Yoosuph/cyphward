-- Prepare an empty RDS PostgreSQL server for Cyphward's data. Run once, as the RDS master user `postgres`,
-- connected to the default `postgres` database:
--
--   psql "<target dsn, dbname=postgres>" -X -q -f scripts/db_migration/prepare_target.sql
--
-- then set the application password with set_app_password.py (it sends only a locally computed SCRAM verifier,
-- so no password ever appears in a statement, pg_stat_statements or a server log).
-- Mirrors Supabase where the dump expects it: the roles its grants name, the `extensions` schema holding pgcrypto
-- and uuid-ossp, citext and pg_trgm in public, and the admin role's search_path "$user", public, extensions
-- (Supabase sets it on the postgres role; cyphward_app keeps the default "$user", public, as there).
\set ON_ERROR_STOP on

-- Roles Supabase's grants and default privileges name. They never log in and hold nothing beyond those grants.
SELECT format('CREATE ROLE %I NOLOGIN', r)
FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'supabase_admin']) AS r
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) \gexec

SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cyphward_app') AS need_app \gset
\if :need_app
CREATE ROLE cyphward_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION INHERIT;
\else
-- RDS's master user may not restate SUPERUSER/BYPASSRLS/REPLICATION (it can never grant them either);
-- db_snapshot.py compares all of them against Supabase.
ALTER ROLE cyphward_app LOGIN NOCREATEDB NOCREATEROLE INHERIT;
\endif
-- Supabase stores this with a stray backslash ("\$user", a schema that does not exist): mirrored exactly so the
-- comparison stays IDENTICAL; either way postgres resolves to public, extensions.
ALTER ROLE postgres SET search_path = "\$user", public, extensions;

CREATE DATABASE cyphward;
\connect cyphward
CREATE SCHEMA extensions;
GRANT USAGE ON SCHEMA extensions TO postgres, anon, authenticated, service_role;
CREATE EXTENSION pgcrypto WITH SCHEMA extensions;
CREATE EXTENSION "uuid-ossp" WITH SCHEMA extensions;
CREATE EXTENSION citext WITH SCHEMA public;
CREATE EXTENSION pg_trgm WITH SCHEMA public;
SELECT 'prepared ' || current_database() AS status;
