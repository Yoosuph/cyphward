"""Supabase's API roles (anon, authenticated, service_role) hold no privileges in public, now or on tables created later.

Supabase's default privileges grant those roles ALL on new public tables and sequences. The test reproduces those grants
(creating any role the bootstrap did not), applies the revoke migration, and reads the real ACLs back.
"""
import os
import pathlib

import psycopg
import pytest
from psycopg.conninfo import conninfo_to_dict
from psycopg.rows import dict_row

MIGRATION = pathlib.Path(__file__).resolve().parents[2] / "supabase/migrations/20261210100000_revoke_api_role_grants.sql"
API_ROLES = ("anon", "authenticated", "service_role")


@pytest.fixture
def admin():
    url = os.environ.get("CYPHWARD_TEST_DATABASE_ADMIN_URL")
    if not url:
        pytest.skip("Set CYPHWARD_TEST_DATABASE_ADMIN_URL to the disposable local cyphward_test database")
    info = conninfo_to_dict(url)
    if info.get("dbname") != "cyphward_test" or info.get("host", "") not in {"127.0.0.1", "localhost", "::1"}:
        pytest.fail("Refusing to change grants outside the local cyphward_test database")
    with psycopg.connect(url, row_factory=dict_row, autocommit=True) as conn:
        yield conn


def _api_grants(conn):
    """Every privilege an API role holds on a public table, view, partitioned table or sequence (from the real ACLs)."""
    return conn.execute(
        "SELECT c.relname, pg_get_userbyid(a.grantee) AS grantee, a.privilege_type "
        "FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace CROSS JOIN LATERAL aclexplode(c.relacl) a "
        "WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') "
        "AND a.grantee IN (SELECT oid FROM pg_roles WHERE rolname = ANY(%s)) ORDER BY 1, 2, 3",
        (list(API_ROLES),),
    ).fetchall()


def _app_grants(conn):
    return conn.execute(
        "SELECT c.relname, a.privilege_type FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
        "CROSS JOIN LATERAL aclexplode(c.relacl) a WHERE n.nspname = 'public' "
        "AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'cyphward_app') ORDER BY 1, 2"
    ).fetchall()


def test_api_roles_lose_every_public_privilege_and_new_tables_get_none(admin):
    sql = MIGRATION.read_text()
    try:
        for role in API_ROLES:
            if not admin.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (role,)).fetchone():
                admin.execute(f"CREATE ROLE {role} NOLOGIN")
            # What Supabase does: ALL on existing objects, and default privileges for objects created later.
            admin.execute(f"GRANT ALL ON ALL TABLES IN SCHEMA public TO {role}")
            admin.execute(f"GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO {role}")
            admin.execute(f"ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO {role}")
            admin.execute(f"ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO {role}")
        granted = {row["privilege_type"] for row in _api_grants(admin)}
        assert {"SELECT", "TRUNCATE"} <= granted, "the test must start from Supabase-style grants (public has no sequences yet)"
        app_before = _app_grants(admin)

        admin.execute(sql)
        admin.execute(sql)  # idempotent

        assert _api_grants(admin) == []
        assert _app_grants(admin) == app_before, "the app role's grants must not change"

        admin.execute("CREATE TABLE public.zz_grant_probe (id bigserial PRIMARY KEY)")
        try:
            assert _api_grants(admin) == [], "a table or sequence created after the migration must not be granted"
        finally:
            admin.execute("DROP TABLE public.zz_grant_probe")
    finally:
        admin.execute(sql)  # never leave Supabase-style grants behind in the shared test database


def test_migration_refuses_to_finish_while_an_api_role_keeps_a_privilege(admin):
    """A grant the owner cannot revoke must fail the migration, not pass with a warning."""
    sql = MIGRATION.read_text()
    admin.execute("CREATE ROLE zz_other_grantor NOLOGIN")
    try:
        if not admin.execute("SELECT 1 FROM pg_roles WHERE rolname = 'anon'").fetchone():
            admin.execute("CREATE ROLE anon NOLOGIN")
        admin.execute("CREATE TABLE public.zz_foreign_grant (id int)")
        admin.execute("GRANT SELECT ON public.zz_foreign_grant TO zz_other_grantor WITH GRANT OPTION")
        admin.execute("SET ROLE zz_other_grantor")
        admin.execute("GRANT SELECT ON public.zz_foreign_grant TO anon")
        admin.execute("RESET ROLE")
        with pytest.raises(psycopg.errors.RaiseException, match="zz_foreign_grant:anon"):
            admin.execute(sql)
    finally:
        admin.execute("RESET ROLE")
        admin.execute("DROP TABLE IF EXISTS public.zz_foreign_grant")
        admin.execute("DROP ROLE IF EXISTS zz_other_grantor")
