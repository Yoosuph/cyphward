-- Supabase's default privileges gave its API roles (anon, authenticated, service_role) ALL on every table and sequence
-- created in public. Cyphward never reaches public through those roles: the API connects as cyphward_app, migrations
-- run as the owner, and file storage (the only use of the service-role key) lives in the storage schema. RLS with no
-- policy for these roles already denies anon/authenticated every row; service_role bypasses RLS, so a leaked key could
-- otherwise read or empty every table through the REST API. Take the privileges away, stop tables this role creates
-- later from receiving them, and fail loudly if anything is left (a REVOKE with nothing to revoke only warns).
-- Idempotent. Roles that do not exist are skipped.
DO $$
DECLARE
  r text;
  leftover text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I', r);
    END IF;
  END LOOP;

  SELECT string_agg(DISTINCT c.relname || ':' || pg_get_userbyid(a.grantee), ', ')
    INTO leftover
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(c.relacl) a
   WHERE n.nspname = 'public'
     AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
     AND a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role'));
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'API roles still hold privileges in public (granted by another role?): %', leftover;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM pg_default_acl d
      CROSS JOIN LATERAL aclexplode(d.defaclacl) a
     WHERE d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = current_user)
       AND (d.defaclnamespace = 0 OR d.defaclnamespace = 'public'::regnamespace)
       AND d.defaclobjtype IN ('r', 'S')
       AND a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role'))
  ) THEN
    RAISE WARNING 'A default privilege of % still grants an API role on new public tables or sequences', current_user;
  END IF;
END $$;
