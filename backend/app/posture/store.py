"""Database operations for Internal Read-Only Posture connections, runs, and results.

Security & concurrency invariants enforced here:
- Every customer query filters explicitly by `org_id`.
- Customer read queries never select `secret_ciphertext`.
- AWS connections always carry a server-generated, unique `external_id` minted via
  an HMAC-signed short-lived `prepare_token` (confused-deputy defense) and store
  zero customer secrets. Self-assumption of Cyphward's AWS collector account (and
  optional POSTURE_CYPHWARD_AWS_ACCOUNT_ID) fails closed.
- Microsoft 365 client secrets are sealed on write with X25519+AES-256-GCM bound
  via AEAD AAD to `(kid, org_id, connection_id, provider)`. The API holds only
  the public sealing key and can never decrypt any stored secret.
- Global lock hierarchy (`organizations` -> `posture_connections` -> `posture_runs`)
  prevents AB-BA deadlocks across disconnect, org soft-delete, complete, and fail.
- `claim_next_run` serializes on `pg_advisory_xact_lock(hashtext('posture_claim'))`
  for the global concurrency cap and locks both `posture_runs` (FOR UPDATE SKIP LOCKED)
  and `posture_connections` (FOR SHARE SKIP LOCKED) so a disconnecting connection
  can never dispatch a stale ciphertext.
"""
import json
import secrets
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Set
from uuid import UUID, uuid4

import jwt
import psycopg.errors
from fastapi import HTTPException

from backend.app.core import config
from backend.app.core.database import execute_one, execute_query, get_db
from backend.app.core.execution_fence import ClaimLost
from backend.app.core.security import hash_opaque_token
from backend.app.posture import contracts, crypto

PREPARE_TOKEN_PURPOSE = "posture_aws_prepare"
PREPARE_TOKEN_TTL_SECONDS = 7200  # 2 hours for customer infra team to apply IAM role

# Explicit non-secret column list for every customer-facing read.
PUBLIC_CONNECTION_COLUMNS = (
    "id, org_id, provider, display_name, external_account_id, config, external_id, "
    "secret_hint, secret_expires_at, status, last_tested_at, last_collected_at, "
    "last_error_code, last_error_summary, created_by, created_at, updated_at, disconnected_at"
)

RUN_COLUMNS = (
    "id, org_id, connection_id, kind, trigger_source, status, attempts, max_attempts, "
    "summary, error_code, error_summary, requested_by, requested_at, started_at, completed_at"
)

RESULT_COLUMNS = (
    "id, org_id, connection_id, run_id, provider, check_key, title, severity, status, "
    "reason_code, summary, resources_evaluated, resources_failing, evidence, "
    "remediation_hint, observed_at, created_at"
)


@dataclass(frozen=True)
class RunClaim:
    run_id: str
    owner: str
    generation: int
    token: str = field(repr=False)


class AccountMismatchError(RuntimeError):
    """Raised after permanently failing a run whose verified account ID mismatched."""


def _timeouts(cur) -> None:
    cur.execute("SET LOCAL lock_timeout = '5s'")
    cur.execute("SET LOCAL statement_timeout = '15s'")


def _clean_text(value: str, *, field: str, min_len: int, max_len: int) -> str:
    cleaned = (value or "").strip()
    if len(cleaned) < min_len or len(cleaned) > max_len:
        raise HTTPException(422, f"{field} must be between {min_len} and {max_len} characters.")
    if contracts.contains_control_chars(cleaned):
        raise HTTPException(422, f"{field} contains invalid control characters.")
    return cleaned


def _parse_uuid(value: str, *, label: str = "identifier") -> str:
    try:
        return str(UUID(str(value).strip()))
    except (TypeError, ValueError, AttributeError):
        raise HTTPException(422, f"Invalid {label}.")


def _blocked_aws_account_ids() -> Set[str]:
    """Fail-closed set of Cyphward-owned AWS account IDs customers may never connect."""
    principal_arn = (config.POSTURE_COLLECTOR_AWS_PRINCIPAL_ARN or "").strip()
    if not principal_arn:
        raise HTTPException(503, "AWS posture collector principal is not configured on the server.")
    try:
        collector_acct = contracts.parse_aws_principal_account_id(principal_arn)
    except ValueError as exc:
        raise HTTPException(503, "AWS posture collector principal configuration is invalid.") from exc
    blocked = {collector_acct}
    extra = (config.POSTURE_CYPHWARD_AWS_ACCOUNT_ID or "").strip()
    if extra:
        if not contracts.AWS_ACCOUNT_ID_RE.match(extra):
            raise HTTPException(503, "POSTURE_CYPHWARD_AWS_ACCOUNT_ID configuration is invalid.")
        blocked.add(extra)
    return blocked


def _serialize_connection(row: Dict[str, Any]) -> Dict[str, Any]:
    """Defensive serializer: guarantees secret_ciphertext can never leak even if selected internally."""
    return {
        "id": str(row["id"]),
        "org_id": str(row["org_id"]),
        "provider": row["provider"],
        "display_name": row["display_name"],
        "external_account_id": row.get("external_account_id"),
        "config": row.get("config") or {},
        "external_id": row.get("external_id"),
        "secret_hint": row.get("secret_hint"),
        "secret_expires_at": row.get("secret_expires_at"),
        "status": row["status"],
        "last_tested_at": row.get("last_tested_at"),
        "last_collected_at": row.get("last_collected_at"),
        "last_error_code": row.get("last_error_code"),
        "last_error_summary": row.get("last_error_summary"),
        "created_by": str(row["created_by"]) if row.get("created_by") else None,
        "created_at": row.get("created_at"),
        "updated_at": row.get("updated_at"),
        "disconnected_at": row.get("disconnected_at"),
    }


def _serialize_run(row: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "id": str(row["id"]),
        "org_id": str(row["org_id"]),
        "connection_id": str(row["connection_id"]),
        "kind": row["kind"],
        "trigger_source": row["trigger_source"],
        "status": row["status"],
        "attempts": row["attempts"],
        "max_attempts": row["max_attempts"],
        "summary": row.get("summary"),
        "error_code": row.get("error_code"),
        "error_summary": row.get("error_summary"),
        "requested_by": str(row["requested_by"]) if row.get("requested_by") else None,
        "requested_at": row.get("requested_at"),
        "started_at": row.get("started_at"),
        "completed_at": row.get("completed_at"),
    }


def _serialize_result(row: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "id": str(row["id"]),
        "org_id": str(row["org_id"]),
        "connection_id": str(row["connection_id"]),
        "run_id": str(row["run_id"]),
        "provider": row["provider"],
        "check_key": row["check_key"],
        "title": row["title"],
        "severity": row["severity"],
        "status": row["status"],
        "reason_code": row["reason_code"],
        "summary": row["summary"],
        "resources_evaluated": row["resources_evaluated"],
        "resources_failing": row["resources_failing"],
        "evidence": row.get("evidence") or {},
        "remediation_hint": row["remediation_hint"],
        "observed_at": row.get("observed_at"),
        "created_at": row.get("created_at"),
        "controls": list(contracts.CHECK_CATALOG.get(row["check_key"], {}).get("controls") or ()),
    }


# ── AWS ExternalId preparation (confused-deputy defense) ──────────────────
def prepare_aws_connection(org_id: str) -> Dict[str, Any]:
    _blocked_aws_account_ids()  # validates POSTURE_COLLECTOR_AWS_PRINCIPAL_ARN & optional account ID
    principal_arn = config.POSTURE_COLLECTOR_AWS_PRINCIPAL_ARN.strip()
    if not config.AUTH_JWT_SECRET:
        raise HTTPException(503, "Server signing key is not configured.")
    external_id = f"cw-ext-{secrets.token_urlsafe(32)}"
    now = int(time.time())
    prepare_token = jwt.encode(
        {
            "purpose": PREPARE_TOKEN_PURPOSE,
            "org_id": str(org_id),
            "external_id": external_id,
            "iat": now,
            "exp": now + PREPARE_TOKEN_TTL_SECONDS,
        },
        config.AUTH_JWT_SECRET,
        algorithm="HS256",
    )
    return {
        "external_id": external_id,
        "prepare_token": prepare_token,
        "expires_in": PREPARE_TOKEN_TTL_SECONDS,
        "collector_principal_arn": principal_arn,
        "trust_policy": contracts.aws_trust_policy(principal_arn, external_id),
        "iam_policy": contracts.AWS_MINIMAL_IAM_POLICY,
    }


def verify_aws_prepare_token(prepare_token: str, org_id: str) -> str:
    if not config.AUTH_JWT_SECRET:
        raise HTTPException(503, "Server signing key is not configured.")
    try:
        claims = jwt.decode(
            (prepare_token or "").strip(),
            config.AUTH_JWT_SECRET,
            algorithms=["HS256"],
            options={"require": ["exp", "purpose", "org_id", "external_id"]},
        )
    except jwt.PyJWTError:
        raise HTTPException(400, "Invalid or expired AWS setup token. Generate a new setup token and retry.")
    if claims.get("purpose") != PREPARE_TOKEN_PURPOSE or str(claims.get("org_id")) != str(org_id):
        raise HTTPException(400, "AWS setup token does not belong to this organization.")
    external_id = str(claims.get("external_id") or "")
    if not external_id.startswith("cw-ext-") or len(external_id) < 39 or len(external_id) > 103:
        raise HTTPException(400, "Malformed AWS setup token.")
    return external_id


# ── Connection lifecycle ──────────────────────────────────────────────────
def _enforce_connection_limit(cur, org_id: str, max_connections: Optional[int] = None) -> None:
    if max_connections is None:
        limit = config.POSTURE_MAX_CONNECTIONS_PER_ORG
    else:
        limit = int(max_connections)
        if limit <= 0:
            raise HTTPException(
                403,
                "Cloud Security (AWS and Microsoft 365) is part of the Scale and Enterprise plans.",
            )
    cur.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", (f"posture_conn:{org_id}",))
    cur.execute(
        "SELECT count(*) AS n FROM posture_connections WHERE org_id = %s AND status <> 'disconnected'",
        (org_id,),
    )
    if (cur.fetchone() or {}).get("n", 0) >= limit:
        raise HTTPException(
            409,
            f"This organization already has the maximum of {limit} active Cloud Security connections.",
        )


def create_aws_connection(
    org_id: str,
    user_id: Optional[str],
    *,
    display_name: str,
    role_arn: str,
    regions: List[str],
    prepare_token: str,
    max_connections: Optional[int] = None,
) -> Dict[str, Any]:
    name = _clean_text(display_name, field="display_name", min_len=2, max_len=100)
    blocked_accounts = _blocked_aws_account_ids()
    try:
        account_id, canonical_arn = contracts.parse_aws_role_arn(role_arn)
        clean_regions = contracts.validate_aws_regions(regions)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    if account_id in blocked_accounts:
        raise HTTPException(400, "This AWS account cannot be connected.")
    external_id = verify_aws_prepare_token(prepare_token, org_id)

    cfg = {"role_arn": canonical_arn, "regions": clean_regions}
    with get_db() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                _timeouts(cur)
                _enforce_connection_limit(cur, org_id, max_connections)
                try:
                    cur.execute(
                        f"""INSERT INTO posture_connections
                        (org_id, provider, display_name, external_account_id, config, external_id, status, created_by)
                        VALUES (%s, 'aws', %s, %s, %s::jsonb, %s, 'pending', %s)
                        RETURNING {PUBLIC_CONNECTION_COLUMNS}""",
                        (org_id, name, account_id, json.dumps(cfg, allow_nan=False), external_id, user_id),
                    )
                    conn_row = cur.fetchone()
                except psycopg.errors.UniqueViolation as exc:
                    raise HTTPException(
                        409, "This AWS setup token has already been used. Generate a new setup token."
                    ) from exc
                cur.execute(
                    f"""INSERT INTO posture_runs
                    (org_id, connection_id, kind, trigger_source, max_attempts, requested_by)
                    VALUES (%s, %s, 'test', 'connect', %s, %s)
                    RETURNING {RUN_COLUMNS}""",
                    (org_id, conn_row["id"], config.POSTURE_MAX_ATTEMPTS, user_id),
                )
                run_row = cur.fetchone()
                cur.execute(
                    """INSERT INTO audit_log (org_id, user_id, action, resource_type, resource_id, metadata)
                    VALUES (%s, %s, 'posture.connection.created', 'posture_connection', %s, %s::jsonb)""",
                    (org_id, user_id, str(conn_row["id"]),
                     json.dumps({"provider": "aws", "account_id": account_id, "regions": clean_regions})),
                )
    return {"connection": _serialize_connection(conn_row), "run": _serialize_run(run_row)}


def create_m365_connection(
    org_id: str,
    user_id: Optional[str],
    *,
    display_name: str,
    tenant_id: str,
    client_id: str,
    client_secret: str,
    secret_expires_at: Optional[datetime] = None,
    max_connections: Optional[int] = None,
) -> Dict[str, Any]:
    name = _clean_text(display_name, field="display_name", min_len=2, max_len=100)
    clean_tenant = _parse_uuid(tenant_id, label="tenant_id")
    clean_client = _parse_uuid(client_id, label="client_id")
    clean_secret = _clean_text(client_secret, field="client_secret", min_len=8, max_len=512)
    conn_id = str(uuid4())
    try:
        sealed = crypto.seal_secret(
            clean_secret,
            org_id=str(org_id),
            connection_id=conn_id,
            provider="microsoft_365",
            public_key_spec=config.POSTURE_SEAL_PUBLIC_KEY,
        )
    except crypto.PostureCryptoNotConfigured as exc:
        raise HTTPException(503, "Credential sealing key is not configured on the server.") from exc
    hint = crypto.secret_hint(clean_secret)
    cfg = {"tenant_id": clean_tenant, "client_id": clean_client}

    with get_db() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                _timeouts(cur)
                _enforce_connection_limit(cur, org_id, max_connections)
                cur.execute(
                    f"""INSERT INTO posture_connections
                    (id, org_id, provider, display_name, external_account_id, config,
                     secret_ciphertext, secret_hint, secret_expires_at, status, created_by)
                    VALUES (%s, %s, 'microsoft_365', %s, %s, %s::jsonb, %s, %s, %s, 'pending', %s)
                    RETURNING {PUBLIC_CONNECTION_COLUMNS}""",
                    (conn_id, org_id, name, clean_tenant, json.dumps(cfg, allow_nan=False),
                     sealed, hint, secret_expires_at, user_id),
                )
                conn_row = cur.fetchone()
                cur.execute(
                    f"""INSERT INTO posture_runs
                    (org_id, connection_id, kind, trigger_source, max_attempts, requested_by)
                    VALUES (%s, %s, 'test', 'connect', %s, %s)
                    RETURNING {RUN_COLUMNS}""",
                    (org_id, conn_row["id"], config.POSTURE_MAX_ATTEMPTS, user_id),
                )
                run_row = cur.fetchone()
                cur.execute(
                    """INSERT INTO audit_log (org_id, user_id, action, resource_type, resource_id, metadata)
                    VALUES (%s, %s, 'posture.connection.created', 'posture_connection', %s, %s::jsonb)""",
                    (org_id, user_id, str(conn_row["id"]),
                     json.dumps({"provider": "microsoft_365", "tenant_id": clean_tenant, "client_id": clean_client})),
                )
    return {"connection": _serialize_connection(conn_row), "run": _serialize_run(run_row)}


def update_connection(
    org_id: str,
    connection_id: str,
    user_id: Optional[str],
    *,
    display_name: Optional[str] = None,
    regions: Optional[List[str]] = None,
    client_secret: Optional[str] = None,
    secret_expires_at: Optional[datetime] = None,
    clear_secret_expiry: bool = False,
) -> Dict[str, Any]:
    cid = _parse_uuid(connection_id, label="connection_id")
    with get_db() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                _timeouts(cur)
                cur.execute(
                    f"SELECT {PUBLIC_CONNECTION_COLUMNS} FROM posture_connections "
                    "WHERE id = %s AND org_id = %s FOR UPDATE",
                    (cid, org_id),
                )
                existing = cur.fetchone()
                if not existing:
                    raise HTTPException(404, "Connection not found.")
                if existing["status"] == "disconnected":
                    raise HTTPException(409, "A disconnected connection cannot be edited.")

                provider = existing["provider"]
                sets: List[str] = ["updated_at = clock_timestamp()"]
                params: List[Any] = []
                audit_fields: List[str] = []

                if display_name is not None:
                    sets.append("display_name = %s")
                    params.append(_clean_text(display_name, field="display_name", min_len=2, max_len=100))
                    audit_fields.append("display_name")

                if regions is not None:
                    if provider != "aws":
                        raise HTTPException(400, "Regions apply only to AWS connections.")
                    try:
                        clean_regions = contracts.validate_aws_regions(regions)
                    except ValueError as exc:
                        raise HTTPException(422, str(exc)) from exc
                    new_cfg = {**(existing.get("config") or {}), "regions": clean_regions}
                    sets.append("config = %s::jsonb")
                    params.append(json.dumps(new_cfg, allow_nan=False))
                    audit_fields.append("regions")

                secret_rotated = False
                if client_secret is not None:
                    if provider != "microsoft_365":
                        raise HTTPException(400, "Client secrets apply only to Microsoft 365 connections.")
                    clean_secret = _clean_text(client_secret, field="client_secret", min_len=8, max_len=512)
                    try:
                        sealed = crypto.seal_secret(
                            clean_secret,
                            org_id=str(org_id),
                            connection_id=cid,
                            provider="microsoft_365",
                            public_key_spec=config.POSTURE_SEAL_PUBLIC_KEY,
                        )
                    except crypto.PostureCryptoNotConfigured as exc:
                        raise HTTPException(503, "Credential sealing key is not configured on the server.") from exc
                    sets.append("secret_ciphertext = %s")
                    params.append(sealed)
                    sets.append("secret_hint = %s")
                    params.append(crypto.secret_hint(clean_secret))
                    secret_rotated = True
                    audit_fields.append("secret_rotated")

                if clear_secret_expiry or secret_expires_at is not None:
                    if provider != "microsoft_365":
                        raise HTTPException(400, "Secret expiry applies only to Microsoft 365 connections.")
                    sets.append("secret_expires_at = %s")
                    params.append(None if clear_secret_expiry else secret_expires_at)
                    audit_fields.append("secret_expires_at")

                if not audit_fields:
                    return _serialize_connection(existing)

                params.extend([cid, org_id])
                cur.execute(
                    f"UPDATE posture_connections SET {', '.join(sets)} "
                    f"WHERE id = %s AND org_id = %s RETURNING {PUBLIC_CONNECTION_COLUMNS}",
                    tuple(params),
                )
                updated = cur.fetchone()
                action = "posture.connection.secret_rotated" if secret_rotated else "posture.connection.updated"
                cur.execute(
                    """INSERT INTO audit_log (org_id, user_id, action, resource_type, resource_id, metadata)
                    VALUES (%s, %s, %s, 'posture_connection', %s, %s::jsonb)""",
                    (org_id, user_id, action, cid, json.dumps({"fields": audit_fields})),
                )
    return _serialize_connection(updated)


def disconnect_connection(org_id: str, connection_id: str, user_id: Optional[str]) -> Dict[str, Any]:
    cid = _parse_uuid(connection_id, label="connection_id")
    with get_db() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                _timeouts(cur)
                # Lock order: posture_connections -> posture_runs (matches org delete, complete_run, fail_run).
                cur.execute(
                    f"SELECT {PUBLIC_CONNECTION_COLUMNS} FROM posture_connections "
                    "WHERE id = %s AND org_id = %s FOR UPDATE",
                    (cid, org_id),
                )
                existing = cur.fetchone()
                if not existing:
                    raise HTTPException(404, "Connection not found.")
                if existing["status"] == "disconnected":
                    return {"connection": _serialize_connection(existing), "runs_cancelled": 0}
                cur.execute(
                    f"""UPDATE posture_connections
                    SET status = 'disconnected',
                        secret_ciphertext = NULL,
                        secret_hint = NULL,
                        disconnected_at = clock_timestamp(),
                        updated_at = clock_timestamp()
                    WHERE id = %s AND org_id = %s
                    RETURNING {PUBLIC_CONNECTION_COLUMNS}""",
                    (cid, org_id),
                )
                updated = cur.fetchone()
                cur.execute(
                    """UPDATE posture_runs
                    SET status = 'cancelled', completed_at = clock_timestamp(),
                        claimed_by = NULL, claim_token_hash = NULL, lease_expires_at = NULL,
                        claim_generation = claim_generation + 1
                    WHERE org_id = %s AND connection_id = %s AND status IN ('queued', 'running')
                    RETURNING id""",
                    (org_id, cid),
                )
                cancelled = cur.fetchall()
                cur.execute(
                    """INSERT INTO audit_log (org_id, user_id, action, resource_type, resource_id, metadata)
                    VALUES (%s, %s, 'posture.connection.disconnected', 'posture_connection', %s, %s::jsonb)""",
                    (org_id, user_id, cid, json.dumps({"provider": existing["provider"],
                                                       "runs_cancelled": len(cancelled)})),
                )
    return {"connection": _serialize_connection(updated), "runs_cancelled": len(cancelled)}


def enqueue_run(
    org_id: str,
    connection_id: str,
    kind: contracts.RunKind,
    *,
    trigger_source: str = "manual",
    user_id: Optional[str] = None,
) -> Dict[str, Any]:
    cid = _parse_uuid(connection_id, label="connection_id")
    cooldown = config.POSTURE_TEST_COOLDOWN_SECONDS if kind == "test" else config.POSTURE_COLLECT_COOLDOWN_SECONDS
    with get_db() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                _timeouts(cur)
                cur.execute(
                    "SELECT id, status, provider FROM posture_connections WHERE id = %s AND org_id = %s FOR UPDATE",
                    (cid, org_id),
                )
                conn_row = cur.fetchone()
                if not conn_row:
                    raise HTTPException(404, "Connection not found.")
                if conn_row["status"] == "disconnected":
                    raise HTTPException(409, "Cannot run checks on a disconnected connection.")
                if cooldown > 0:
                    cur.execute(
                        """SELECT 1 FROM posture_runs
                        WHERE org_id = %s AND connection_id = %s AND kind = %s
                          AND status <> 'cancelled'
                          AND requested_at > clock_timestamp() - make_interval(secs => %s)
                        LIMIT 1""",
                        (org_id, cid, kind, cooldown),
                    )
                    if cur.fetchone():
                        raise HTTPException(409, f"A {kind} run was already requested recently for this connection.")
                try:
                    cur.execute(
                        f"""INSERT INTO posture_runs
                        (org_id, connection_id, kind, trigger_source, max_attempts, requested_by)
                        VALUES (%s, %s, %s, %s, %s, %s)
                        RETURNING {RUN_COLUMNS}""",
                        (org_id, cid, kind, trigger_source, config.POSTURE_MAX_ATTEMPTS, user_id),
                    )
                    run_row = cur.fetchone()
                except psycopg.errors.UniqueViolation as exc:
                    raise HTTPException(409, "A run is already queued or running for this connection.") from exc
                cur.execute(
                    """INSERT INTO audit_log (org_id, user_id, action, resource_type, resource_id, metadata)
                    VALUES (%s, %s, 'posture.run.queued', 'posture_run', %s, %s::jsonb)""",
                    (org_id, user_id, str(run_row["id"]),
                     json.dumps({"connection_id": cid, "provider": conn_row["provider"], "kind": kind})),
                )
    return _serialize_run(run_row)


# ── Customer read paths ───────────────────────────────────────────────────
def list_connections(org_id: str, *, include_disconnected: bool = False) -> List[Dict[str, Any]]:
    sql = f"SELECT {PUBLIC_CONNECTION_COLUMNS} FROM posture_connections WHERE org_id = %s"
    if not include_disconnected:
        sql += " AND status <> 'disconnected'"
    sql += " ORDER BY created_at DESC"
    rows = execute_query(sql, (org_id,)) or []
    return [_serialize_connection(r) for r in rows]


def get_run(org_id: str, run_id: str) -> Dict[str, Any]:
    rid = _parse_uuid(run_id, label="run_id")
    run = execute_one(f"SELECT {RUN_COLUMNS} FROM posture_runs WHERE id = %s AND org_id = %s", (rid, org_id))
    if not run:
        raise HTTPException(404, "Run not found.")
    results = execute_query(
        f"SELECT {RESULT_COLUMNS} FROM posture_check_results WHERE run_id = %s AND org_id = %s ORDER BY check_key",
        (rid, org_id),
    ) or []
    return {"run": _serialize_run(run), "checks": [_serialize_result(r) for r in results]}


def get_overview(
    org_id: str,
    *,
    provider: Optional[str] = None,
    status: Optional[str] = None,
    severity: Optional[str] = None,
) -> Dict[str, Any]:
    connections = list_connections(org_id, include_disconnected=False)
    active_ids = [c["id"] for c in connections]
    latest_rows: List[Dict[str, Any]] = []
    if active_ids:
        latest_rows = execute_query(
            f"""SELECT DISTINCT ON (connection_id, check_key) {RESULT_COLUMNS}
            FROM posture_check_results
            WHERE org_id = %s AND connection_id = ANY(%s::uuid[])
            ORDER BY connection_id, check_key, observed_at DESC, created_at DESC""",
            (org_id, active_ids),
        ) or []
    checks = [_serialize_result(r) for r in latest_rows]
    counts = {k: 0 for k in ("pass", "fail", "not_evaluated", "not_applicable")}
    for item in checks:
        counts[item["status"]] = counts.get(item["status"], 0) + 1
    filtered = [
        item for item in checks
        if (not provider or item["provider"] == provider)
        and (not status or item["status"] == status)
        and (not severity or item["severity"] == severity)
    ]
    return {
        "connections": connections,
        "summary": {**counts, "total": len(checks), "active_connections": len(connections)},
        "checks": filtered,
    }


# ── Worker protocol (claim / heartbeat / complete / fail) ─────────────────
def claim_next_run(worker_id: str, lease_seconds: Optional[int] = None) -> Optional[contracts.PostureJob]:
    lease = lease_seconds or config.POSTURE_LEASE_SECONDS
    if lease < 15:
        raise ValueError("lease too short")
    with get_db() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                _timeouts(cur)
                # Serialize concurrent claimers so POSTURE_MAX_RUNNING_JOBS cannot be bypassed under READ COMMITTED.
                cur.execute("SELECT pg_advisory_xact_lock(hashtext('posture_claim'))")
                # Housekeeping first: lock (c, r) in canonical c -> r order with SKIP LOCKED so
                # housekeeping never blocks or deadlocks with disconnect_connection / delete_organization.
                cur.execute(
                    """SELECT r.id, r.org_id, r.connection_id, r.kind,
                              COALESCE(r.error_code, 'max_attempts_exceeded') AS error_code,
                              COALESCE(r.error_summary, 'Run expired before completion.') AS error_summary
                    FROM posture_runs r
                    JOIN posture_connections c ON c.id = r.connection_id AND c.org_id = r.org_id
                    WHERE r.status IN ('queued', 'running')
                      AND (r.status = 'queued' OR r.lease_expires_at < clock_timestamp())
                      AND r.attempts >= r.max_attempts
                    ORDER BY c.id, r.id
                    FOR UPDATE OF c SKIP LOCKED
                    FOR UPDATE OF r SKIP LOCKED"""
                )
                expired_runs = cur.fetchall() or []
                for exp in expired_runs:
                    cur.execute(
                        """UPDATE posture_runs
                        SET status = 'failed', completed_at = clock_timestamp(),
                            claimed_by = NULL, claim_token_hash = NULL, lease_expires_at = NULL,
                            error_code = %s, error_summary = %s
                        WHERE id = %s""",
                        (exp["error_code"], exp["error_summary"], exp["id"]),
                    )
                    cur.execute(
                        """UPDATE posture_connections c
                        SET status = 'error',
                            last_error_code = %s,
                            last_error_summary = %s,
                            last_tested_at = CASE WHEN %s = 'test' THEN clock_timestamp() ELSE last_tested_at END,
                            updated_at = clock_timestamp()
                        WHERE c.id = %s AND c.org_id = %s AND c.status <> 'disconnected'
                          AND NOT EXISTS (SELECT 1 FROM organization_suspensions os
                                          WHERE os.org_id = c.org_id AND os.status IN ('suspended', 'deleted'))
                        RETURNING c.id""",
                        (exp["error_code"], exp["error_summary"], exp["kind"], exp["connection_id"], exp["org_id"]),
                    )
                    if cur.fetchone():
                        cur.execute(
                            """INSERT INTO audit_log (org_id, user_id, action, resource_type, resource_id, metadata)
                            VALUES (%s, NULL, 'posture.run.failed', 'posture_run', %s, %s::jsonb)""",
                            (exp["org_id"], str(exp["id"]),
                             json.dumps({"connection_id": str(exp["connection_id"]),
                                         "kind": exp["kind"], "error_code": exp["error_code"]})),
                        )

                cur.execute(
                    """SELECT r.id
                    FROM posture_runs r
                    JOIN posture_connections c ON c.id = r.connection_id AND c.org_id = r.org_id
                    WHERE r.status IN ('queued', 'running')
                      AND (r.status = 'queued' OR r.lease_expires_at < clock_timestamp())
                      AND c.status = 'disconnected'
                    ORDER BY c.id, r.id
                    FOR SHARE OF c SKIP LOCKED
                    FOR UPDATE OF r SKIP LOCKED"""
                )
                for dead in (cur.fetchall() or []):
                    cur.execute(
                        """UPDATE posture_runs
                        SET status = 'cancelled', completed_at = clock_timestamp(),
                            claimed_by = NULL, claim_token_hash = NULL, lease_expires_at = NULL
                        WHERE id = %s""",
                        (dead["id"],),
                    )

                cur.execute(
                    "SELECT count(*) AS n FROM posture_runs "
                    "WHERE status = 'running' AND lease_expires_at > clock_timestamp()"
                )
                if (cur.fetchone() or {}).get("n", 0) >= config.POSTURE_MAX_RUNNING_JOBS:
                    return None

                # Claim next eligible run: lock BOTH posture_connections (FOR SHARE) and posture_runs (FOR UPDATE)
                # with SKIP LOCKED so a connection currently being disconnected/deleted is skipped instead of
                # dispatching a pre-wipe secret_ciphertext. Also skip downgraded or lapsed plans.
                cur.execute(
                    """SELECT r.id, c.provider, c.external_id, c.config, c.secret_ciphertext
                    FROM posture_runs r
                    JOIN posture_connections c ON c.id = r.connection_id AND c.org_id = r.org_id
                    JOIN organizations o ON o.id = r.org_id
                    LEFT JOIN subscriptions sub ON sub.org_id = r.org_id
                    WHERE (r.status = 'queued' OR (r.status = 'running' AND r.lease_expires_at < clock_timestamp()))
                      AND r.attempts < r.max_attempts
                      AND c.status <> 'disconnected'
                      AND NOT EXISTS (SELECT 1 FROM organization_suspensions os
                                      WHERE os.org_id = r.org_id AND os.status IN ('suspended', 'deleted'))
                      AND (
                        (sub.id IS NULL AND lower(o.plan) IN ('scale', 'enterprise'))
                        OR (
                          sub.id IS NOT NULL
                          AND lower(sub.status) IN ('trialing', 'active')
                          AND (sub.current_period_end IS NULL OR sub.current_period_end > clock_timestamp())
                          AND lower(sub.plan) IN ('scale', 'enterprise')
                        )
                      )
                    ORDER BY (CASE WHEN r.kind = 'test' THEN 0 ELSE 1 END), r.requested_at ASC, r.id ASC
                    FOR SHARE OF c SKIP LOCKED
                    FOR UPDATE OF r SKIP LOCKED
                    LIMIT 1"""
                )
                pick = cur.fetchone()
                if not pick:
                    return None
                raw_token = secrets.token_urlsafe(32)
                cur.execute(
                    """UPDATE posture_runs
                    SET status = 'running',
                        attempts = attempts + 1,
                        claimed_by = %s,
                        claim_generation = claim_generation + 1,
                        claim_token_hash = %s,
                        started_at = COALESCE(started_at, clock_timestamp()),
                        lease_expires_at = clock_timestamp() + make_interval(secs => %s)
                    WHERE id = %s
                    RETURNING id, org_id, connection_id, kind, claim_generation, lease_expires_at""",
                    (worker_id, hash_opaque_token(raw_token), lease, pick["id"]),
                )
                run = cur.fetchone()
    return contracts.PostureJob(
        run_id=str(run["id"]),
        organization_id=str(run["org_id"]),
        connection_id=str(run["connection_id"]),
        provider=pick["provider"],
        kind=run["kind"],
        external_id=pick.get("external_id"),
        config=pick.get("config") or {},
        secret_ciphertext=pick.get("secret_ciphertext"),
        limits=contracts.PostureLimits(),
        lease_expires_at=str(run["lease_expires_at"]),
        claim_generation=run["claim_generation"],
        claim_token=raw_token,
    )


def _lock_run(cur, run_id: str, claim: RunClaim) -> Dict[str, Any]:
    _timeouts(cur)
    cur.execute("SELECT * FROM posture_runs WHERE id = %s FOR UPDATE", (run_id,))
    row = cur.fetchone()
    token_hash = hash_opaque_token(claim.token)
    if (
        row is None
        or row["status"] != "running"
        or row["claimed_by"] != claim.owner
        or row["claim_generation"] != claim.generation
        or not row["claim_token_hash"]
        or not secrets.compare_digest(row["claim_token_hash"].encode(), token_hash.encode())
    ):
        raise ClaimLost("Posture run claim is not held.")
    cur.execute("SELECT clock_timestamp() < %s AS live", (row["lease_expires_at"],))
    if not (cur.fetchone() or {}).get("live"):
        raise ClaimLost("Posture run lease expired.")
    return row


def _lock_connection_then_run(cur, run_id: str, claim: RunClaim):
    """Acquire locks strictly in global order: posture_connections -> posture_runs (prevents AB-BA deadlocks)."""
    _timeouts(cur)
    cur.execute("SELECT org_id, connection_id FROM posture_runs WHERE id = %s", (run_id,))
    ref = cur.fetchone()
    if ref is None:
        raise ClaimLost("Posture run claim is not held.")
    cur.execute(
        "SELECT id, org_id, provider, status, external_account_id FROM posture_connections "
        "WHERE id = %s AND org_id = %s FOR UPDATE",
        (ref["connection_id"], ref["org_id"]),
    )
    conn_row = cur.fetchone()
    run = _lock_run(cur, run_id, claim)
    if conn_row is None or str(run["connection_id"]) != str(conn_row["id"]) or str(run["org_id"]) != str(conn_row["org_id"]):
        raise ClaimLost("Posture connection no longer matches run.")
    return conn_row, run


def heartbeat_run(run_id: str, claim: RunClaim, lease_seconds: Optional[int] = None) -> None:
    with get_db() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                _lock_run(cur, run_id, claim)
                cur.execute(
                    "UPDATE posture_runs SET lease_expires_at = clock_timestamp() + make_interval(secs => %s) "
                    "WHERE id = %s",
                    (lease_seconds or config.POSTURE_LEASE_SECONDS, run_id),
                )


def complete_run(run_id: str, claim: RunClaim, payload: contracts.RunCompletionPayload) -> Optional[Dict[str, Any]]:
    """Atomically store check results and mark the run completed.

    Returns None (and cancels the run) if the connection was disconnected or the
    organisation was suspended/deleted while the worker was collecting.
    Raises AccountMismatchError (after permanently failing the run) if the
    verified external account ID does not match the configured connection.
    """
    mismatch = False
    with get_db() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                conn_row, run = _lock_connection_then_run(cur, run_id, claim)
                cur.execute(
                    "SELECT status FROM organization_suspensions WHERE org_id = %s AND status IN ('suspended', 'deleted')",
                    (run["org_id"],),
                )
                org_inactive = cur.fetchone() is not None
                if conn_row["status"] == "disconnected" or org_inactive:
                    cur.execute(
                        """UPDATE posture_runs
                        SET status = 'cancelled', completed_at = clock_timestamp(),
                            claimed_by = NULL, claim_token_hash = NULL, lease_expires_at = NULL
                        WHERE id = %s""",
                        (run_id,),
                    )
                    return None

                provider = conn_row["provider"]
                if run["kind"] == "collect" and not payload.checks:
                    raise HTTPException(422, "Collect runs must include at least one posture check result.")
                for check in payload.checks:
                    meta = contracts.CHECK_CATALOG.get(check.check_key)
                    if not meta or meta["provider"] != provider:
                        raise HTTPException(422, f"Check '{check.check_key}' is not valid for provider '{provider}'.")
                    if check.severity != meta["severity"]:
                        raise HTTPException(422, f"Severity for '{check.check_key}' must be '{meta['severity']}'.")

                expected_acct = (conn_row.get("external_account_id") or "").strip().lower()
                reported_acct = payload.verified_account_id.strip().lower()
                if expected_acct and reported_acct != expected_acct:
                    # Permanently fail the run and commit so it never lingers until lease expiry or retries.
                    err_summary = "Verified external account does not match the configured connection."
                    cur.execute(
                        """UPDATE posture_runs
                        SET status = 'failed', error_code = 'account_mismatch', error_summary = %s,
                            completed_at = clock_timestamp(),
                            claimed_by = NULL, claim_token_hash = NULL, lease_expires_at = NULL
                        WHERE id = %s""",
                        (err_summary, run_id),
                    )
                    cur.execute(
                        """UPDATE posture_connections
                        SET status = 'error', last_error_code = 'account_mismatch', last_error_summary = %s,
                            last_tested_at = CASE WHEN %s = 'test' THEN clock_timestamp() ELSE last_tested_at END,
                            updated_at = clock_timestamp()
                        WHERE id = %s AND org_id = %s""",
                        (err_summary, run["kind"], run["connection_id"], run["org_id"]),
                    )
                    cur.execute(
                        """INSERT INTO audit_log (org_id, user_id, action, resource_type, resource_id, metadata)
                        VALUES (%s, NULL, 'posture.run.failed', 'posture_run', %s, %s::jsonb)""",
                        (run["org_id"], run_id, json.dumps({"connection_id": str(run["connection_id"]),
                                                            "kind": run["kind"], "error_code": "account_mismatch"})),
                    )
                    mismatch = True
                else:
                    counts = {"pass": 0, "fail": 0, "not_evaluated": 0, "not_applicable": 0}
                    for check in payload.checks:
                        counts[check.status] += 1
                        obs = check.observed_at
                        if obs.tzinfo is None:
                            obs = obs.replace(tzinfo=timezone.utc)
                        cur.execute(
                            """INSERT INTO posture_check_results
                            (org_id, connection_id, run_id, provider, check_key, title, severity, status,
                             reason_code, summary, resources_evaluated, resources_failing, evidence,
                             remediation_hint, observed_at)
                            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s, %s)""",
                            (
                                run["org_id"], run["connection_id"], run_id, provider,
                                check.check_key, check.title, check.severity, check.status,
                                check.reason_code, check.summary, check.resources_evaluated,
                                check.resources_failing, json.dumps(check.evidence, allow_nan=False),
                                check.remediation_hint, obs,
                            ),
                        )
                    summary = {
                        "passed": counts["pass"],
                        "failed": counts["fail"],
                        "not_evaluated": counts["not_evaluated"],
                        "not_applicable": counts["not_applicable"],
                        "total": len(payload.checks),
                    }
                    cur.execute(
                        """UPDATE posture_runs
                        SET status = 'completed', summary = %s::jsonb,
                            error_code = NULL, error_summary = NULL,
                            completed_at = clock_timestamp(),
                            claimed_by = NULL, claim_token_hash = NULL, lease_expires_at = NULL
                        WHERE id = %s""",
                        (json.dumps(summary, allow_nan=False), run_id),
                    )
                    ts_col = "last_tested_at" if run["kind"] == "test" else "last_collected_at"
                    cur.execute(
                        f"""UPDATE posture_connections
                        SET status = 'connected',
                            {ts_col} = clock_timestamp(),
                            last_error_code = NULL,
                            last_error_summary = NULL,
                            updated_at = clock_timestamp()
                        WHERE id = %s AND org_id = %s""",
                        (run["connection_id"], run["org_id"]),
                    )
                    cur.execute(
                        """INSERT INTO audit_log (org_id, user_id, action, resource_type, resource_id, metadata)
                        VALUES (%s, NULL, 'posture.run.completed', 'posture_run', %s, %s::jsonb)""",
                        (run["org_id"], run_id, json.dumps({"connection_id": str(run["connection_id"]),
                                                            "provider": provider, "kind": run["kind"], **summary})),
                    )
                    return summary
    if mismatch:
        raise AccountMismatchError("Verified external account does not match the configured connection.")
    return None


def fail_run(run_id: str, claim: RunClaim, payload: contracts.RunFailurePayload) -> str:
    """Record a run failure; respects disconnected connections and suspended/deleted orgs."""
    with get_db() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                conn_row, run = _lock_connection_then_run(cur, run_id, claim)
                cur.execute(
                    "SELECT status FROM organization_suspensions WHERE org_id = %s AND status IN ('suspended', 'deleted')",
                    (run["org_id"],),
                )
                susp = cur.fetchone()
                org_status = susp["status"] if susp else None

                if conn_row["status"] == "disconnected" or org_status == "deleted":
                    cur.execute(
                        """UPDATE posture_runs
                        SET status = 'cancelled', completed_at = clock_timestamp(),
                            claimed_by = NULL, claim_token_hash = NULL, lease_expires_at = NULL
                        WHERE id = %s""",
                        (run_id,),
                    )
                    return "cancelled"

                exhausted = payload.permanent or run["attempts"] >= run["max_attempts"]
                if exhausted:
                    cur.execute(
                        """UPDATE posture_runs
                        SET status = 'failed', error_code = %s, error_summary = %s,
                            completed_at = clock_timestamp(),
                            claimed_by = NULL, claim_token_hash = NULL, lease_expires_at = NULL
                        WHERE id = %s""",
                        (payload.error_code, payload.error_summary, run_id),
                    )
                    # Do not mutate customer connection or audit log while suspended.
                    if org_status != "suspended":
                        cur.execute(
                            """UPDATE posture_connections
                            SET status = 'error',
                                last_error_code = %s,
                                last_error_summary = %s,
                                last_tested_at = CASE WHEN %s = 'test' THEN clock_timestamp() ELSE last_tested_at END,
                                updated_at = clock_timestamp()
                            WHERE id = %s AND org_id = %s AND status <> 'disconnected'""",
                            (payload.error_code, payload.error_summary, run["kind"],
                             run["connection_id"], run["org_id"]),
                        )
                        cur.execute(
                            """INSERT INTO audit_log (org_id, user_id, action, resource_type, resource_id, metadata)
                            VALUES (%s, NULL, 'posture.run.failed', 'posture_run', %s, %s::jsonb)""",
                            (run["org_id"], run_id, json.dumps({"connection_id": str(run["connection_id"]),
                                                                "kind": run["kind"], "error_code": payload.error_code})),
                        )
                    return "failed"

                cur.execute(
                    """UPDATE posture_runs
                    SET status = 'queued', error_code = %s, error_summary = %s,
                        claimed_by = NULL, claim_token_hash = NULL, lease_expires_at = NULL
                    WHERE id = %s""",
                    (payload.error_code, payload.error_summary, run_id),
                )
                return "requeued"
