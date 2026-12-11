-- Prepare an empty RDS PostgreSQL server for Cyphward's data. Run once, as the RDS master user `postgres`,
-- connected to the default `postgres` database, with the new application password in the environment:
--
--   CYPHWARD_APP_PASSWORD=... psql "<target dsn, dbname=postgres>" -X -q -f scripts/db_migration/prepare_target.sql
--
-- The password is read with \getenv, so it never appears on a command line. (RDS's default log_statement=none
-- keeps it out of the server log too; don't run this with statement logging turned on.)
-- Mirrors Supabase where the dump expects it: the roles its grants name, the `extensions` schema holding pgcrypto
-- and uuid-ossp, citext and pg_trgm in public, and the database search_path "$user", public, extensions.
\set ON_ERROR_STOP on
\getenv app_password CYPHWARD_APP_PASSWORD
\if :{?app_password}
\else
DO $$ BEGIN RAISE EXCEPTION 'CYPHWARD_APP_PASSWORD is not set'; END $$;
\endif

-- Roles Supabase's grants and default privileges name. They never log in and hold nothing beyond those grants.
SELECT format('CREATE ROLE %I NOLOGIN', r)
FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'supabase_admin']) AS r
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) \gexec

SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cyphward_app') AS need_app \gset
\if :need_app
CREATE ROLE cyphward_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE INHERIT PASSWORD :'app_password';
\else
ALTER ROLE cyphward_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE INHERIT PASSWORD :'app_password';
\endif
\unset app_password

CREATE DATABASE cyphward;
\connect cyphward
CREATE SCHEMA extensions;
GRANT USAGE ON SCHEMA extensions TO postgres, anon, authenticated, service_role;
CREATE EXTENSION pgcrypto WITH SCHEMA extensions;
CREATE EXTENSION "uuid-ossp" WITH SCHEMA extensions;
CREATE EXTENSION citext WITH SCHEMA public;
CREATE EXTENSION pg_trgm WITH SCHEMA public;
ALTER DATABASE cyphward SET search_path = "$user", public, extensions;
SELECT 'prepared ' || current_database() AS status;
