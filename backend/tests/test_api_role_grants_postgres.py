"""The public API roles (anon, authenticated) hold no privileges in public, now or on tables created later.

Supabase's default privileges grant those roles ALL on new public tables. The local and CI databases have no such
roles, so this test creates them and reproduces Supabase's grants before applying the revoke migration.
"""
import os
import pathlib

import psycopg
import pytest
from psycopg.conninfo import conninfo_to_dict
from psycopg.rows import dict_row

MIGRATION = pathlib.Path(__file__).resolve().parents[2] / "supabase/migrations/20261210100000_revoke_api_role_grants.sql"
API_ROLES = ("anon", "authenticated")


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
    tables = conn.execute(
        "SELECT table_name, grantee FROM information_schema.role_table_grants "
        "WHERE table_schema = 'public' AND grantee = ANY(%s)", (list(API_ROLES),)).fetchall()
    sequences = conn.execute(
        "SELECT object_name, grantee FROM information_schema.usage_privileges "
        "WHERE object_schema = 'public' AND object_type = 'SEQUENCE' AND grantee = ANY(%s)", (list(API_ROLES),)).fetchall()
    return tables + sequences


def _app_grants(conn):
    return conn.execute(
        "SELECT table_name, privilege_type FROM information_schema.role_table_grants "
        "WHERE table_schema = 'public' AND grantee = 'cyphward_app' ORDER BY 1, 2").fetchall()


def test_api_roles_lose_every_public_privilege_and_new_tables_get_none(admin):
    for role in API_ROLES:
        if not admin.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (role,)).fetchone():
            admin.execute(f"CREATE ROLE {role} NOLOGIN")
        # What Supabase does: ALL on existing objects, and default privileges for tables created later.
        admin.execute(f"GRANT ALL ON ALL TABLES IN SCHEMA public TO {role}")
        admin.execute(f"GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO {role}")
        admin.execute(f"ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO {role}")
        admin.execute(f"ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO {role}")
    assert _api_grants(admin), "the test must start from Supabase-style grants"
    app_before = _app_grants(admin)

    sql = MIGRATION.read_text()
    admin.execute(sql)
    admin.execute(sql)  # idempotent

    assert _api_grants(admin) == []
    assert _app_grants(admin) == app_before, "the app role's grants must not change"

    admin.execute("CREATE TABLE public.zz_grant_probe (id bigserial PRIMARY KEY)")
    try:
        assert _api_grants(admin) == [], "a table created after the migration must not be granted to the API roles"
    finally:
        admin.execute("DROP TABLE public.zz_grant_probe")
