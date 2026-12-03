"""Snapshot write and read paths (Packet 04).

One request writes one snapshot. The write holds a per-organisation advisory lock from before the
state is read until the insert commits, so two requests for the same organisation are serialised:
each reads a settled state and gets the next `seq`. The read helpers use their own connections, so
the state is also fenced (see builder.FENCE_SQL): if anything moved while it was being read, it is
read again, up to MAX_ATTEMPTS, and then the request fails with a retryable error rather than
freezing a mixed state.

A retried request that carries the same `request_key` finds the first snapshot instead of making
another. An optional `on_insert` runs in the same transaction (a report row), so a snapshot and the
report generated from it appear together or not at all.
"""
import json
import re
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional

import psycopg.errors
from psycopg.types.json import Jsonb

from backend.app.core import database
from backend.app.core.plans import require_quota
from backend.app.core.database import execute_one, execute_query
from backend.app.snapshots import builder

MAX_ATTEMPTS = 3
REQUEST_KEY = re.compile(r"^[A-Za-z0-9._:-]{8,80}$")
COLUMNS = "id, org_id, seq, schema_version, scope, content_sha256, request_key, created_by, created_at"


# A snapshot build checks out one pooled connection for its transaction and, while it holds the per-organisation
# lock, more of them for the reads it makes (the shared pool is small and its checkout times out after 5 s). So
# waiting requests must not hold a connection: at most MAX_CONCURRENT_BUILDS run per process, the others wait on
# this semaphore (holding nothing) and give up after BUSY_WAIT_SECONDS, and the lock wait itself is bounded.
MAX_CONCURRENT_BUILDS = 3
BUSY_WAIT_SECONDS = 6.0
LOCK_WAIT_MS = 8000
_BUILD_SLOTS = threading.BoundedSemaphore(MAX_CONCURRENT_BUILDS)


class Busy(RuntimeError):
    """Too many snapshots are being prepared at once. The API maps it to 503 with Retry-After."""


@contextmanager
def build_slot():
    """One of the few concurrent heavy builds (snapshot or pack) this process allows. Holds no connection while waiting."""
    if not _BUILD_SLOTS.acquire(timeout=BUSY_WAIT_SECONDS):
        raise Busy("Other snapshots are being prepared right now.")
    try:
        yield
    finally:
        _BUILD_SLOTS.release()


class StateChanging(RuntimeError):
    """The organisation's data kept changing while the snapshot was read. The API maps it to 409."""


def valid_request_key(value: Optional[str]) -> bool:
    return value is None or bool(REQUEST_KEY.match(value))


def create(org: Dict[str, Any], user_id: Optional[str], *, request_key: Optional[str] = None,
           on_insert: Optional[Callable[[Any, Dict[str, Any]], Any]] = None, charge: bool = True) -> Dict[str, Any]:
    """Freeze the organisation's current state. Returns {"snapshot": row, "created": bool, "extra": ...}.

    A new snapshot counts against the plan's monthly reports quota (402 when it is used up). The check runs
    under the per-organisation lock, so two requests cannot both take the last unit. A retried request that
    finds its first snapshot is not charged again. A caller that charges the quota itself (it issues something
    that will reference this snapshot) passes charge=False."""
    try:
        with build_slot():
            return _create(org, user_id, request_key, on_insert, charge)
    except psycopg.errors.LockNotAvailable as exc:
        raise Busy("Another snapshot for this organisation is still being prepared.") from exc


def _create(org: Dict[str, Any], user_id: Optional[str], request_key: Optional[str],
            on_insert: Optional[Callable[[Any, Dict[str, Any]], Any]], charge: bool) -> Dict[str, Any]:
    org_id = str(org["id"])
    with database.get_db() as conn:
        with conn.transaction():
            conn.execute(f"SET LOCAL lock_timeout = '{LOCK_WAIT_MS}ms'")
            conn.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", (f"snapshot:{org_id}",))
            if request_key:
                row = conn.execute(f"SELECT {COLUMNS} FROM assessment_snapshots WHERE org_id = %s AND request_key = %s",
                                   (org_id, request_key)).fetchone()
                if row:
                    return {"snapshot": row, "created": False, "extra": None}
            if charge:
                require_quota(org, "reports")
            for _ in range(MAX_ATTEMPTS):
                before = builder.fence(org_id)
                now = datetime.now(timezone.utc)
                content = builder.build(org, now)
                if builder.fence(org_id) == before:
                    break
            else:
                raise StateChanging("The organisation's data changed while the snapshot was being read.")
            text = builder.canonical(content)
            content = json.loads(text)  # exactly what is hashed and stored
            seq = conn.execute("SELECT coalesce(max(seq), 0) + 1 AS seq FROM assessment_snapshots WHERE org_id = %s",
                               (org_id,)).fetchone()["seq"]
            row = conn.execute(
                f"INSERT INTO assessment_snapshots (org_id, seq, schema_version, content, content_sha256, request_key, "
                f"created_by, created_at) VALUES (%s, %s, %s, %s, %s, %s, %s, %s) RETURNING {COLUMNS}",
                (org_id, seq, builder.SCHEMA_VERSION, Jsonb(content), builder.sha256_of(text), request_key,
                 user_id, now)).fetchone()
            conn.execute(
                "INSERT INTO audit_log (org_id, user_id, action, resource_type, resource_id, metadata) "
                "VALUES (%s, %s, 'snapshot.created', 'assessment_snapshot', %s, %s)",
                (org_id, user_id, str(row["id"]), Jsonb({"seq": seq, "sha256": row["content_sha256"]})))
            extra = on_insert(conn, {**row, "content": content}) if on_insert else None
    return {"snapshot": row, "created": True, "extra": extra}


def get(org_id: str, snapshot_id: str) -> Optional[Dict[str, Any]]:
    """One snapshot with its content, only if it belongs to this organisation."""
    return execute_one(f"SELECT {COLUMNS}, content FROM assessment_snapshots WHERE org_id = %s AND id = %s",
                       (str(org_id), str(snapshot_id)))


def count(org_id: str) -> int:
    return (execute_one("SELECT count(*) AS n FROM assessment_snapshots WHERE org_id = %s", (str(org_id),)) or {}).get("n", 0)


def listing(org_id: str, limit: int = 50) -> List[Dict[str, Any]]:
    return execute_query(f"SELECT {COLUMNS} FROM assessment_snapshots WHERE org_id = %s "
                         "ORDER BY created_at DESC, seq DESC LIMIT %s", (str(org_id), limit)) or []


def verify(row: Dict[str, Any]) -> bool:
    """True when the stored content still hashes to the stored hash."""
    return builder.sha256_of(builder.canonical(row["content"])) == row["content_sha256"]


def for_plan(content: Dict[str, Any], starter: bool, *, cloud_security: bool = False) -> Dict[str, Any]:
    """Gate snapshot content on read: Starter sees security-only compliance; Cloud Security requires Scale/Enterprise.

    Defaults `cloud_security=False` (fail closed) so callers must opt in explicitly only for Scale/Enterprise.
    """
    allow_cloud = bool(cloud_security) and not starter
    if not starter and allow_cloud:
        return content
    base = content if allow_cloud else {k: v for k, v in content.items() if k != "internal_posture"}
    compliance = base.get("compliance") or {}
    reqs = compliance.get("requirements", [])
    if not allow_cloud:
        reqs = [{k: v for k, v in r.items() if k != "cloud_checks"} for r in reqs]
    if not starter:
        return {**base, "compliance": {**compliance, "requirements": reqs}}
    open_groups = {"security"}
    shown = [r for r in reqs if r["group"] in open_groups]
    locked = {**compliance, "requirements": shown, "attestations": [], "locked": True,
              "locked_requirement_count": len(reqs) - len(shown)}
    return {**base, "compliance": locked}


DEFAULT_RETENTION_MONTHS = 36  # 3 years
MIN_RETENTION_MONTHS, MAX_RETENTION_MONTHS = 12, 120


def retention_months(org: Dict[str, Any]) -> int:
    months = org.get("evidence_retention_months")
    return months if isinstance(months, int) and MIN_RETENTION_MONTHS <= months <= MAX_RETENTION_MONTHS else DEFAULT_RETENTION_MONTHS


def add_months(moment: datetime, months: int) -> datetime:
    """The same day `months` later (the last day of the month when that day does not exist)."""
    index = moment.year * 12 + (moment.month - 1) + months
    year, month = divmod(index, 12)
    month += 1
    last = [31, 29 if year % 4 == 0 and (year % 100 != 0 or year % 400 == 0) else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
    return moment.replace(year=year, month=month, day=min(moment.day, last))


def set_retention(org: Dict[str, Any], user_id: Optional[str], months: int) -> int:
    """Record the organisation's retention period (owner only at the API). Audited in the same transaction."""
    if not isinstance(months, int) or isinstance(months, bool) or not MIN_RETENTION_MONTHS <= months <= MAX_RETENTION_MONTHS:
        raise ValueError(f"Retention must be between {MIN_RETENTION_MONTHS} and {MAX_RETENTION_MONTHS} months.")
    org_id, previous = str(org["id"]), retention_months(org)
    with database.get_db() as conn:
        with conn.transaction():
            conn.execute("UPDATE organizations SET evidence_retention_months = %s WHERE id = %s", (months, org_id))
            conn.execute(
                "INSERT INTO audit_log (org_id, user_id, action, resource_type, resource_id, metadata) "
                "VALUES (%s, %s, 'snapshot.retention_set', 'organization', %s, %s)",
                (org_id, user_id, org_id, Jsonb({"previous_months": previous, "months": months})))
    return months


def summary(row: Dict[str, Any], months: int = DEFAULT_RETENTION_MONTHS) -> Dict[str, Any]:
    created = row["created_at"].astimezone(timezone.utc)
    return {"id": str(row["id"]), "seq": row["seq"], "schema_version": row["schema_version"], "scope": row["scope"],
            "content_sha256": row["content_sha256"], "created_by": str(row["created_by"]) if row.get("created_by") else None,
            "created_at": created.isoformat(), "retain_until": add_months(created, months).isoformat()}
