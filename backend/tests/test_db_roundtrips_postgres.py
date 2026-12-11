"""Round trips per pooled query, counted from the real wire protocol (libpq trace).

The API (AWS af-south-1) and the database (Supabase eu-west-1) are about 140 ms apart, and every pooled
query used to make four trips: a pool liveness check, BEGIN, the statement and COMMIT. Plain reads now make
one: the liveness check is skipped for a connection returned moments ago, and a single read runs as its
own statement (PostgreSQL already makes one statement one transaction). Writes, row-locking reads and
fenced executions keep their explicit transaction, and every connection goes back to the pool in normal
transaction mode.

Runs against the disposable loopback cyphward_test database only (CI job "PostgreSQL admission and
execution races").
"""
import os
import tempfile
import uuid

import time

import psycopg
import pytest
from psycopg import pq
from psycopg.conninfo import conninfo_to_dict

from backend.app.core import database


@pytest.fixture
def pool_of(monkeypatch):
    """Build the app's real pool against cyphward_test with a chosen size; closed afterwards."""
    url = os.environ.get("CYPHWARD_TEST_DATABASE_URL")
    if not url:
        pytest.skip("Set CYPHWARD_TEST_DATABASE_URL to the disposable local cyphward_test database")
    info = conninfo_to_dict(url)
    if info.get("dbname") != "cyphward_test" or info.get("host") not in {"127.0.0.1", "localhost", "::1"}:
        pytest.fail("Refusing to run outside the local cyphward_test database")
    built = []

    def build(size: int = 1, max_size: int | None = None):
        monkeypatch.setattr(database, "DATABASE_URL", url)
        monkeypatch.setattr(database, "DB_POOL_MIN", size)
        monkeypatch.setattr(database, "DB_POOL_MAX", max_size or size)
        monkeypatch.setattr(database, "_pool", None)
        pool = database.get_pool()
        pool.wait(timeout=10)
        built.append(pool)
        return pool

    yield build
    for pool in built:
        pool.close()


def _only_connection(pool):
    conn = pool.getconn()
    pool.putconn(conn)
    return conn


class Wire:
    """Trace one connection's protocol messages while the block runs."""

    def __init__(self, conn):
        self.conn = conn
        self.lines: list[str] = []

    def __enter__(self):
        self._file = tempfile.NamedTemporaryFile(mode="r", suffix=".trace")
        self.conn.pgconn.trace(self._file.fileno())
        try:
            self.conn.pgconn.set_trace_flags(pq.Trace.SUPPRESS_TIMESTAMPS)
        except psycopg.NotSupportedError:  # libpq < 14
            self.conn.pgconn.untrace()
            pytest.skip("libpq 14+ is needed to trace protocol messages")
        return self

    def __exit__(self, *exc):
        self.conn.pgconn.untrace()
        self._file.seek(0)
        self.lines = [line for line in self._file.read().splitlines() if line[:2] in ("F\t", "B\t")]
        self._file.close()
        return False

    @property
    def round_trips(self) -> int:
        return sum(1 for line in self.lines if line.startswith("B\t") and "\tReadyForQuery" in line)

    @property
    def sent(self) -> str:
        return "\n".join(line for line in self.lines if line.startswith("F\t"))


def _bucket() -> str:
    return f"roundtrip-test:{uuid.uuid4()}"


def _cleanup(*buckets):
    database.execute_query("DELETE FROM rate_limits WHERE bucket_key = ANY(%s)", (list(buckets),))


def test_plain_read_is_one_round_trip_on_a_recently_used_connection(pool_of):
    pool = pool_of(1)
    conn = _only_connection(pool)
    assert database.execute_one("SELECT 1 AS ok") == {"ok": 1}  # the connection was just used

    with Wire(conn) as one:
        assert database.execute_one("SELECT %s::int AS ok", (7,)) == {"ok": 7}
    with Wire(conn) as many:
        assert database.execute_query("SELECT g AS n FROM generate_series(1, %s) g", (3,)) == [
            {"n": 1}, {"n": 2}, {"n": 3},
        ]

    for wire in (one, many):
        assert wire.round_trips == 1, wire.lines
        assert "BEGIN" not in wire.sent and "COMMIT" not in wire.sent


def test_write_keeps_its_explicit_transaction(pool_of):
    pool = pool_of(1)
    conn = _only_connection(pool)
    bucket = _bucket()
    try:
        with Wire(conn) as wire:
            row = database.execute_one(
                "INSERT INTO rate_limits (bucket_key, window_start, count) VALUES (%s, now(), 1) RETURNING count",
                (bucket,),
            )
        assert row == {"count": 1}
        assert '"BEGIN"' in wire.sent and '"COMMIT"' in wire.sent
    finally:
        _cleanup(bucket)


def test_row_locking_read_keeps_its_explicit_transaction(pool_of):
    pool = pool_of(1)
    conn = _only_connection(pool)
    with Wire(conn) as wire:
        database.execute_query("SELECT bucket_key FROM rate_limits WHERE bucket_key = %s FOR UPDATE", (_bucket(),))
    assert '"BEGIN"' in wire.sent and '"COMMIT"' in wire.sent


def test_fenced_read_keeps_its_explicit_transaction_and_claim_lock(pool_of, monkeypatch):
    pool = pool_of(1)
    conn = _only_connection(pool)
    locked = []
    monkeypatch.setattr(database, "lock_claim", lambda cur, claim: locked.append(claim))
    token = database.current_claim.set("claim-under-test")
    try:
        with Wire(conn) as wire:
            assert database.execute_one("SELECT 1 AS ok") == {"ok": 1}
    finally:
        database.current_claim.reset(token)
    assert locked == ["claim-under-test"]
    assert '"BEGIN"' in wire.sent and '"COMMIT"' in wire.sent


def test_a_read_hands_its_connection_back_in_transaction_mode(pool_of):
    """Direct get_db() users rely on transactions: an exception must still undo every write."""
    pool = pool_of(1)
    database.execute_one("SELECT 1 AS ok")
    first, second = _bucket(), _bucket()
    try:
        with pytest.raises(RuntimeError, match="abandon"):
            with database.get_db() as conn:
                assert conn.autocommit is False
                with conn.cursor() as cur:
                    for bucket in (first, second):
                        cur.execute(
                            "INSERT INTO rate_limits (bucket_key, window_start, count) VALUES (%s, now(), 1)",
                            (bucket,),
                        )
                raise RuntimeError("abandon before commit")
        left = database.execute_one(
            "SELECT count(*) AS n FROM rate_limits WHERE bucket_key = ANY(%s)", ([first, second],)
        )
        assert left == {"n": 0}
    finally:
        _cleanup(first, second)


def test_a_connection_idle_past_the_window_is_checked_first(pool_of, monkeypatch):
    pool = pool_of(1)
    conn = _only_connection(pool)
    database.execute_one("SELECT 1 AS ok")
    monkeypatch.setattr(database, "DB_POOL_CHECK_AFTER_IDLE_SECONDS", 0.0)

    with Wire(conn) as wire:
        assert database.execute_one("SELECT 2 AS ok") == {"ok": 2}

    assert wire.round_trips == 2, wire.lines  # liveness check, then the read
    assert wire.sent.splitlines()[0].startswith('F\t5\tQuery\t ""')


def _terminate(*conns):
    """Kill the backends behind pooled connections and wait until they are really gone."""
    url = os.environ["CYPHWARD_TEST_DATABASE_URL"]
    pids = [conn.info.backend_pid for conn in conns]
    with psycopg.connect(url, autocommit=True) as killer:
        for pid in pids:
            killer.execute("SELECT pg_terminate_backend(%s)", (pid,))
        deadline = time.monotonic() + 10
        while killer.execute("SELECT count(*) FROM pg_stat_activity WHERE pid = ANY(%s)", (pids,)).fetchone()[0]:
            assert time.monotonic() < deadline, "terminated backends did not exit"
            time.sleep(0.05)


def test_direct_get_db_never_receives_an_unchecked_dead_connection(pool_of):
    """Direct get_db() callers have no retry, so their checkout is always checked, as before."""
    pool = pool_of(1)
    database.execute_one("SELECT 1 AS ok")  # the connection was just used
    _terminate(_only_connection(pool))

    with database.get_db() as conn:
        with conn.transaction():
            assert conn.execute("SELECT 4 AS ok").fetchone() == {"ok": 4}


def test_fenced_query_never_receives_an_unchecked_dead_connection(pool_of, monkeypatch):
    """Fenced executions never retry, so their checkout is always checked."""
    pool = pool_of(1)
    database.execute_one("SELECT 1 AS ok")
    _terminate(_only_connection(pool))
    monkeypatch.setattr(database, "lock_claim", lambda cur, claim: None)
    token = database.current_claim.set("claim-under-test")
    try:
        assert database.execute_one("SELECT 5 AS ok") == {"ok": 5}
    finally:
        database.current_claim.reset(token)


def test_dropped_connections_cost_one_checked_retry(pool_of):
    """Every pooled connection died moments after use (say a pooler restart): the first attempt may meet
    a dead one, and the retry is checked, so reads and writes still succeed, and a write lands once."""
    pool = pool_of(2)
    with database.get_db() as first, database.get_db() as second:
        held = [first, second]
    _terminate(*held)
    assert database.execute_one("SELECT 3 AS ok") == {"ok": 3}

    with database.get_db() as first, database.get_db() as second:
        held = [first, second]
    _terminate(*held)
    bucket = _bucket()
    try:
        database.execute_one(
            "INSERT INTO rate_limits (bucket_key, window_start, count) VALUES (%s, now(), 1) RETURNING count",
            (bucket,),
        )
        assert database.execute_one(
            "SELECT count(*) AS n FROM rate_limits WHERE bucket_key = %s", (bucket,)
        ) == {"n": 1}
    finally:
        _cleanup(bucket)


def test_sequential_queries_reuse_one_connection(pool_of):
    """Connections go back into the pool synchronously, so one caller never makes the pool grow."""
    pool = pool_of(1, max_size=4)
    for n in range(30):
        assert database.execute_one("SELECT %s::int AS n", (n,)) == {"n": n}
    assert pool.get_stats()["connections_num"] == 1
