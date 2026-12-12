"""Bounded database pool behavior (review P1 — processing and database capacity).

The defect: when pool checkout failed, get_db opened a direct unpooled
connection — under saturation that amplified load instead of applying
backpressure, and pool-init failure silently degraded to per-query unlimited
connects. These tests pin the fix: one bounded pool, wait-then-503, and no
path that connects outside the pool.
"""
import inspect
from types import SimpleNamespace

import psycopg_pool
import pytest

import backend.app.core.database as database


class _FakePool:
    def __init__(self, conn=None):
        self.conn = conn if conn is not None else SimpleNamespace()
        self.got = 0
        self.returned = []
        self.getconn_timeout = None

    def getconn(self, timeout=None):
        self.got += 1
        self.getconn_timeout = timeout
        return self.conn

    def putconn(self, conn):
        self.returned.append(conn)

    def raise_timeout(self, timeout=None):
        raise psycopg_pool.PoolTimeout(f"no free connections (timeout={timeout})")


class _TimeoutPool(_FakePool):
    def getconn(self, timeout=None):
        self.got += 1
        self.getconn_timeout = timeout
        raise psycopg_pool.PoolTimeout(f"no free connections (timeout={timeout})")


def test_get_db_yields_pooled_connection_and_returns_it(monkeypatch):
    pool = _FakePool()
    monkeypatch.setattr(database, "get_pool", lambda: pool)

    with database.get_db() as conn:
        assert conn is pool.conn

    assert pool.got == 1
    assert pool.returned == [pool.conn]
    assert pool.getconn_timeout == database.DB_POOL_TIMEOUT_SECONDS


def test_saturated_pool_raises_pool_timeout_and_never_connects(monkeypatch):
    """Saturation must wait then raise — never open a direct connection."""
    pool = _TimeoutPool()
    monkeypatch.setattr(database, "get_pool", lambda: pool)

    def boom(*args, **kwargs):
        raise AssertionError("direct psycopg.connect fallback used under saturation")

    monkeypatch.setattr(database.psycopg, "connect", boom)

    with pytest.raises(psycopg_pool.PoolTimeout):
        with database.get_db():
            pass

    assert pool.got == 1
    assert pool.returned == []


def test_pool_construction_failure_leaves_pool_unset_and_retries(monkeypatch):
    """Init errors propagate (fail fast) and are retried next call — the old
    code swallowed them and fell back to unlimited direct connections."""
    monkeypatch.setattr(database, "DATABASE_URL", "postgresql://probe/db")
    monkeypatch.setattr(database, "_pool", None)

    calls = {"n": 0}
    built = []

    class _BoomThenOk:
        def __init__(self, *args, **kwargs):
            calls["n"] += 1
            if calls["n"] == 1:
                raise RuntimeError("pg is down")
            built.append(kwargs)

        def open(self):
            pass

        @staticmethod
        def check_connection(*args, **kwargs):
            return None

    monkeypatch.setattr(psycopg_pool, "ConnectionPool", _BoomThenOk)

    with pytest.raises(RuntimeError, match="pg is down"):
        database.get_pool()
    assert database._pool is None  # nothing cached from the failed attempt

    pool = database.get_pool()  # retry succeeds
    assert database._pool is pool
    assert built[0]["max_size"] == database.DB_POOL_MAX
    assert built[0]["min_size"] == database.DB_POOL_MIN
    assert built[0]["timeout"] == database.DB_POOL_TIMEOUT_SECONDS


def test_concurrent_first_use_builds_exactly_one_pool(monkeypatch):
    """At startup the recovery loop, scheduler and reminders make their first queries on separate threads.
    Each used to see no pool and build its own; the losers were garbage-collected on their own worker thread
    ("ConnectionPool.__del__ ... cannot join current thread") and left a connection behind."""
    import threading
    import time

    monkeypatch.setattr(database, "DATABASE_URL", "postgresql://probe/db")
    monkeypatch.setattr(database, "_pool", None)
    built = []

    class _SlowPool:
        def __init__(self, *args, **kwargs):
            time.sleep(0.05)  # widen the window the way a real open() does
            built.append(self)

        def open(self):
            pass

        @staticmethod
        def check_connection(*args, **kwargs):
            return None

    monkeypatch.setattr(psycopg_pool, "ConnectionPool", _SlowPool)
    barrier = threading.Barrier(8)
    handed_out = []

    def first_query():
        barrier.wait()
        handed_out.append(database.get_pool())

    threads = [threading.Thread(target=first_query) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert len(built) == 1
    assert all(pool is built[0] for pool in handed_out) and len(handed_out) == 8
    assert database._pool is built[0]


def test_get_db_has_no_direct_connection_path():
    """Static regression guard: the unpooled fallback code must not exist."""
    src = inspect.getsource(database.get_db)
    assert "psycopg.connect" not in src
    assert "PoolTimeout" in src or "getconn" in src


def test_pool_limits_come_from_config(monkeypatch):
    import importlib

    monkeypatch.setenv("DB_POOL_MAX", "7")
    monkeypatch.setenv("DB_POOL_MIN", "2")
    monkeypatch.setenv("DB_POOL_TIMEOUT_SECONDS", "1.5")
    import backend.app.core.config as config

    importlib.reload(config)
    try:
        assert config.DB_POOL_MAX == 7
        assert config.DB_POOL_MIN == 2
        assert config.DB_POOL_TIMEOUT_SECONDS == 1.5
    finally:
        monkeypatch.undo()  # drop the env overrides before restoring modules
        importlib.reload(config)
        importlib.reload(database)


def test_pool_timeout_handler_returns_503_with_retry_after():
    import asyncio
    import json

    from starlette.requests import Request

    import backend.app.main as main_mod

    req = Request({"type": "http", "method": "GET", "path": "/api/v1/members",
                   "headers": [], "query_string": b""})
    resp = asyncio.run(
        main_mod.database_busy_handler(req, psycopg_pool.PoolTimeout("no free connections"))
    )

    assert resp.status_code == 503
    assert resp.headers["Retry-After"] == "5"
    body = json.loads(resp.body)
    assert body["status"] == 503
    assert "database capacity" in body["detail"]


@pytest.mark.parametrize(
    "sql",
    [
        "SELECT 1",
        "  select * from findings where org_id = %s",
        "-- the caller's organisation\nSELECT o.* FROM organizations o",
        "/* dashboard */ SELECT count(*) FROM scans",
        "(SELECT 1) UNION (SELECT 2)",
        "WITH recent AS (SELECT * FROM scans) SELECT * FROM recent",
        "SELECT updated_at, deleted_at, inserted_by FROM findings",
    ],
)
def test_plain_reads_run_as_one_statement(sql):
    assert database._is_plain_read(sql) is True


@pytest.mark.parametrize(
    "sql",
    [
        "INSERT INTO rate_limits (bucket_key) VALUES (%s)",
        "UPDATE profiles SET full_name = %s",
        "DELETE FROM auth_sessions WHERE id = %s",
        "MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DO NOTHING",
        "WITH gone AS (DELETE FROM t RETURNING id) SELECT count(*) FROM gone",
        "WITH moved AS (UPDATE t SET v = 1 RETURNING id) SELECT * FROM moved",
        "SELECT * FROM scans WHERE id = %s FOR UPDATE",
        "SELECT * FROM scans WHERE id = %s FOR NO KEY UPDATE SKIP LOCKED",
        "SELECT * FROM scans WHERE id = %s FOR SHARE",
        "SELECT * FROM scans WHERE id = %s FOR KEY SHARE",
        "SELECT * INTO scans_copy FROM scans",
        "SELECT nextval('invoice_numbers')",
        "SELECT setval('invoice_numbers', 10)",
        "SELECT set_config('app.org', %s, false)",
        "SELECT pg_advisory_lock(42)",
        "SELECT pg_notify('scans', 'done')",
        "VALUES (1)",
        "TRUNCATE rate_limits",
        "",
    ],
)
def test_writes_locks_and_anything_else_keep_the_transaction(sql):
    assert database._is_plain_read(sql) is False


def test_non_text_sql_keeps_the_transaction():
    from psycopg import sql as pgsql

    assert database._is_plain_read(pgsql.SQL("SELECT 1")) is False
    assert database._is_plain_read(b"SELECT 1") is False


def test_checkout_failure_never_leaves_the_skip_flag_on(monkeypatch):
    """A failed retryable checkout must not let later direct get_db() calls skip the check."""

    class _BrokenPool(_FakePool):
        def getconn(self, timeout=None):
            raise RuntimeError("pool closed")

    monkeypatch.setattr(database, "_pool", _BrokenPool())

    with pytest.raises(RuntimeError, match="pool closed"):
        database.execute_one("SELECT 1")

    assert database._may_skip_check.get() is False
