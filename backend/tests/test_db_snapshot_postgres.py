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
                    "functions", "triggers", "indexes", "constraints", "columns", "search_path"):
        assert section in a
    assert a["rls"] and a["policies"] and a["app_grants"] and a["columns"] and a["constraints"]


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
