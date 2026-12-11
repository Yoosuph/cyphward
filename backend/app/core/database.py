"""Synchronous psycopg access with a single bounded pool.

Capacity contract (review P1 — processing and database capacity):
- exactly ONE pool per process, capped at DB_POOL_MAX connections;
- pool checkout waits up to DB_POOL_TIMEOUT_SECONDS and then raises
  psycopg_pool.PoolTimeout (mapped to HTTP 503 by the app) — there is no
  direct-connection fallback anywhere: opening unpooled connections under
  load amplifies saturation instead of applying backpressure;
- pool construction is fail-fast and retried on the next call — a transient
  failure never degrades into per-query unlimited connects.

The queries themselves are synchronous and run on the event loop; adopting
a consistently async driver across routes and workflows is the tracked
follow-up to move this work fully off the loop.

Round trips (the API and the database are ~140 ms apart): a plain read made
through execute_one/execute_query runs as one autocommit statement on a
connection returned moments ago — one round trip instead of four (liveness
check, BEGIN, statement, COMMIT). One statement is already one transaction in
PostgreSQL. Writes, row-locking reads and fenced executions keep the explicit
transaction.
"""
import logging
import atexit
import re
import time
from contextlib import contextmanager
import psycopg
from psycopg.rows import dict_row
from backend.app.core.execution_fence import current_claim, lock_claim
from backend.app.core.config import (
    DATABASE_URL,
    DB_POOL_MIN,
    DB_POOL_MAX,
    DB_POOL_TIMEOUT_SECONDS,
    DB_POOL_CHECK_AFTER_IDLE_SECONDS,
)

logger = logging.getLogger("cyphward.db")

_pool = None


def _cleanup_pool():
    global _pool
    if _pool is not None:
        try:
            _pool.close(timeout=1.0)
        except Exception:
            pass
        _pool = None


atexit.register(_cleanup_pool)


_SKIP_LEADING = re.compile(r"(?:\s+|--[^\n]*(?:\n|\Z)|/\*.*?\*/|\()*", re.S)
_READ_START = re.compile(r"(?:SELECT|WITH)\b", re.I)
_WRITE_OR_LOCK = re.compile(
    r"\b(?:INSERT|UPDATE|DELETE|MERGE|INTO)\b|\bFOR\s+(?:KEY\s+)?SHARE\b", re.I
)


def _is_plain_read(sql: str) -> bool:
    """True only for a SELECT/WITH that cannot write or lock rows.

    Conservative by design: anything else (including a read that merely
    mentions a write keyword) keeps the explicit transaction, which is
    always correct, only slower.
    """
    body = sql[_SKIP_LEADING.match(sql).end():]
    return bool(_READ_START.match(body)) and not _WRITE_OR_LOCK.search(sql)


# Bumped whenever a pooled connection is found broken: connections returned before then are checked
# again instead of trusted (after a pooler restart they are likely dead too).
_trust_epoch = 0


def _distrust_returned_connections() -> None:
    global _trust_epoch
    _trust_epoch += 1


def _check_unless_recent(conn) -> None:
    """Pool check hook: skip the liveness round trip for a connection returned moments ago."""
    stamp = getattr(conn, "_cyphward_returned", None)
    if (
        stamp is not None
        and stamp[0] == _trust_epoch
        and time.monotonic() - stamp[1] < DB_POOL_CHECK_AFTER_IDLE_SECONDS
    ):
        return
    from psycopg_pool import ConnectionPool

    ConnectionPool.check_connection(conn)


def _on_return(conn) -> None:
    """Pool reset hook: runs only for a healthy, idle connection going back into the pool.

    Restores transaction mode after a plain read switched to autocommit, so
    every get_db() caller keeps all-or-nothing writes.
    """
    if conn.autocommit:
        conn.autocommit = False
    conn._cyphward_returned = (_trust_epoch, time.monotonic())


def get_pool():
    """Return the process-wide pool, constructing it on first use.

    Construction failures propagate (and leave _pool unset) so the next call
    retries — fail fast instead of silently falling back to unlimited
    direct connections.
    """
    global _pool
    if _pool is None:
        if not DATABASE_URL:
            raise RuntimeError(
                "DATABASE_URL is not set. Configure it in backend/.env or the process environment."
            )
        from psycopg_pool import ConnectionPool

        pool = ConnectionPool(
            DATABASE_URL,
            min_size=DB_POOL_MIN,
            max_size=DB_POOL_MAX,
            timeout=DB_POOL_TIMEOUT_SECONDS,
            max_idle=30.0,
            reconnect_timeout=3.0,
            check=_check_unless_recent,
            reset=_on_return,
            open=False,
            kwargs={"row_factory": dict_row, "prepare_threshold": None}
        )
        pool.open()
        _pool = pool
        logger.info(
            "Cyphward PostgreSQL connection pool established (min=%s max=%s timeout=%ss).",
            DB_POOL_MIN, DB_POOL_MAX, DB_POOL_TIMEOUT_SECONDS,
        )
    return _pool


@contextmanager
def get_db():
    """Yields a pooled connection; returns it on exit.

    Saturation behavior: waits up to DB_POOL_TIMEOUT_SECONDS for a free
    connection, then raises psycopg_pool.PoolTimeout. Never opens a
    connection outside the pool (no unpooled fallback).
    """
    pool = get_pool()  # construction errors propagate; no direct-connect path
    conn = pool.getconn(timeout=DB_POOL_TIMEOUT_SECONDS)
    try:
        yield conn
    except psycopg.OperationalError:
        if getattr(conn, "broken", True):  # lost connection, not e.g. a statement timeout
            _distrust_returned_connections()
        raise
    finally:
        pool.putconn(conn)


def _run_query(sql: str, params: tuple, *, fetch_all: bool, fetch_one: bool):
    """Fence scoped executions; never replay their uncertain committed writes.

    Other callers retain the existing single transient-connection retry.
    """
    plain_read = current_claim.get() is None and _is_plain_read(sql)
    attempts = 0
    while True:
        attempts += 1
        try:
            with get_db() as conn:
                if plain_read:
                    conn.autocommit = True  # one statement, one transaction: no BEGIN/COMMIT trips
                    with conn.cursor() as cur:
                        cur.execute(sql, params)
                        return _fetch(cur, fetch_all=fetch_all, fetch_one=fetch_one)
                with conn.transaction():
                    with conn.cursor() as cur:
                        claim = current_claim.get()
                        if claim is not None:
                            lock_claim(cur, claim)
                        cur.execute(sql, params)
                        res = _fetch(cur, fetch_all=fetch_all, fetch_one=fetch_one)
                return res
        except psycopg.OperationalError as e:
            if attempts >= 2 or current_claim.get() is not None:
                logger.error("Database operation failed (automatic execution replay disabled): %s", e)
                raise
            logger.warning(f"Transient OperationalError (attempt {attempts}), retrying: {e}")


def _fetch(cur, *, fetch_all: bool, fetch_one: bool):
    if not cur.description:
        return None
    if fetch_all:
        return cur.fetchall()
    if fetch_one:
        return cur.fetchone()
    return None


def execute_query(sql: str, params: tuple = ()):
    """Execute a query and return all matching rows as dictionaries."""
    return _run_query(sql, params, fetch_all=True, fetch_one=False)


def execute_one(sql: str, params: tuple = ()):
    """Execute a query and return a single row as a dictionary."""
    return _run_query(sql, params, fetch_all=False, fetch_one=True)


def execute_many(sql: str, params_seq: list):
    """Execute a batch parameterized query efficiently across multiple parameter tuples."""
    if not params_seq:
        return
    with get_db() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                claim = current_claim.get()
                if claim is not None:
                    lock_claim(cur, claim)
                cur.executemany(sql, params_seq)
