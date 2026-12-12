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
transaction. Only a retryable first attempt skips the liveness check; its
retry, fenced executions and direct get_db() callers are always checked.
"""
import logging
import atexit
import re
import threading
import time
from contextlib import ExitStack, contextmanager
from contextvars import ContextVar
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
# Startup tasks make their first queries on separate threads: without this, each built its own pool.
_pool_lock = threading.Lock()


def _cleanup_pool():
    global _pool
    with _pool_lock:  # never between another thread's build and its store (pool.open() does not block)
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
    r"\b(?:INSERT|UPDATE|DELETE|MERGE|INTO)\b|\bFOR\s+(?:KEY\s+)?SHARE\b"
    r"|\b(?:nextval|setval|set_config|pg_advisory\w*|pg_notify)\s*\(",
    re.I,
)


def _is_plain_read(sql) -> bool:
    """True only for a SELECT/WITH with no data-modifying clause, row lock or
    known side-effecting function call.

    Conservative by design: anything else (including a read that merely
    mentions a write keyword, or composed/bytes SQL) keeps the explicit
    transaction, which is always correct, only slower.
    """
    if not isinstance(sql, str):
        return False
    body = sql[_SKIP_LEADING.match(sql).end():]
    return bool(_READ_START.match(body)) and not _WRITE_OR_LOCK.search(sql)


# Set only around a checkout that will be retried on a lost connection (the first attempt of a
# non-fenced execute_one/execute_query): that checkout may skip the liveness round trip.
_may_skip_check: ContextVar[bool] = ContextVar("cyphward_may_skip_check", default=False)


def _check_unless_recent(conn) -> None:
    """Pool check hook (runs in the caller's thread): skip the liveness round trip only for a
    retryable checkout of a connection returned moments ago."""
    returned_at = getattr(conn, "_cyphward_returned_at", None)
    if (
        _may_skip_check.get()
        and returned_at is not None
        and time.monotonic() - returned_at < DB_POOL_CHECK_AFTER_IDLE_SECONDS
    ):
        return
    from psycopg_pool import ConnectionPool

    ConnectionPool.check_connection(conn)


def _leave_autocommit(conn) -> None:
    """Put a connection back in transaction mode before the pool sees it, so every
    get_db() caller keeps all-or-nothing writes; close it if that is impossible."""
    if getattr(conn, "closed", False):
        return  # broken or closed: the pool discards it
    try:
        conn.autocommit = False
    except psycopg.Error:
        conn.close()


def get_pool():
    """Return the process-wide pool, constructing it on first use.

    Construction failures propagate (and leave _pool unset) so the next call
    retries — fail fast instead of silently falling back to unlimited
    direct connections.
    """
    global _pool
    pool = _pool  # read once: exit cleanup may clear the global at any moment
    if pool is not None:
        return pool
    with _pool_lock:
        pool = _pool
        if pool is None:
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
                open=False,
                kwargs={"row_factory": dict_row, "prepare_threshold": None}
            )
            try:
                pool.open()
            except BaseException:
                # open() may have started worker threads: close the pool rather than abandon it, and keep
                # the original error.
                try:
                    pool.close(timeout=0)
                except Exception:
                    pass
                raise
            _pool = pool
            logger.info(
                "Cyphward PostgreSQL connection pool established (min=%s max=%s timeout=%ss).",
                DB_POOL_MIN, DB_POOL_MAX, DB_POOL_TIMEOUT_SECONDS,
            )
    return pool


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
    finally:
        conn._cyphward_returned_at = time.monotonic()
        pool.putconn(conn)


@contextmanager
def _checkout(*, may_skip_check: bool):
    """get_db(), letting the pool trust a just-returned connection for this checkout only."""
    with ExitStack() as stack:
        token = _may_skip_check.set(may_skip_check)
        try:
            conn = stack.enter_context(get_db())
        finally:
            _may_skip_check.reset(token)
        yield conn


def _run_query(sql: str, params: tuple, *, fetch_all: bool, fetch_one: bool):
    """Fence scoped executions; never replay their uncertain committed writes.

    Other callers retain the existing single transient-connection retry.
    """
    retryable = current_claim.get() is None
    plain_read = retryable and _is_plain_read(sql)
    attempts = 0
    while True:
        attempts += 1
        try:
            with _checkout(may_skip_check=retryable and attempts == 1) as conn:
                if plain_read:
                    conn.autocommit = True  # one statement, one transaction: no BEGIN/COMMIT trips
                    try:
                        with conn.cursor() as cur:
                            cur.execute(sql, params)
                            return _fetch(cur, fetch_all=fetch_all, fetch_one=fetch_one)
                    finally:
                        _leave_autocommit(conn)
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
