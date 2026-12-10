-- Supabase's default privileges gave the public API roles (anon, authenticated) ALL on every table created in
-- public. Cyphward never uses those roles: the API connects as cyphward_app, the owner runs migrations, and RLS with
-- no anon/authenticated policy already denies every row. Take the privileges away everywhere, and stop new tables
-- created by this role from receiving them. Idempotent; a no-op where the roles do not exist (local and CI databases).
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I', r);
    END IF;
  END LOOP;
END $$;
