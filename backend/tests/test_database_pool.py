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
    barrier = threading.Barrier(8, timeout=5)
    handed_out = []

    def first_query():
        barrier.wait()
        handed_out.append(database.get_pool())

    # Daemon threads with timeouts: a future deadlock in get_pool fails this test instead of hanging CI.
    threads = [threading.Thread(target=first_query, daemon=True) for _ in range(8)]
    for thread in threads:
        thread.start()
    deadline = time.monotonic() + 5
    for thread in threads:
        thread.join(timeout=max(0.0, deadline - time.monotonic()))
    assert not any(thread.is_alive() for thread in threads), "get_pool() did not return: deadlock?"

    assert len(built) == 1
    assert all(pool is built[0] for pool in handed_out) and len(handed_out) == 8
    assert database._pool is built[0]


def test_pool_that_fails_to_open_is_closed_not_abandoned(monkeypatch):
    """open() can fail after starting worker threads; an abandoned pool would be garbage-collected on one of
    them ("cannot join current thread"). It is closed, the error still propagates, and the next call retries."""
    monkeypatch.setattr(database, "DATABASE_URL", "postgresql://probe/db")
    monkeypatch.setattr(database, "_pool", None)
    built = []

    class _OpenFailsOnce:
        def __init__(self, *args, **kwargs):
            self.closed_with = None
            built.append(self)

        def open(self):
            if len(built) == 1:
                raise RuntimeError("workers started, then failed")

        def close(self, timeout=None):
            self.closed_with = timeout

        @staticmethod
        def check_connection(*args, **kwargs):
            return None

    monkeypatch.setattr(psycopg_pool, "ConnectionPool", _OpenFailsOnce)

    with pytest.raises(RuntimeError, match="workers started, then failed"):
        database.get_pool()
    assert built[0].closed_with == 0
    assert database._pool is None

    assert database.get_pool() is built[1]
    assert built[1].closed_with is None


def test_pool_open_failure_is_not_masked_by_a_failing_close(monkeypatch):
    monkeypatch.setattr(database, "DATABASE_URL", "postgresql://probe/db")
    monkeypatch.setattr(database, "_pool", None)

    class _OpenAndCloseFail:
        def __init__(self, *args, **kwargs):
            pass

        def open(self):
            raise RuntimeError("open failed")

        def close(self, timeout=None):
            raise OSError("close failed too")

    monkeypatch.setattr(psycopg_pool, "ConnectionPool", _OpenAndCloseFail)

    with pytest.raises(RuntimeError, match="open failed"):
        database.get_pool()
    assert database._pool is None


class _QuietPool:
    def __init__(self, *args, **kwargs):
        self.closed = False

    def open(self):
        pass

    def close(self, timeout=None):
        self.closed = True

    @staticmethod
    def check_connection(*args, **kwargs):
        return None


def test_get_pool_never_returns_none_when_exit_cleanup_clears_it_after_the_lock(monkeypatch):
    """Exit cleanup can clear the global the moment the lock is released. get_pool() used to re-read the
    global after the lock (`return _pool`) and could hand back None; it now returns the pool it built or
    found. (The single read on the fast path is defensive: on a free-threaded build that is a race too.)"""
    import threading

    monkeypatch.setattr(database, "DATABASE_URL", "postgresql://probe/db")
    monkeypatch.setattr(database, "_pool", None)
    monkeypatch.setattr(psycopg_pool, "ConnectionPool", _QuietPool)
    real_lock = threading.Lock()

    class _ReleaseThenCleanupWins:
        def __enter__(self):
            real_lock.acquire()
            return self

        def __exit__(self, *exc):
            real_lock.release()
            database._pool = None  # exit cleanup runs right after the release
            return False

    monkeypatch.setattr(database, "_pool_lock", _ReleaseThenCleanupWins())
    assert isinstance(database.get_pool(), _QuietPool)


def test_exit_cleanup_waits_for_a_pool_being_built_and_closes_it(monkeypatch):
    """Cleanup that ran while another thread was building the pool saw no pool and returned; the new pool
    was then stored and never closed. Cleanup now takes the same lock."""
    import threading

    monkeypatch.setattr(database, "DATABASE_URL", "postgresql://probe/db")
    monkeypatch.setattr(database, "_pool", None)
    building, release = threading.Event(), threading.Event()
    built = []

    class _BlockedPool(_QuietPool):
        def __init__(self, *args, **kwargs):
            super().__init__()
            built.append(self)
            building.set()
            assert release.wait(timeout=5)

    monkeypatch.setattr(psycopg_pool, "ConnectionPool", _BlockedPool)
    builder = threading.Thread(target=database.get_pool, daemon=True)
    builder.start()
    assert building.wait(timeout=5)
    cleanup = threading.Thread(target=database._cleanup_pool, daemon=True)
    cleanup.start()
    cleanup.join(timeout=0.3)
    still_waiting = cleanup.is_alive()
    release.set()
    builder.join(timeout=5)
    cleanup.join(timeout=5)

    assert still_waiting, "cleanup did not wait for the pool being built"
    assert not builder.is_alive() and not cleanup.is_alive()
    assert built[0].closed and database._pool is None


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
