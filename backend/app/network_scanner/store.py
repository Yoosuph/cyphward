"""Database operations for Cyphward Network Scanner (`network_sensors`, `network_scan_runs`, `network_findings`).

Security & concurrency invariants enforced here:
- Every customer query filters explicitly by `org_id`.
- Customer read queries NEVER select `enrollment_token_hash` or `api_key_hash`.
- Global lock hierarchy (`organizations` -> `network_sensors` -> `network_scan_runs` -> `network_findings`)
  with consistent `FOR UPDATE` on `network_sensors` prevents lock-upgrade & AB-BA deadlocks across
  org soft-delete, sensor creation, enrollment, revocation, heartbeat, claim, ingest, complete, and fail.
- Enrollment tokens (`cws_enroll_...`) are single-use, 15-minute TTL, hashed with SHA-256, and wiped
  atomically inside `organizations FOR UPDATE -> network_sensors FOR UPDATE` while re-verifying plan caps.
- Sensor API keys (`cws_live_...`) are stored only as SHA-256 hashes and scoped strictly to `(org_id, sensor_id)`.
- Claiming queued daemon runs uses `FOR UPDATE OF r SKIP LOCKED`, filters out suspended/deleted orgs in SQL,
  and reaps expired running leases. Heartbeat lease renewal checks `active_run_id`, non-expired lease,
  and a 2-hour hard ceiling so crashed/restarted daemons never wedge a run permanently.
- Finding auto-resolution never fires on truncated runs and requires explicit `hosts_targeted > 0`,
  `effective_cidrs`, and `effective_ports` coverage before resolving any open finding.
"""
import ipaddress
import json
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Sequence, Tuple, Union
from uuid import UUID

import psycopg.errors
from fastapi import HTTPException

from backend.app.billing.subscriptions import resolve_plan
from backend.app.core import config
from backend.app.core.auth import log_audit
from backend.app.core.database import execute_one, execute_query, get_db
from backend.app.core.security import hash_opaque_token
from backend.app.core.suspension import suspended_refusal
from backend.app.network_scanner import contracts

ONLINE_THRESHOLD_SECONDS = 180
MAX_RUN_ABSOLUTE_DURATION_HOURS = 2

# Explicit non-secret column list for every customer-facing read.
PUBLIC_SENSOR_COLUMNS = (
    "id, org_id, name, status, api_key_prefix, hostname, os, arch, sensor_version, "
    "allowed_cidrs, last_seen_at, enrolled_at, enrollment_expires_at, "
    "created_by, created_at, updated_at, revoked_at"
)

RUN_SUMMARY_COLUMNS = (
    "id, org_id, sensor_id, client_run_id, trigger_mode, status, "
    "requested_cidrs, requested_ports, effective_ports, effective_cidrs, excluded_cidrs, sensor_version, "
    "hosts_targeted, hosts_discovered, open_ports_count, truncated, total_findings_before_truncation, "
    "findings_summary, progress, error_message, requested_by, requested_at, claimed_at, started_at, completed_at"
)

RUN_SUMMARY_COLUMNS_R = ", ".join(f"r.{col.strip()}" for col in RUN_SUMMARY_COLUMNS.split(","))


def _timeouts(cur) -> None:
    cur.execute("SET LOCAL lock_timeout = '5s'")
    cur.execute("SET LOCAL statement_timeout = '15s'")


def _parse_uuid(value: str, *, label: str = "identifier") -> str:
    try:
        return str(UUID(str(value).strip()))
    except (TypeError, ValueError, AttributeError):
        raise HTTPException(422, f"Invalid {label}.")


def _sensor_connectivity(row: Dict[str, Any], now: Optional[datetime] = None) -> str:
    status = row["status"]
    if status != "active":
        return status
    last_seen = row.get("last_seen_at")
    if last_seen is None:
        return "offline"
    now = now or datetime.now(timezone.utc)
    if isinstance(last_seen, datetime):
        ts = last_seen if last_seen.tzinfo else last_seen.replace(tzinfo=timezone.utc)
        if (now - ts).total_seconds() <= ONLINE_THRESHOLD_SECONDS:
            return "online"
    return "offline"


def _serialize_sensor(row: Dict[str, Any], *, latest_run: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    return {
        "id": str(row["id"]),
        "org_id": str(row["org_id"]),
        "name": row["name"],
        "status": row["status"],
        "connectivity": _sensor_connectivity(row),
        "api_key_prefix": row.get("api_key_prefix"),
        "hostname": row.get("hostname"),
        "os": row.get("os"),
        "arch": row.get("arch"),
        "sensor_version": row.get("sensor_version"),
        "allowed_cidrs": list(row.get("allowed_cidrs") or []),
        "last_seen_at": row.get("last_seen_at"),
        "enrolled_at": row.get("enrolled_at"),
        "enrollment_expires_at": row.get("enrollment_expires_at") if row["status"] == "pending_enrollment" else None,
        "created_by": str(row["created_by"]) if row.get("created_by") else None,
        "created_at": row.get("created_at"),
        "updated_at": row.get("updated_at"),
        "revoked_at": row.get("revoked_at"),
        "latest_run": latest_run,
    }


def _serialize_run(row: Dict[str, Any], *, include_hosts: bool = False) -> Dict[str, Any]:
    out = {
        "id": str(row["id"]),
        "org_id": str(row["org_id"]),
        "sensor_id": str(row["sensor_id"]),
        "sensor_name": row.get("sensor_name"),
        "client_run_id": row.get("client_run_id"),
        "trigger_mode": row["trigger_mode"],
        "status": row["status"],
        "requested_cidrs": list(row.get("requested_cidrs") or []),
        "requested_ports": list(row.get("requested_ports") or []),
        "effective_ports": list(row.get("effective_ports") or []),
        "effective_cidrs": list(row.get("effective_cidrs") or []),
        "excluded_cidrs": list(row.get("excluded_cidrs") or []),
        "sensor_version": row.get("sensor_version"),
        "hosts_targeted": row.get("hosts_targeted", 0),
        "hosts_discovered": row.get("hosts_discovered", 0),
        "open_ports_count": row.get("open_ports_count", 0),
        "truncated": bool(row.get("truncated", False)),
        "total_findings_before_truncation": row.get("total_findings_before_truncation", 0),
        "findings_summary": row.get("findings_summary") or {"critical": 0, "high": 0, "medium": 0, "low": 0, "info": 0, "total": 0},
        "progress": row.get("progress") or {},
        "error_message": row.get("error_message"),
        "requested_by": str(row["requested_by"]) if row.get("requested_by") else None,
        "requested_at": row.get("requested_at"),
        "claimed_at": row.get("claimed_at"),
        "started_at": row.get("started_at"),
        "completed_at": row.get("completed_at"),
    }
    if include_hosts:
        out["hosts"] = list(row.get("hosts_snapshot") or [])
    return out


def _serialize_finding(row: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "id": str(row["id"]),
        "org_id": str(row["org_id"]),
        "sensor_id": str(row["sensor_id"]),
        "sensor_name": row.get("sensor_name"),
        "last_run_id": str(row["last_run_id"]),
        "fingerprint": row["fingerprint"],
        "check_id": row["check_id"],
        "category": row["category"],
        "title": row["title"],
        "severity": row["severity"],
        "status": row["status"],
        "host_ip": row["host_ip"],
        "hostname": row.get("hostname"),
        "port": row["port"],
        "protocol": row["protocol"],
        "description": row["description"],
        "remediation": row["remediation"],
        "evidence": row.get("evidence") or {},
        "accepted_note": row.get("accepted_note"),
        "accepted_by": str(row["accepted_by"]) if row.get("accepted_by") else None,
        "accepted_at": row.get("accepted_at"),
        "first_seen_at": row.get("first_seen_at"),
        "last_seen_at": row.get("last_seen_at"),
        "resolved_at": row.get("resolved_at"),
        "created_at": row.get("created_at"),
        "updated_at": row.get("updated_at"),
    }


def _org_entitlement_state(cur, org_id: str, *, lock_org: bool = False) -> Tuple[Optional[str], bool, int]:
    """Return (suspension_status, has_internal_scanner, max_internal_sensors) inside an active cursor."""
    sql = "SELECT id, plan FROM organizations WHERE id = %s" + (" FOR UPDATE" if lock_org else "")
    cur.execute(sql, (org_id,))
    org = cur.fetchone()
    if not org:
        return ("deleted", False, 0)
    cur.execute("SELECT status FROM organization_suspensions WHERE org_id = %s", (org_id,))
    susp = cur.fetchone()
    susp_status = susp["status"] if susp else None
    cur.execute("SELECT * FROM subscriptions WHERE org_id = %s", (org_id,))
    sub = cur.fetchone()
    ent = resolve_plan(org, sub)
    enabled = bool(ent.get("internal_scanner", False))
    cap = max(0, int(ent.get("max_internal_sensors") or 0)) if enabled else 0
    return (susp_status, enabled, cap)


def _reap_expired_runs(cur, org_id: str, sensor_id: str) -> None:
    """Fail any running dashboard scan on this sensor whose lease expired or exceeded the hard ceiling."""
    cur.execute(
        """
        UPDATE network_scan_runs
        SET status = 'failed',
            error_message = 'Sensor run timed out before reporting results.',
            lease_expires_at = NULL,
            completed_at = clock_timestamp()
        WHERE org_id = %s
          AND sensor_id = %s
          AND status = 'running'
          AND (
            lease_expires_at < clock_timestamp()
            OR claimed_at < clock_timestamp() - make_interval(hours => %s)
          )
        """,
        (org_id, sensor_id, MAX_RUN_ABSOLUTE_DURATION_HOURS),
    )


# ── Dashboard operations ──────────────────────────────────────────────────
def list_sensors_for_admin(org_id: str, *, include_revoked: bool = False) -> List[Dict[str, Any]]:
    """List sensors for an org (used by protective revocation screen even on downgraded/lapsed plans)."""
    sql = f"SELECT {PUBLIC_SENSOR_COLUMNS} FROM network_sensors WHERE org_id = %s"
    if not include_revoked:
        sql += " AND status <> 'revoked'"
    sql += " ORDER BY created_at DESC"
    rows = execute_query(sql, (org_id,)) or []
    return [_serialize_sensor(r) for r in rows]


def create_sensor(
    org_id: str,
    user_id: Optional[str],
    *,
    name: str,
) -> Dict[str, Any]:
    raw_token = f"cws_enroll_{secrets.token_urlsafe(32)}"
    token_hash = hash_opaque_token(raw_token)
    expires_at = datetime.now(timezone.utc) + timedelta(seconds=config.NETWORK_SCANNER_ENROLL_TTL_SECONDS)

    with get_db() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                _timeouts(cur)
                # Lock organization row and re-verify suspension + live plan cap atomically (prevents TOCTOU races).
                susp_status, entitled, live_max = _org_entitlement_state(cur, org_id, lock_org=True)
                if susp_status == "deleted":
                    raise HTTPException(404, "Organization not found.")
                if susp_status == "suspended":
                    raise suspended_refusal()
                if not entitled or live_max <= 0:
                    raise HTTPException(
                        403,
                        "Internal Security (internal network & Active Directory sensor) is included on the Scale and Enterprise plans.",
                    )
                cur.execute(
                    "SELECT count(*) AS n FROM network_sensors WHERE org_id = %s AND status <> 'revoked'",
                    (org_id,),
                )
                used = int((cur.fetchone() or {}).get("n") or 0)
                if used >= live_max:
                    raise HTTPException(
                        402,
                        f"Network Sensor limit reached for your plan ({used}/{live_max}). "
                        "Revoke an unused sensor or upgrade to Enterprise.",
                    )
                cur.execute(
                    f"""
                    INSERT INTO network_sensors
                      (org_id, name, status, enrollment_token_hash, enrollment_expires_at, created_by)
                    VALUES (%s, %s, 'pending_enrollment', %s, %s, %s)
                    RETURNING {PUBLIC_SENSOR_COLUMNS}
                    """,
                    (org_id, name, token_hash, expires_at, user_id),
                )
                row = cur.fetchone()

    sensor = _serialize_sensor(row)
    log_audit(
        org_id,
        user_id,
        "network_scanner.sensor_created",
        resource_type="network_sensor",
        resource_id=sensor["id"],
        metadata={"name": name},
    )
    return {
        "sensor": sensor,
        "enrollment_token": raw_token,
        "enrollment_expires_at": expires_at,
        "api_url": config.NETWORK_SCANNER_API_PUBLIC_URL,
    }


def update_sensor(
    org_id: str,
    sensor_id: str,
    user_id: Optional[str],
    *,
    name: Optional[str] = None,
    status: Optional[str] = None,
) -> Dict[str, Any]:
    sid = _parse_uuid(sensor_id, label="sensor_id")
    with get_db() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                _timeouts(cur)
                cur.execute(
                    f"SELECT {PUBLIC_SENSOR_COLUMNS} FROM network_sensors WHERE id = %s AND org_id = %s FOR UPDATE",
                    (sid, org_id),
                )
                existing = cur.fetchone()
                if not existing:
                    raise HTTPException(404, "Network sensor not found.")
                if existing["status"] == "revoked":
                    raise HTTPException(409, "A revoked sensor cannot be modified.")
                if status is not None and existing["status"] == "pending_enrollment":
                    raise HTTPException(409, "Complete sensor enrollment before pausing or activating it.")
                sets: List[str] = ["updated_at = clock_timestamp()"]
                params: List[Any] = []
                if name is not None:
                    sets.append("name = %s")
                    params.append(name)
                if status is not None:
                    sets.append("status = %s")
                    params.append(status)
                params.extend([sid, org_id])
                cur.execute(
                    f"UPDATE network_sensors SET {', '.join(sets)} WHERE id = %s AND org_id = %s "
                    f"RETURNING {PUBLIC_SENSOR_COLUMNS}",
                    tuple(params),
                )
                updated = cur.fetchone()

    sensor = _serialize_sensor(updated)
    log_audit(
        org_id,
        user_id,
        "network_scanner.sensor_updated",
        resource_type="network_sensor",
        resource_id=sid,
        metadata={"name": name, "status": status},
    )
    return sensor


def revoke_sensor(org_id: str, sensor_id: str, user_id: Optional[str], *, reason: str = "dashboard") -> Dict[str, Any]:
    sid = _parse_uuid(sensor_id, label="sensor_id")
    cancelled_runs: List[str] = []
    with get_db() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                _timeouts(cur)
                # Lock order: network_sensors -> network_scan_runs.
                cur.execute(
                    f"SELECT {PUBLIC_SENSOR_COLUMNS} FROM network_sensors WHERE id = %s AND org_id = %s FOR UPDATE",
                    (sid, org_id),
                )
                existing = cur.fetchone()
                if not existing:
                    raise HTTPException(404, "Network sensor not found.")
                if existing["status"] == "revoked":
                    return {"sensor": _serialize_sensor(existing), "runs_cancelled": 0}
                cur.execute(
                    f"""
                    UPDATE network_sensors
                    SET status = 'revoked',
                        api_key_hash = NULL,
                        enrollment_token_hash = NULL,
                        enrollment_expires_at = NULL,
                        revoked_at = clock_timestamp(),
                        updated_at = clock_timestamp()
                    WHERE id = %s AND org_id = %s
                    RETURNING {PUBLIC_SENSOR_COLUMNS}
                    """,
                    (sid, org_id),
                )
                revoked = cur.fetchone()
                cur.execute(
                    """
                    UPDATE network_scan_runs
                    SET status = 'cancelled',
                        lease_expires_at = NULL,
                        completed_at = clock_timestamp()
                    WHERE org_id = %s AND sensor_id = %s AND status IN ('queued', 'running')
                    RETURNING id
                    """,
                    (org_id, sid),
                )
                cancelled_runs = [str(r["id"]) for r in cur.fetchall()]

    log_audit(
        org_id,
        user_id,
        "network_scanner.sensor_revoked",
        resource_type="network_sensor",
        resource_id=sid,
        metadata={"runs_cancelled": len(cancelled_runs), "reason": reason},
    )
    return {"sensor": _serialize_sensor(revoked), "runs_cancelled": len(cancelled_runs)}


def queue_dashboard_run(
    org_id: str,
    sensor_id: str,
    user_id: Optional[str],
    *,
    requested_cidrs: Optional[List[str]] = None,
    ports: Optional[List[int]] = None,
) -> Dict[str, Any]:
    sid = _parse_uuid(sensor_id, label="sensor_id")
    with get_db() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                _timeouts(cur)
                cur.execute(
                    "SELECT id, name, status, allowed_cidrs FROM network_sensors WHERE id = %s AND org_id = %s FOR UPDATE",
                    (sid, org_id),
                )
                sensor = cur.fetchone()
                if not sensor:
                    raise HTTPException(404, "Network sensor not found.")
                if sensor["status"] == "pending_enrollment":
                    raise HTTPException(409, "Enroll the sensor on your host before queuing scans.")
                if sensor["status"] == "paused":
                    raise HTTPException(409, "Sensor is paused. Resume it before queuing a scan.")
                if sensor["status"] == "revoked":
                    raise HTTPException(409, "Cannot queue a scan on a revoked sensor.")

                cidrs = list(requested_cidrs or [])
                if not cidrs:
                    for raw in list(sensor.get("allowed_cidrs") or []):
                        try:
                            cidrs.append(contracts.validate_private_cidr(raw))
                        except ValueError:
                            continue
                if not cidrs:
                    raise HTTPException(
                        422,
                        "No private target CIDRs were provided and the sensor has not reported local allowed_cidrs yet.",
                    )

                _reap_expired_runs(cur, org_id, sid)
                try:
                    cur.execute(
                        f"""
                        INSERT INTO network_scan_runs
                          (org_id, sensor_id, trigger_mode, status, requested_cidrs, requested_ports, requested_by)
                        VALUES (%s, %s, 'dashboard_queued', 'queued', %s::jsonb, %s::jsonb, %s)
                        RETURNING {RUN_SUMMARY_COLUMNS}
                        """,
                        (org_id, sid, json.dumps(cidrs), json.dumps(ports or []), user_id),
                    )
                    run_row = cur.fetchone()
                except psycopg.errors.UniqueViolation:
                    raise HTTPException(409, "This sensor already has a queued or running scan.")

    run_row["sensor_name"] = sensor["name"]
    run = _serialize_run(run_row)
    log_audit(
        org_id,
        user_id,
        "network_scanner.run_queued",
        resource_type="network_scan_run",
        resource_id=run["id"],
        metadata={"sensor_id": sid, "requested_cidrs": cidrs, "ports_count": len(ports or [])},
    )
    return run


def cancel_run(org_id: str, run_id: str, user_id: Optional[str]) -> Dict[str, Any]:
    """Cancel a queued or running scan run cleanly without needing to revoke the sensor."""
    rid = _parse_uuid(run_id, label="run_id")
    with get_db() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                _timeouts(cur)
                # Look up sensor_id first so we always acquire locks in global order: network_sensors -> network_scan_runs.
                cur.execute(
                    "SELECT sensor_id FROM network_scan_runs WHERE id = %s AND org_id = %s",
                    (rid, org_id),
                )
                ref = cur.fetchone()
                if not ref:
                    raise HTTPException(404, "Network scan run not found.")
                sid = ref["sensor_id"]
                cur.execute(
                    "SELECT id, name FROM network_sensors WHERE id = %s AND org_id = %s FOR UPDATE",
                    (sid, org_id),
                )
                sensor = cur.fetchone()
                if not sensor:
                    raise HTTPException(404, "Network scan run not found.")
                cur.execute(
                    f"""
                    SELECT {RUN_SUMMARY_COLUMNS}
                    FROM network_scan_runs
                    WHERE id = %s AND org_id = %s AND sensor_id = %s
                    FOR UPDATE
                    """,
                    (rid, org_id, sid),
                )
                rrow = cur.fetchone()
                if not rrow:
                    raise HTTPException(404, "Network scan run not found.")
                if rrow["status"] == "cancelled":
                    rrow["sensor_name"] = sensor["name"]
                    return _serialize_run(rrow)
                if rrow["status"] not in ("queued", "running"):
                    raise HTTPException(409, f"Run cannot be cancelled from status '{rrow['status']}'.")
                cur.execute(
                    f"""
                    UPDATE network_scan_runs
                    SET status = 'cancelled',
                        lease_expires_at = NULL,
                        completed_at = clock_timestamp()
                    WHERE id = %s AND org_id = %s AND sensor_id = %s
                    RETURNING {RUN_SUMMARY_COLUMNS}
                    """,
                    (rid, org_id, sid),
                )
                updated = cur.fetchone()

    updated["sensor_name"] = sensor["name"]
    log_audit(
        org_id,
        user_id,
        "network_scanner.run_cancelled",
        resource_type="network_scan_run",
        resource_id=rid,
        metadata={"sensor_id": str(sid), "from": rrow["status"]},
    )
    return _serialize_run(updated)


def get_overview(
    org_id: str,
    *,
    max_sensors: int,
    include_revoked: bool = False,
) -> Dict[str, Any]:
    sensor_sql = f"SELECT {PUBLIC_SENSOR_COLUMNS} FROM network_sensors WHERE org_id = %s"
    if not include_revoked:
        sensor_sql += " AND status <> 'revoked'"
    sensor_sql += " ORDER BY created_at DESC"
    sensor_rows = execute_query(sensor_sql, (org_id,)) or []

    latest_runs_rows = execute_query(
        f"""
        SELECT DISTINCT ON (r.sensor_id) {RUN_SUMMARY_COLUMNS_R}, s.name AS sensor_name
        FROM network_scan_runs r
        JOIN network_sensors s ON s.id = r.sensor_id AND s.org_id = r.org_id
        WHERE r.org_id = %s
        ORDER BY r.sensor_id, r.requested_at DESC, r.id DESC
        """,
        (org_id,),
    ) or []
    latest_by_sensor = {str(r["sensor_id"]): _serialize_run(r) for r in latest_runs_rows}

    sensors = [
        _serialize_sensor(row, latest_run=latest_by_sensor.get(str(row["id"])))
        for row in sensor_rows
    ]

    recent_runs_rows = execute_query(
        f"""
        SELECT {RUN_SUMMARY_COLUMNS_R}, s.name AS sensor_name
        FROM network_scan_runs r
        JOIN network_sensors s ON s.id = r.sensor_id AND s.org_id = r.org_id
        WHERE r.org_id = %s
        ORDER BY r.requested_at DESC, r.id DESC
        LIMIT 25
        """,
        (org_id,),
    ) or []
    recent_runs = [_serialize_run(r) for r in recent_runs_rows]

    active_count_row = execute_one(
        "SELECT count(*) AS n FROM network_sensors WHERE org_id = %s AND status <> 'revoked'",
        (org_id,),
    )
    runs_count_row = execute_one(
        "SELECT count(*) AS n FROM network_scan_runs WHERE org_id = %s",
        (org_id,),
    )
    finding_counts = execute_one(
        """
        SELECT
          count(*) FILTER (WHERE status = 'open') AS open_findings,
          count(*) FILTER (WHERE status = 'open' AND severity = 'critical') AS critical_findings,
          count(*) FILTER (WHERE status = 'open' AND severity = 'high') AS high_findings,
          count(*) FILTER (WHERE status = 'open' AND severity = 'medium') AS medium_findings,
          count(*) FILTER (WHERE status = 'open' AND severity = 'low') AS low_findings,
          count(*) FILTER (WHERE status = 'open' AND severity = 'info') AS info_findings,
          count(*) FILTER (WHERE status = 'accepted') AS accepted_findings,
          count(*) FILTER (WHERE status = 'resolved') AS resolved_findings
        FROM network_findings
        WHERE org_id = %s
        """,
        (org_id,),
    ) or {}

    non_revoked = [s for s in sensors if s["status"] != "revoked"]
    summary = {
        "sensors_total": int((active_count_row or {}).get("n") or 0),
        "sensors_online": sum(1 for s in non_revoked if s["connectivity"] == "online"),
        "sensors_pending": sum(1 for s in non_revoked if s["status"] == "pending_enrollment"),
        "sensors_paused": sum(1 for s in non_revoked if s["status"] == "paused"),
        "open_findings": int(finding_counts.get("open_findings") or 0),
        "critical_findings": int(finding_counts.get("critical_findings") or 0),
        "high_findings": int(finding_counts.get("high_findings") or 0),
        "medium_findings": int(finding_counts.get("medium_findings") or 0),
        "low_findings": int(finding_counts.get("low_findings") or 0),
        "info_findings": int(finding_counts.get("info_findings") or 0),
        "accepted_findings": int(finding_counts.get("accepted_findings") or 0),
        "resolved_findings": int(finding_counts.get("resolved_findings") or 0),
        "total_runs": int((runs_count_row or {}).get("n") or 0),
    }

    return {
        "entitled": True,
        "max_sensors": max_sensors,
        "active_sensor_count": summary["sensors_total"],
        "summary": summary,
        "sensors": sensors,
        "recent_runs": recent_runs,
        "checks_catalog": list(contracts.CHECK_CATALOG.values()),
    }


def get_inventory(org_id: str) -> Dict[str, Any]:
    """Per non-revoked sensor: newest finished run summary and newest completed run with its host snapshot."""
    with get_db() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                _timeouts(cur)
                cur.execute(
                    "SELECT id, name FROM network_sensors "
                    "WHERE org_id = %s AND status <> 'revoked' ORDER BY name ASC, id ASC",
                    (org_id,),
                )
                sensor_rows = cur.fetchall() or []
                cur.execute(
                    f"""
                    SELECT DISTINCT ON (r.sensor_id) {RUN_SUMMARY_COLUMNS_R}, s.name AS sensor_name
                    FROM network_scan_runs r
                    JOIN network_sensors s ON s.id = r.sensor_id AND s.org_id = r.org_id
                    WHERE r.org_id = %s AND s.status <> 'revoked'
                      AND r.status IN ('completed', 'failed', 'cancelled')
                    ORDER BY r.sensor_id, r.completed_at DESC NULLS LAST, r.requested_at DESC, r.id DESC
                    """,
                    (org_id,),
                )
                finished_rows = cur.fetchall() or []
                cur.execute(
                    f"""
                    SELECT DISTINCT ON (r.sensor_id) {RUN_SUMMARY_COLUMNS_R}, r.hosts_snapshot,
                           s.name AS sensor_name
                    FROM network_scan_runs r
                    JOIN network_sensors s ON s.id = r.sensor_id AND s.org_id = r.org_id
                    WHERE r.org_id = %s AND s.status <> 'revoked' AND r.status = 'completed'
                    ORDER BY r.sensor_id, r.completed_at DESC NULLS LAST, r.requested_at DESC, r.id DESC
                    """,
                    (org_id,),
                )
                completed_rows = cur.fetchall() or []

    finished_by_sensor = {str(r["sensor_id"]): _serialize_run(r) for r in finished_rows}
    completed_by_sensor: Dict[str, Dict[str, Any]] = {}
    for r in completed_rows:
        run = _serialize_run(r, include_hosts=True)
        run["hosts_truncated"] = len(run["hosts"]) < int(run.get("hosts_discovered") or 0)
        completed_by_sensor[str(r["sensor_id"])] = run

    return {
        "sensors": [
            {
                "sensor_id": str(row["id"]),
                "sensor_name": row["name"],
                "latest_finished_run": finished_by_sensor.get(str(row["id"])),
                "latest_completed_run": completed_by_sensor.get(str(row["id"])),
            }
            for row in sensor_rows
        ]
    }


def get_run_detail(org_id: str, run_id: str) -> Dict[str, Any]:
    rid = _parse_uuid(run_id, label="run_id")
    row = execute_one(
        f"""
        SELECT {RUN_SUMMARY_COLUMNS_R}, r.hosts_snapshot, s.name AS sensor_name
        FROM network_scan_runs r
        JOIN network_sensors s ON s.id = r.sensor_id AND s.org_id = r.org_id
        WHERE r.id = %s AND r.org_id = %s
        """,
        (rid, org_id),
    )
    if not row:
        raise HTTPException(404, "Network scan run not found.")
    finding_rows = execute_query(
        """
        SELECT f.id, f.org_id, f.sensor_id, s.name AS sensor_name, f.last_run_id,
               f.fingerprint, f.check_id, f.category, f.title, f.severity, f.status,
               f.host_ip, f.hostname, f.port, f.protocol, f.description, f.remediation,
               f.evidence, f.accepted_note, f.accepted_by, f.accepted_at,
               f.first_seen_at, f.last_seen_at, f.resolved_at, f.created_at, f.updated_at
        FROM network_findings f
        JOIN network_sensors s ON s.id = f.sensor_id AND s.org_id = f.org_id
        WHERE f.org_id = %s AND f.last_run_id = %s
        ORDER BY
          CASE f.severity
            WHEN 'critical' THEN 1
            WHEN 'high' THEN 2
            WHEN 'medium' THEN 3
            WHEN 'low' THEN 4
            ELSE 5
          END,
          f.host_ip ASC, f.port ASC
        """,
        (org_id, rid),
    ) or []
    return {
        "run": _serialize_run(row, include_hosts=True),
        "findings": [_serialize_finding(r) for r in finding_rows],
    }


def list_findings(
    org_id: str,
    *,
    sensor_id: Optional[str] = None,
    severity: Optional[str] = None,
    category: Optional[str] = None,
    status: Optional[str] = None,
    q: Optional[str] = None,
    limit: int = 100,
    offset: int = 0,
) -> Dict[str, Any]:
    where = ["f.org_id = %s"]
    params: List[Any] = [org_id]
    if sensor_id:
        where.append("f.sensor_id = %s")
        params.append(_parse_uuid(sensor_id, label="sensor_id"))
    if severity:
        where.append("f.severity = %s")
        params.append(severity)
    if category:
        where.append("f.category = %s")
        params.append(category)
    if status and status != "all":
        where.append("f.status = %s")
        params.append(status)
    if q:
        needle = contracts.sanitize_single_line(q, max_len=100)
        if needle:
            escaped = needle.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
            like = f"%{escaped}%"
            where.append(
                "(f.host_ip ILIKE %s ESCAPE '\\' OR COALESCE(f.hostname, '') ILIKE %s ESCAPE '\\' "
                "OR f.title ILIKE %s ESCAPE '\\' OR f.check_id ILIKE %s ESCAPE '\\')"
            )
            params.extend([like, like, like, like])

    clause = " AND ".join(where)
    total_row = execute_one(f"SELECT count(*) AS n FROM network_findings f WHERE {clause}", tuple(params))
    rows = execute_query(
        f"""
        SELECT f.id, f.org_id, f.sensor_id, s.name AS sensor_name, f.last_run_id,
               f.fingerprint, f.check_id, f.category, f.title, f.severity, f.status,
               f.host_ip, f.hostname, f.port, f.protocol, f.description, f.remediation,
               f.evidence, f.accepted_note, f.accepted_by, f.accepted_at,
               f.first_seen_at, f.last_seen_at, f.resolved_at, f.created_at, f.updated_at
        FROM network_findings f
        JOIN network_sensors s ON s.id = f.sensor_id AND s.org_id = f.org_id
        WHERE {clause}
        ORDER BY
          CASE f.status WHEN 'open' THEN 1 WHEN 'accepted' THEN 2 ELSE 3 END,
          CASE f.severity
            WHEN 'critical' THEN 1
            WHEN 'high' THEN 2
            WHEN 'medium' THEN 3
            WHEN 'low' THEN 4
            ELSE 5
          END,
          f.last_seen_at DESC, f.id DESC
        LIMIT %s OFFSET %s
        """,
        tuple([*params, limit, offset]),
    ) or []

    counts_row = execute_one(
        """
        SELECT
          count(*) FILTER (WHERE status = 'open' AND severity = 'critical') AS critical,
          count(*) FILTER (WHERE status = 'open' AND severity = 'high') AS high,
          count(*) FILTER (WHERE status = 'open' AND severity = 'medium') AS medium,
          count(*) FILTER (WHERE status = 'open' AND severity = 'low') AS low,
          count(*) FILTER (WHERE status = 'open' AND severity = 'info') AS info,
          count(*) FILTER (WHERE status = 'open') AS open,
          count(*) FILTER (WHERE status = 'accepted') AS accepted,
          count(*) FILTER (WHERE status = 'resolved') AS resolved
        FROM network_findings
        WHERE org_id = %s
        """,
        (org_id,),
    ) or {}

    return {
        "findings": [_serialize_finding(r) for r in rows],
        "total": int((total_row or {}).get("n") or 0),
        "counts": {k: int(counts_row.get(k) or 0) for k in ("critical", "high", "medium", "low", "info", "open", "accepted", "resolved")},
    }


def update_finding_status(
    org_id: str,
    finding_id: str,
    user_id: Optional[str],
    *,
    status: str,
    accepted_note: Optional[str] = None,
) -> Dict[str, Any]:
    fid = _parse_uuid(finding_id, label="finding_id")
    with get_db() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                _timeouts(cur)
                cur.execute(
                    "SELECT id, sensor_id, status FROM network_findings WHERE id = %s AND org_id = %s FOR UPDATE",
                    (fid, org_id),
                )
                existing = cur.fetchone()
                if not existing:
                    raise HTTPException(404, "Network finding not found.")
                if status == "open":
                    cur.execute(
                        """
                        UPDATE network_findings f
                        SET status = 'open',
                            resolved_at = NULL,
                            accepted_at = NULL,
                            accepted_by = NULL,
                            accepted_note = NULL,
                            updated_at = clock_timestamp()
                        FROM network_sensors s
                        WHERE f.id = %s AND f.org_id = %s
                          AND s.id = f.sensor_id AND s.org_id = f.org_id
                        RETURNING f.*, s.name AS sensor_name
                        """,
                        (fid, org_id),
                    )
                elif status == "accepted":
                    cur.execute(
                        """
                        UPDATE network_findings f
                        SET status = 'accepted',
                            resolved_at = NULL,
                            accepted_at = clock_timestamp(),
                            accepted_by = %s,
                            accepted_note = %s,
                            updated_at = clock_timestamp()
                        FROM network_sensors s
                        WHERE f.id = %s AND f.org_id = %s
                          AND s.id = f.sensor_id AND s.org_id = f.org_id
                        RETURNING f.*, s.name AS sensor_name
                        """,
                        (user_id, accepted_note, fid, org_id),
                    )
                else:  # resolved
                    cur.execute(
                        """
                        UPDATE network_findings f
                        SET status = 'resolved',
                            resolved_at = clock_timestamp(),
                            accepted_at = NULL,
                            accepted_by = NULL,
                            accepted_note = NULL,
                            updated_at = clock_timestamp()
                        FROM network_sensors s
                        WHERE f.id = %s AND f.org_id = %s
                          AND s.id = f.sensor_id AND s.org_id = f.org_id
                        RETURNING f.*, s.name AS sensor_name
                        """,
                        (fid, org_id),
                    )
                updated = cur.fetchone()

    log_audit(
        org_id,
        user_id,
        "network_scanner.finding_updated",
        resource_type="network_finding",
        resource_id=fid,
        metadata={"from": existing["status"], "to": status},
    )
    return _serialize_finding(updated)


# ── Sensor machine-auth operations ────────────────────────────────────────
def enroll_sensor(payload: contracts.EnrollPayload) -> Dict[str, Any]:
    token_hash = hash_opaque_token(payload.token)
    raw_api_key = f"cws_live_{secrets.token_urlsafe(32)}"
    api_key_hash = hash_opaque_token(raw_api_key)
    api_key_prefix = raw_api_key[:17]

    with get_db() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                _timeouts(cur)
                # Peek org_id first so we can acquire locks strictly in global order: organizations -> network_sensors.
                cur.execute(
                    "SELECT org_id FROM network_sensors WHERE enrollment_token_hash = %s",
                    (token_hash,),
                )
                peek = cur.fetchone()
                if not peek:
                    raise HTTPException(401, "Invalid or already-used enrollment token.")
                org_id = str(peek["org_id"])

                susp_status, entitled, live_max = _org_entitlement_state(cur, org_id, lock_org=True)
                if susp_status in ("suspended", "deleted"):
                    raise HTTPException(403, "Organization is not active.")
                if not entitled or live_max <= 0:
                    raise HTTPException(403, "Internal Security is not enabled for this organization's plan.")

                cur.execute(
                    """
                    SELECT id, org_id, name, status, enrollment_expires_at
                    FROM network_sensors
                    WHERE enrollment_token_hash = %s AND org_id = %s
                    FOR UPDATE
                    """,
                    (token_hash, org_id),
                )
                row = cur.fetchone()
                if not row or row["status"] != "pending_enrollment":
                    raise HTTPException(401, "Invalid or already-used enrollment token.")
                expires = row["enrollment_expires_at"]
                now = datetime.now(timezone.utc)
                if expires is None or (expires if expires.tzinfo else expires.replace(tzinfo=timezone.utc)) <= now:
                    raise HTTPException(401, "Enrollment token has expired. Generate a new sensor in the dashboard.")

                # Enforce active/paused sensor cap even if the org downgraded (e.g. Enterprise -> Scale) after token mint.
                cur.execute(
                    "SELECT count(*) AS n FROM network_sensors WHERE org_id = %s AND status IN ('active', 'paused')",
                    (org_id,),
                )
                enrolled_count = int((cur.fetchone() or {}).get("n") or 0)
                if enrolled_count >= live_max:
                    raise HTTPException(
                        402,
                        f"Enrolled Network Sensor cap reached for this organization's current plan ({enrolled_count}/{live_max}).",
                    )

                final_name = payload.name or row["name"]
                cur.execute(
                    """
                    UPDATE network_sensors
                    SET name = %s,
                        status = 'active',
                        enrollment_token_hash = NULL,
                        enrollment_expires_at = NULL,
                        api_key_hash = %s,
                        api_key_prefix = %s,
                        hostname = %s,
                        os = %s,
                        arch = %s,
                        sensor_version = %s,
                        allowed_cidrs = %s::jsonb,
                        enrolled_at = clock_timestamp(),
                        last_seen_at = clock_timestamp(),
                        updated_at = clock_timestamp()
                    WHERE id = %s AND org_id = %s
                    RETURNING id, org_id, name
                    """,
                    (
                        final_name,
                        api_key_hash,
                        api_key_prefix,
                        payload.hostname,
                        payload.os,
                        payload.arch,
                        payload.sensor_version,
                        json.dumps(payload.allowed_cidrs),
                        row["id"],
                        row["org_id"],
                    ),
                )
                enrolled = cur.fetchone()

    log_audit(
        str(enrolled["org_id"]),
        None,
        "network_scanner.sensor_enrolled",
        resource_type="network_sensor",
        resource_id=str(enrolled["id"]),
        metadata={"os": payload.os, "arch": payload.arch, "sensor_version": payload.sensor_version},
    )
    return {
        "sensor_id": str(enrolled["id"]),
        "org_id": str(enrolled["org_id"]),
        "name": enrolled["name"],
        "api_key": raw_api_key,
    }


def authenticate_sensor_key(raw_key: str) -> Dict[str, Any]:
    try:
        cleaned = contracts.validate_sensor_key_format(raw_key)
    except ValueError:
        raise HTTPException(401, "Invalid sensor credentials.")
    key_hash = hash_opaque_token(cleaned)
    row = execute_one(
        """
        SELECT id, org_id, name, status, allowed_cidrs
        FROM network_sensors
        WHERE api_key_hash = %s AND status IN ('active', 'paused')
        """,
        (key_hash,),
    )
    if not row:
        raise HTTPException(401, "Sensor credentials rejected or revoked.")
    return {
        "id": str(row["id"]),
        "org_id": str(row["org_id"]),
        "name": row["name"],
        "status": row["status"],
        "allowed_cidrs": list(row.get("allowed_cidrs") or []),
    }


def record_heartbeat(sensor: Dict[str, Any], payload: contracts.HeartbeatPayload) -> Dict[str, str]:
    org_id = sensor["org_id"]
    sid = sensor["id"]
    lease_secs = float(config.NETWORK_SCANNER_RUN_LEASE_SECONDS)
    with get_db() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                _timeouts(cur)
                cur.execute(
                    "SELECT id, status FROM network_sensors WHERE id = %s AND org_id = %s FOR UPDATE",
                    (sid, org_id),
                )
                row = cur.fetchone()
                if not row or row["status"] == "revoked":
                    raise HTTPException(401, "Sensor credentials rejected or revoked.")
                susp_status, entitled, _ = _org_entitlement_state(cur, org_id)
                if susp_status == "deleted":
                    raise HTTPException(403, "Organization is no longer active.")

                is_cli_oneshot = payload.mode == "cli_oneshot"
                if is_cli_oneshot:
                    # CLI one-shot heartbeats update liveness metadata only — never overwrite daemon allowed_cidrs or leases.
                    cur.execute(
                        """
                        UPDATE network_sensors
                        SET hostname = %s,
                            os = %s,
                            arch = %s,
                            sensor_version = %s,
                            last_seen_at = clock_timestamp(),
                            updated_at = clock_timestamp()
                        WHERE id = %s AND org_id = %s
                        """,
                        (
                            payload.hostname,
                            payload.os,
                            payload.arch,
                            payload.sensor_version,
                            sid,
                            org_id,
                        ),
                    )
                else:
                    cur.execute(
                        """
                        UPDATE network_sensors
                        SET hostname = %s,
                            os = %s,
                            arch = %s,
                            sensor_version = %s,
                            allowed_cidrs = %s::jsonb,
                            last_seen_at = clock_timestamp(),
                            updated_at = clock_timestamp()
                        WHERE id = %s AND org_id = %s
                        """,
                        (
                            payload.hostname,
                            payload.os,
                            payload.arch,
                            payload.sensor_version,
                            json.dumps(payload.allowed_cidrs),
                            sid,
                            org_id,
                        ),
                    )

                _reap_expired_runs(cur, org_id, sid)

                effective_status = (
                    "active"
                    if row["status"] == "active" and susp_status != "suspended" and entitled
                    else "paused"
                )
                if is_cli_oneshot:
                    pass
                elif payload.active_run_id is not None:
                    if payload.active_run_id == "":
                        # Daemon explicitly reported idle -> fail any orphaned running run immediately.
                        cur.execute(
                            """
                            UPDATE network_scan_runs
                            SET status = 'failed',
                                error_message = 'Sensor restarted before completing the scan.',
                                lease_expires_at = NULL,
                                completed_at = clock_timestamp()
                            WHERE org_id = %s AND sensor_id = %s AND status = 'running'
                            """,
                            (org_id, sid),
                        )
                    else:
                        # Fail any mismatched orphaned running run, and renew only the live active_run_id within ceiling.
                        cur.execute(
                            """
                            UPDATE network_scan_runs
                            SET status = 'failed',
                                error_message = 'Sensor reported a different active scan.',
                                lease_expires_at = NULL,
                                completed_at = clock_timestamp()
                            WHERE org_id = %s AND sensor_id = %s AND status = 'running' AND id <> %s
                            """,
                            (org_id, sid, payload.active_run_id),
                        )
                        if effective_status == "active":
                            cur.execute(
                                """
                                UPDATE network_scan_runs
                                SET lease_expires_at = clock_timestamp() + make_interval(secs => %s)
                                WHERE org_id = %s AND sensor_id = %s AND id = %s
                                  AND status = 'running'
                                  AND lease_expires_at >= clock_timestamp()
                                  AND claimed_at > clock_timestamp() - make_interval(hours => %s)
                                """,
                                (lease_secs, org_id, sid, payload.active_run_id, MAX_RUN_ABSOLUTE_DURATION_HOURS),
                            )
                elif effective_status == "active":
                    # Backwards-compatible lease renewal for older sensors (never resurrects expired or >2h runs).
                    cur.execute(
                        """
                        UPDATE network_scan_runs
                        SET lease_expires_at = clock_timestamp() + make_interval(secs => %s)
                        WHERE org_id = %s AND sensor_id = %s
                          AND status = 'running'
                          AND lease_expires_at >= clock_timestamp()
                          AND claimed_at > clock_timestamp() - make_interval(hours => %s)
                        """,
                        (lease_secs, org_id, sid, MAX_RUN_ABSOLUTE_DURATION_HOURS),
                    )
    return {"status": effective_status}


def claim_next_run(sensor: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Atomically claim the oldest queued dashboard scan for this sensor."""
    org_id = sensor["org_id"]
    sid = sensor["id"]
    lease_secs = float(config.NETWORK_SCANNER_RUN_LEASE_SECONDS)
    with get_db() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                _timeouts(cur)
                # Lock order: network_sensors (FOR UPDATE) -> network_scan_runs.
                cur.execute(
                    "SELECT id, status FROM network_sensors WHERE id = %s AND org_id = %s FOR UPDATE",
                    (sid, org_id),
                )
                row = cur.fetchone()
                if not row or row["status"] == "revoked":
                    raise HTTPException(401, "Sensor credentials rejected or revoked.")
                susp_status, entitled, _ = _org_entitlement_state(cur, org_id)
                if susp_status == "deleted":
                    raise HTTPException(403, "Organization is no longer active.")
                if row["status"] != "active" or susp_status == "suspended" or not entitled:
                    return None

                _reap_expired_runs(cur, org_id, sid)

                cur.execute(
                    "SELECT 1 FROM network_scan_runs WHERE org_id = %s AND sensor_id = %s AND status = 'running' LIMIT 1",
                    (org_id, sid),
                )
                if cur.fetchone():
                    return None

                cur.execute(
                    """
                    SELECT r.id, r.requested_cidrs, r.requested_ports
                    FROM network_scan_runs r
                    WHERE r.org_id = %s
                      AND r.sensor_id = %s
                      AND r.status = 'queued'
                      AND NOT EXISTS (SELECT 1 FROM organization_suspensions os
                        WHERE os.org_id = r.org_id AND os.status IN ('suspended', 'deleted')
                      )
                    ORDER BY r.requested_at ASC, r.id ASC
                    LIMIT 1
                    FOR UPDATE OF r SKIP LOCKED
                    """,
                    (org_id, sid),
                )
                job = cur.fetchone()
                if not job:
                    return None

                cur.execute(
                    """
                    UPDATE network_scan_runs
                    SET status = 'running',
                        claimed_at = clock_timestamp(),
                        started_at = COALESCE(started_at, clock_timestamp()),
                        lease_expires_at = clock_timestamp() + make_interval(secs => %s)
                    WHERE id = %s AND org_id = %s AND sensor_id = %s
                    """,
                    (lease_secs, job["id"], org_id, sid),
                )
                return {
                    "run_id": str(job["id"]),
                    "requested_cidrs": list(job.get("requested_cidrs") or []),
                    "ports": list(job.get("requested_ports") or []),
                }


def _apply_findings_lifecycle(
    cur,
    org_id: str,
    sensor_id: str,
    run_id: str,
    findings: Sequence[contracts.FindingPayload],
    report: contracts.ScanReportPayload,
    *,
    truncated: bool,
) -> None:
    observed_at = report.completed_at
    seen_fps = set()
    # Findings are pre-sorted deterministically by fingerprint in deduplicate_and_cap_findings.
    for f in findings:
        fp = f.fingerprint or ""
        seen_fps.add(fp)
        cur.execute(
            """
            INSERT INTO network_findings (
              org_id, sensor_id, last_run_id, fingerprint, check_id, category,
              title, severity, status, host_ip, hostname, port, protocol,
              description, remediation, evidence, first_seen_at, last_seen_at, updated_at
            ) VALUES (
              %s, %s, %s, %s, %s, %s,
              %s, %s, 'open', %s, %s, %s, %s,
              %s, %s, %s::jsonb, %s, %s, clock_timestamp()
            )
            ON CONFLICT (org_id, sensor_id, fingerprint) DO UPDATE SET
              last_run_id = EXCLUDED.last_run_id,
              check_id = EXCLUDED.check_id,
              category = EXCLUDED.category,
              title = EXCLUDED.title,
              severity = EXCLUDED.severity,
              host_ip = EXCLUDED.host_ip,
              hostname = COALESCE(EXCLUDED.hostname, network_findings.hostname),
              port = EXCLUDED.port,
              protocol = EXCLUDED.protocol,
              description = EXCLUDED.description,
              remediation = EXCLUDED.remediation,
              evidence = EXCLUDED.evidence,
              status = CASE
                WHEN network_findings.status = 'accepted' THEN 'accepted'
                ELSE 'open'
              END,
              resolved_at = NULL,
              last_seen_at = GREATEST(network_findings.last_seen_at, EXCLUDED.last_seen_at),
              updated_at = clock_timestamp()
            """,
            (
                org_id,
                sensor_id,
                run_id,
                fp,
                f.check_id,
                f.category,
                f.title,
                f.severity,
                f.host_ip,
                f.hostname,
                f.port,
                f.protocol,
                f.description,
                f.remediation,
                json.dumps(f.evidence),
                observed_at,
                observed_at,
            ),
        )

    # Auto-resolve previously open findings ONLY when the scan was complete, non-truncated,
    # targeted at least 1 host, and explicitly reported BOTH effective_cidrs AND effective_ports.
    if truncated or report.hosts_targeted <= 0 or not report.effective_cidrs or not report.effective_ports:
        return
    cur.execute(
        """
        SELECT id, fingerprint, host_ip, port
        FROM network_findings
        WHERE org_id = %s AND sensor_id = %s AND status = 'open'
        ORDER BY id ASC
        FOR UPDATE
        """,
        (org_id, sensor_id),
    )
    probed_ports = set(report.effective_ports)
    # A two-stage scan only probed live hosts on the full port set; a host it skipped may still have
    # open ports, so its findings must stay open.
    probed_hosts = (
        {ipaddress.ip_address(ip) for ip in report.probed_hosts}
        if report.discovery_mode == "two_stage"
        else None
    )
    to_resolve: List[str] = []
    for row in cur.fetchall():
        if row["fingerprint"] in seen_fps:
            continue
        if row["port"] not in probed_ports:
            continue
        if probed_hosts is not None and _parse_ip_or_none(row["host_ip"]) not in probed_hosts:
            continue
        if not contracts.ip_in_cidrs(row["host_ip"], report.effective_cidrs):
            continue
        if report.excluded_cidrs and contracts.ip_in_cidrs(row["host_ip"], report.excluded_cidrs):
            continue
        to_resolve.append(str(row["id"]))

    if to_resolve:
        cur.execute(
            """
            UPDATE network_findings
            SET status = 'resolved',
                resolved_at = clock_timestamp(),
                updated_at = clock_timestamp()
            WHERE org_id = %s AND id = ANY(%s::uuid[]) AND status = 'open'
            """,
            (org_id, to_resolve),
        )


def _parse_ip_or_none(value: Any) -> Optional[Union[ipaddress.IPv4Address, ipaddress.IPv6Address]]:
    try:
        return ipaddress.ip_address(str(value).strip())
    except ValueError:
        return None


def ingest_cli_run(sensor: Dict[str, Any], report: contracts.ScanReportPayload) -> Tuple[str, bool]:
    org_id = sensor["org_id"]
    sid = sensor["id"]
    deduped, truncated, total_before = contracts.deduplicate_and_cap_findings(
        report.findings,
        already_truncated=report.truncated,
        reported_total_before=report.total_findings_before_truncation,
    )
    summary = contracts.compute_findings_summary(deduped)
    hosts_snapshot = contracts.cap_hosts_snapshot(report.hosts)

    class _DuplicateClientRun(Exception):
        pass

    try:
        with get_db() as conn:
            with conn.transaction():
                with conn.cursor() as cur:
                    _timeouts(cur)
                    # Exclusive sensor lock prevents lock-upgrade deadlocks and serializes per-sensor finding lifecycle.
                    cur.execute(
                        "SELECT id, status FROM network_sensors WHERE id = %s AND org_id = %s FOR UPDATE",
                        (sid, org_id),
                    )
                    srow = cur.fetchone()
                    if not srow or srow["status"] == "revoked":
                        raise HTTPException(401, "Sensor credentials rejected or revoked.")
                    susp_status, entitled, _ = _org_entitlement_state(cur, org_id)
                    if susp_status == "deleted":
                        raise HTTPException(403, "Organization is no longer active.")
                    if susp_status == "suspended":
                        raise HTTPException(409, "Organization is suspended; scan ingestion is paused.")
                    if not entitled:
                        raise HTTPException(409, "Internal Security is not enabled for this organization's plan.")
                    if srow["status"] == "paused":
                        raise HTTPException(409, "Sensor is paused in Cyphward dashboard.")

                    cur.execute(
                        """
                        SELECT id FROM network_scan_runs
                        WHERE org_id = %s AND sensor_id = %s AND client_run_id = %s
                        """,
                        (org_id, sid, report.client_run_id),
                    )
                    existing = cur.fetchone()
                    if existing:
                        return (str(existing["id"]), True)

                    try:
                        cur.execute(
                            """
                            INSERT INTO network_scan_runs (
                              org_id, sensor_id, client_run_id, trigger_mode, status,
                              requested_cidrs, requested_ports, effective_ports, effective_cidrs, excluded_cidrs,
                              sensor_version, hosts_targeted, hosts_discovered, open_ports_count,
                              truncated, total_findings_before_truncation, findings_summary,
                              hosts_snapshot, started_at, completed_at
                            ) VALUES (
                              %s, %s, %s, 'cli_oneshot', 'completed',
                              %s::jsonb, '[]'::jsonb, %s::jsonb, %s::jsonb, %s::jsonb,
                              %s, %s, %s, %s,
                              %s, %s, %s::jsonb,
                              %s::jsonb, %s, %s
                            )
                            RETURNING id
                            """,
                            (
                                org_id,
                                sid,
                                report.client_run_id,
                                json.dumps(report.requested_cidrs),
                                json.dumps(report.effective_ports),
                                json.dumps(report.effective_cidrs),
                                json.dumps(report.excluded_cidrs),
                                report.sensor_version,
                                report.hosts_targeted,
                                report.hosts_discovered,
                                report.open_ports_count,
                                truncated,
                                total_before,
                                json.dumps(summary),
                                json.dumps(hosts_snapshot),
                                report.started_at,
                                report.completed_at,
                            ),
                        )
                        run_id = str(cur.fetchone()["id"])
                    except psycopg.errors.UniqueViolation as exc:
                        raise _DuplicateClientRun() from exc

                    _apply_findings_lifecycle(cur, org_id, sid, run_id, deduped, report, truncated=truncated)
                    cur.execute(
                        """
                        UPDATE network_sensors
                        SET last_seen_at = clock_timestamp(),
                            sensor_version = %s,
                            updated_at = clock_timestamp()
                        WHERE id = %s AND org_id = %s
                        """,
                        (report.sensor_version, sid, org_id),
                    )
                    return (run_id, False)
    except _DuplicateClientRun:
        pass

    existing_row = execute_one(
        "SELECT id FROM network_scan_runs WHERE org_id = %s AND sensor_id = %s AND client_run_id = %s",
        (org_id, sid, report.client_run_id),
    )
    if existing_row:
        return (str(existing_row["id"]), True)
    raise HTTPException(409, "Duplicate client_run_id conflict.")


def update_run_progress(
    sensor: Dict[str, Any],
    run_id: str,
    payload: contracts.RunProgressPayload,
) -> Dict[str, Any]:
    """Record live mid-scan progress for a running daemon scan and signal pause/cancellation immediately."""
    org_id = sensor["org_id"]
    sid = sensor["id"]
    rid = _parse_uuid(run_id, label="run_id")
    lease_secs = float(config.NETWORK_SCANNER_RUN_LEASE_SECONDS)
    hosts_snapshot = contracts.cap_hosts_snapshot(payload.hosts)
    progress_doc = {
        "phase": payload.phase,
        "percent": payload.percent,
        "probes_completed": payload.probes_completed,
        "probes_total": payload.probes_total,
        "live_hosts": payload.live_hosts,
        "open_ports": payload.open_ports,
        "findings_so_far": payload.findings_so_far,
        "current_target": payload.current_target,
        "recent_events": payload.recent_events[-20:],
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }

    with get_db() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                _timeouts(cur)
                # Global lock order: network_sensors (FOR UPDATE) -> network_scan_runs (FOR UPDATE).
                cur.execute(
                    "SELECT id, status FROM network_sensors WHERE id = %s AND org_id = %s FOR UPDATE",
                    (sid, org_id),
                )
                srow = cur.fetchone()
                if not srow or srow["status"] == "revoked":
                    raise HTTPException(401, "Sensor credentials rejected or revoked.")
                susp_status, entitled, _ = _org_entitlement_state(cur, org_id)
                if susp_status == "deleted":
                    raise HTTPException(403, "Organization is no longer active.")

                cur.execute(
                    "UPDATE network_sensors SET last_seen_at = clock_timestamp(), updated_at = clock_timestamp() "
                    "WHERE id = %s AND org_id = %s",
                    (sid, org_id),
                )

                if srow["status"] == "paused" or susp_status == "suspended" or not entitled:
                    return {"ok": False, "status": "paused"}

                _reap_expired_runs(cur, org_id, sid)

                cur.execute(
                    """
                    SELECT id, status
                    FROM network_scan_runs
                    WHERE id = %s AND org_id = %s AND sensor_id = %s
                    FOR UPDATE
                    """,
                    (rid, org_id, sid),
                )
                rrow = cur.fetchone()
                if not rrow:
                    raise HTTPException(404, "Network scan run not found.")
                if rrow["status"] != "running":
                    return {"ok": False, "status": rrow["status"]}

                cur.execute(
                    """
                    UPDATE network_scan_runs
                    SET progress = %s::jsonb,
                        hosts_targeted = GREATEST(hosts_targeted, %s),
                        hosts_discovered = GREATEST(hosts_discovered, %s),
                        open_ports_count = GREATEST(open_ports_count, %s),
                        hosts_snapshot = CASE WHEN %s::boolean THEN %s::jsonb ELSE hosts_snapshot END,
                        lease_expires_at = CASE
                          WHEN lease_expires_at >= clock_timestamp()
                           AND claimed_at > clock_timestamp() - make_interval(hours => %s)
                          THEN clock_timestamp() + make_interval(secs => %s)
                          ELSE lease_expires_at
                        END
                    WHERE id = %s AND org_id = %s AND sensor_id = %s AND status = 'running'
                    """,
                    (
                        json.dumps(progress_doc),
                        payload.hosts_targeted,
                        payload.live_hosts,
                        payload.open_ports,
                        len(hosts_snapshot) > 0,
                        json.dumps(hosts_snapshot),
                        MAX_RUN_ABSOLUTE_DURATION_HOURS,
                        lease_secs,
                        rid,
                        org_id,
                        sid,
                    ),
                )
    return {"ok": True, "status": "running"}


def complete_claimed_run(sensor: Dict[str, Any], run_id: str, report: contracts.ScanReportPayload) -> Dict[str, Any]:
    org_id = sensor["org_id"]
    sid = sensor["id"]
    rid = _parse_uuid(run_id, label="run_id")
    deduped, truncated, total_before = contracts.deduplicate_and_cap_findings(
        report.findings,
        already_truncated=report.truncated,
        reported_total_before=report.total_findings_before_truncation,
    )
    summary = contracts.compute_findings_summary(deduped)
    hosts_snapshot = contracts.cap_hosts_snapshot(report.hosts)

    with get_db() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                _timeouts(cur)
                # Lock order: network_sensors (FOR UPDATE) -> network_scan_runs -> network_findings.
                cur.execute(
                    "SELECT id, status FROM network_sensors WHERE id = %s AND org_id = %s FOR UPDATE",
                    (sid, org_id),
                )
                srow = cur.fetchone()
                if not srow or srow["status"] == "revoked":
                    raise HTTPException(401, "Sensor credentials rejected or revoked.")
                susp_status, entitled, _ = _org_entitlement_state(cur, org_id)
                if susp_status == "deleted":
                    raise HTTPException(403, "Organization is no longer active.")
                if susp_status == "suspended" or not entitled:
                    raise HTTPException(409, "Organization is no longer eligible; run results were not stored.")

                cur.execute(
                    """
                    SELECT id, status, client_run_id
                    FROM network_scan_runs
                    WHERE id = %s AND org_id = %s AND sensor_id = %s
                    FOR UPDATE
                    """,
                    (rid, org_id, sid),
                )
                rrow = cur.fetchone()
                if not rrow:
                    raise HTTPException(404, "Network scan run not found.")
                if rrow["status"] == "completed" and rrow.get("client_run_id") == report.client_run_id:
                    return {"ok": True, "run_id": rid, "deduplicated": True}
                if rrow["status"] != "running":
                    raise HTTPException(409, f"Run cannot be completed from status '{rrow['status']}'.")

                try:
                    cur.execute(
                        """
                        UPDATE network_scan_runs
                        SET client_run_id = %s,
                            status = 'completed',
                            effective_ports = %s::jsonb,
                            effective_cidrs = %s::jsonb,
                            excluded_cidrs = %s::jsonb,
                            sensor_version = %s,
                            hosts_targeted = %s,
                            hosts_discovered = %s,
                            open_ports_count = %s,
                            truncated = %s,
                            total_findings_before_truncation = %s,
                            findings_summary = %s::jsonb,
                            progress = %s::jsonb,
                            hosts_snapshot = %s::jsonb,
                            error_message = NULL,
                            lease_expires_at = NULL,
                            started_at = COALESCE(started_at, %s),
                            completed_at = %s
                        WHERE id = %s AND org_id = %s AND sensor_id = %s
                        """,
                        (
                            report.client_run_id,
                            json.dumps(report.effective_ports),
                            json.dumps(report.effective_cidrs),
                            json.dumps(report.excluded_cidrs),
                            report.sensor_version,
                            report.hosts_targeted,
                            report.hosts_discovered,
                            report.open_ports_count,
                            truncated,
                            total_before,
                            json.dumps(summary),
                            json.dumps(
                                {
                                    "phase": "completed",
                                    "percent": 100,
                                    "live_hosts": report.hosts_discovered,
                                    "open_ports": report.open_ports_count,
                                    "findings_so_far": summary["total"],
                                    "updated_at": datetime.now(timezone.utc).isoformat(),
                                }
                            ),
                            json.dumps(hosts_snapshot),
                            report.started_at,
                            report.completed_at,
                            rid,
                            org_id,
                            sid,
                        ),
                    )
                except psycopg.errors.UniqueViolation:
                    raise HTTPException(409, "Duplicate client_run_id for this sensor.")

                _apply_findings_lifecycle(cur, org_id, sid, rid, deduped, report, truncated=truncated)
                cur.execute(
                    """
                    UPDATE network_sensors
                    SET last_seen_at = clock_timestamp(),
                        sensor_version = %s,
                        updated_at = clock_timestamp()
                    WHERE id = %s AND org_id = %s
                    """,
                    (report.sensor_version, sid, org_id),
                )

    return {"ok": True, "run_id": rid, "findings_summary": summary}


def fail_claimed_run(sensor: Dict[str, Any], run_id: str, error_message: str) -> Dict[str, Any]:
    org_id = sensor["org_id"]
    sid = sensor["id"]
    rid = _parse_uuid(run_id, label="run_id")

    with get_db() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                _timeouts(cur)
                cur.execute(
                    "SELECT id, status FROM network_sensors WHERE id = %s AND org_id = %s FOR UPDATE",
                    (sid, org_id),
                )
                srow = cur.fetchone()
                if not srow or srow["status"] == "revoked":
                    raise HTTPException(401, "Sensor credentials rejected or revoked.")
                susp_status, _, _ = _org_entitlement_state(cur, org_id)
                if susp_status == "deleted":
                    raise HTTPException(403, "Organization is no longer active.")

                cur.execute(
                    """
                    SELECT id, status
                    FROM network_scan_runs
                    WHERE id = %s AND org_id = %s AND sensor_id = %s
                    FOR UPDATE
                    """,
                    (rid, org_id, sid),
                )
                rrow = cur.fetchone()
                if not rrow:
                    raise HTTPException(404, "Network scan run not found.")
                if rrow["status"] == "failed":
                    return {"ok": True, "status": "failed"}
                if rrow["status"] != "running":
                    raise HTTPException(409, f"Run cannot be failed from status '{rrow['status']}'.")
                cur.execute(
                    """
                    UPDATE network_scan_runs
                    SET status = 'failed',
                        error_message = %s,
                        lease_expires_at = NULL,
                        completed_at = clock_timestamp()
                    WHERE id = %s AND org_id = %s AND sensor_id = %s
                    """,
                    (error_message, rid, org_id, sid),
                )
    return {"ok": True, "status": "failed"}
