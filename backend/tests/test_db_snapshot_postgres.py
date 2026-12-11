"""The database comparison used to prove an RDS copy matches the Supabase source (scripts/db_migration/db_snapshot.py).

Runs against the owned loopback test database (CYPHWARD_TEST_DATABASE_ADMIN_URL); every change is undone.
"""
import importlib.util
import os
from pathlib import Path

import psycopg
import pytest
from psycopg import sql

ADMIN_URL = os.environ.get("CYPHWARD_TEST_DATABASE_ADMIN_URL", "")
pytestmark = pytest.mark.skipif(not ADMIN_URL, reason="needs the owned loopback test database")

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "db_migration" / "db_snapshot.py"


def _module():
    spec = importlib.util.spec_from_file_location("db_snapshot", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _snap(module):
    with psycopg.connect(ADMIN_URL) as conn:
        return module.snapshot(conn)


def _policy_tables(conn, n):
    return [r[0] for r in conn.execute(
        "SELECT tablename FROM pg_policies WHERE schemaname='public' AND tablename <> 'rate_limits' "
        "ORDER BY tablename LIMIT %s", (n,)).fetchall()]


def test_expressions_compare_without_redundant_parentheses():
    # A restore re-parses CHECK expressions: ((a AND b) AND c) comes back as (a AND b AND c). Quoted text keeps
    # its parentheses and spacing.
    module = _module()
    assert module.normalize("CHECK ((((x >= 1) AND (x <= 9)) AND (y ~ '(a)  b'::text)))") == \
        module.normalize("CHECK (((x >= 1) AND (x <= 9) AND (y ~ '(a)  b'::text)))")
    assert module.normalize("y ~ '(a)'") != module.normalize("y ~ 'a'")
    assert module.normalize("CHECK (a = 'it''s (x)')") == "CHECK a = 'it''s (x)'"


def test_snapshot_of_a_database_equals_itself():
    module = _module()
    a, b = _snap(module), _snap(module)
    assert module.diff(a, b) == []
    for section in ("row_counts", "sequences", "rls", "policies", "app_grants", "default_acl", "extensions",
                    "functions", "triggers", "indexes", "constraints", "columns", "settings", "app_role",
                    "app_effective"):
        assert section in a
    assert a["rls"] and a["policies"] and a["app_grants"] and a["columns"] and a["constraints"]
    assert a["app_effective"] and a["app_role"]["attributes"].startswith("super=f ")


def test_structure_only_ignores_row_and_sequence_drift():
    module = _module()
    before = _snap(module)
    with psycopg.connect(ADMIN_URL, autocommit=True) as conn:
        conn.execute("INSERT INTO rate_limits (bucket_key, window_start, count) VALUES ('snapshot-test', now(), 1)")
        try:
            after = _snap(module)
        finally:
            conn.execute("DELETE FROM rate_limits WHERE bucket_key = 'snapshot-test'")
    assert module.diff(before, after, structure_only=True) == []
    assert any(line.startswith("row_counts public.rate_limits:") for line in module.diff(before, after))


def test_diff_names_row_count_grant_rls_and_policy_changes():
    module = _module()
    before = _snap(module)
    with psycopg.connect(ADMIN_URL, autocommit=True) as conn:
        grant_table, rls_table, policy_table = _policy_tables(conn, 3)
        policy = conn.execute(
            "SELECT policyname, permissive, cmd, roles::text[], qual, with_check FROM pg_policies "
            "WHERE schemaname='public' AND tablename=%s LIMIT 1", (policy_table,)).fetchone()
        name, permissive, cmd, roles, qual, with_check = policy
        conn.execute("INSERT INTO rate_limits (bucket_key, window_start, count) VALUES ('snapshot-test', now(), 1)")
        conn.execute(sql.SQL("REVOKE SELECT ON public.{} FROM cyphward_app").format(sql.Identifier(grant_table)))
        conn.execute(sql.SQL("ALTER TABLE public.{} DISABLE ROW LEVEL SECURITY").format(sql.Identifier(rls_table)))
        conn.execute(sql.SQL("DROP POLICY {} ON public.{}").format(sql.Identifier(name), sql.Identifier(policy_table)))
        try:
            after = _snap(module)
        finally:
            conn.execute("DELETE FROM rate_limits WHERE bucket_key = 'snapshot-test'")
            conn.execute(sql.SQL("GRANT SELECT ON public.{} TO cyphward_app").format(sql.Identifier(grant_table)))
            conn.execute(sql.SQL("ALTER TABLE public.{} ENABLE ROW LEVEL SECURITY").format(sql.Identifier(rls_table)))
            create = sql.SQL("CREATE POLICY {} ON public.{} AS {} FOR {} TO {}").format(
                sql.Identifier(name), sql.Identifier(policy_table), sql.SQL(permissive), sql.SQL(cmd),
                sql.SQL(", ").join(sql.Identifier(r) for r in roles))
            if qual is not None:
                create += sql.SQL(" USING ({})").format(sql.SQL(qual))
            if with_check is not None:
                create += sql.SQL(" WITH CHECK ({})").format(sql.SQL(with_check))
            conn.execute(create)
    lines = module.diff(before, after)
    assert any(line.startswith("row_counts public.rate_limits:") for line in lines), lines
    assert any(line.startswith(f"app_grants table public.{grant_table}:") for line in lines), lines
    assert any(line.startswith(f"rls public.{rls_table}:") for line in lines), lines
    assert any(line.startswith(f"policies public.{policy_table}.{name}:") for line in lines), lines
    assert module.diff(before, _snap(module)) == []  # everything was put back


def test_diff_names_app_role_attribute_membership_setting_and_inherited_privilege_changes():
    # The dump carries tables, grants and policies; the role itself is made by hand on the target, so the gate
    # must see its attributes, memberships, settings and the privileges it gets through other roles.
    module = _module()
    before = _snap(module)
    with psycopg.connect(ADMIN_URL, autocommit=True) as conn:
        table = conn.execute(
            "SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' "
            "AND NOT has_table_privilege('cyphward_app', c.oid, 'TRUNCATE') ORDER BY 1 LIMIT 1").fetchone()[0]
        conn.execute("CREATE ROLE snapshot_test_helper NOLOGIN")
        conn.execute(sql.SQL("GRANT TRUNCATE ON public.{} TO snapshot_test_helper").format(sql.Identifier(table)))
        conn.execute("GRANT snapshot_test_helper TO cyphward_app")
        conn.execute("ALTER ROLE cyphward_app BYPASSRLS")
        conn.execute("ALTER ROLE cyphward_app SET work_mem = '8MB'")
        try:
            after = _snap(module)
        finally:
            conn.execute("ALTER ROLE cyphward_app RESET work_mem")
            conn.execute("ALTER ROLE cyphward_app NOBYPASSRLS")
            conn.execute("REVOKE snapshot_test_helper FROM cyphward_app")
            conn.execute(sql.SQL("REVOKE TRUNCATE ON public.{} FROM snapshot_test_helper").format(sql.Identifier(table)))
            conn.execute("DROP ROLE snapshot_test_helper")
    lines = module.diff(before, after)
    assert any(line.startswith("app_role attributes:") and "bypassrls" in line for line in lines), lines
    assert any(line.startswith("app_role member_of:") for line in lines), lines
    assert any(line.startswith(f"app_effective table public.{table}:") for line in lines), lines
    assert any(line.startswith("settings role cyphward_app work_mem:") for line in lines), lines
    assert not any("8MB" in line for line in lines)  # setting values are compared by hash, never printed
    assert module.diff(before, _snap(module)) == []


def test_login_fence_and_uncopied_schemas_make_no_difference():
    # Cutover fences Supabase with NOLOGIN before the final compare; default privileges in schemas that are not
    # copied (Supabase's own) are not ours to compare.
    module = _module()
    before = _snap(module)
    with psycopg.connect(ADMIN_URL, autocommit=True) as conn:
        conn.execute("CREATE SCHEMA snapshot_test_other")
        conn.execute("ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA snapshot_test_other GRANT SELECT ON TABLES TO anon")
        conn.execute("ALTER ROLE cyphward_app NOLOGIN")
        try:
            after = _snap(module)
        finally:
            conn.execute("ALTER ROLE cyphward_app LOGIN")
            conn.execute("ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA snapshot_test_other REVOKE SELECT ON TABLES FROM anon")
            conn.execute("DROP SCHEMA snapshot_test_other")
    assert module.diff(before, after) == []


def test_app_password_is_set_from_a_client_side_scram_verifier(monkeypatch, capsys):
    # The server only ever receives the SCRAM verifier, so the password cannot land in pg_stat_statements or logs.
    import base64
    import hashlib
    import hmac

    spec = importlib.util.spec_from_file_location("set_app_password", SCRIPT.parent / "set_app_password.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    password = "test-only-Pa55-word"
    monkeypatch.setenv("SNAPSHOT_TEST_TARGET", ADMIN_URL)
    monkeypatch.setenv("CYPHWARD_APP_PASSWORD", password)
    with psycopg.connect(ADMIN_URL, autocommit=True) as conn:
        saved = conn.execute("SELECT rolpassword FROM pg_authid WHERE rolname = 'cyphward_app'").fetchone()[0]
        try:
            assert module.main(["--target-env", "SNAPSHOT_TEST_TARGET"]) == 0
            stored = conn.execute("SELECT rolpassword FROM pg_authid WHERE rolname = 'cyphward_app'").fetchone()[0]
        finally:
            conn.execute(sql.SQL("ALTER ROLE cyphward_app PASSWORD {}").format(sql.Literal(saved)))
    out = capsys.readouterr()
    assert password not in out.out + out.err and stored not in out.out + out.err
    method, rest = stored.split("$", 1)
    iterations_salt, keys = rest.split("$")
    iterations, salt = iterations_salt.split(":")
    stored_key, server_key = keys.split(":")
    salted = hashlib.pbkdf2_hmac("sha256", password.encode(), base64.b64decode(salt), int(iterations))
    client_key = hmac.new(salted, b"Client Key", hashlib.sha256).digest()
    assert method == "SCRAM-SHA-256"
    assert base64.b64decode(stored_key) == hashlib.sha256(client_key).digest()
    assert base64.b64decode(server_key) == hmac.new(salted, b"Server Key", hashlib.sha256).digest()
