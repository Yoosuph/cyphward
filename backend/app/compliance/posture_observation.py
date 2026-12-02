"""Internal read-only cloud & identity posture -> NDPA compliance evidence.

Pure evaluation functions plus minimal org-scoped read helpers.
Security & integrity invariants:
- Never reads `secret_ciphertext`, `secret_hint`, or `external_id`.
- Unconnected providers yield `awaiting_input` (`no_internal_connection`) rather
  than false gaps so external-only workspaces are unaffected.
- Any fresh failing mapped check yields `gap`; missing collection, expiry, or
  `not_evaluated` (permission denied / API cap) yields `not_assessed` (never a
  false `present`).
- Zero legal verdict language anywhere.
"""
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Iterable, List, Optional

from backend.app.compliance import mapping
from backend.app.core import config
from backend.app.core.database import execute_one, execute_query
from backend.app.posture import contracts

CLOUD_SOURCE = "cloud_observed"

REASON_TEXT: Dict[str, str] = {
    "no_internal_connection": (
        "No read-only AWS or Microsoft 365 connection covers this control yet. "
        "Connect an environment under Internal Posture to collect cloud configuration evidence."
    ),
    "no_posture_collection": (
        "An internal cloud or identity connection is configured, but no posture collection "
        "has finished for these checks yet."
    ),
    "cloud_checks_passed": (
        "Every applicable read-only cloud or identity check mapped to this requirement "
        "passed within the freshness window."
    ),
    "cloud_checks_failing": (
        "One or more read-only cloud or identity checks mapped to this requirement reported a finding."
    ),
    "cloud_checks_incomplete": (
        "One or more mapped cloud or identity checks could not be evaluated (for example, "
        "missing read-only permission or API limit)."
    ),
    "cloud_evidence_expired": (
        "The latest cloud or identity posture observation is older than this requirement's freshness window."
    ),
    "cloud_checks_not_applicable": (
        "No cloud resources matching this control were found in the connected environment."
    ),
}

POSTURE_NOTE = (
    " When read-only AWS or Microsoft 365 connections are active under Internal Posture, "
    "configuration metadata checks also supply Cloud observed evidence for internal security controls."
)

PROVIDER_LABELS = {
    "aws": "AWS",
    "microsoft_365": "Microsoft 365",
}


def enabled() -> bool:
    return bool(config.INTERNAL_POSTURE_ENABLED)


def is_posture_requirement(req: Dict[str, Any]) -> bool:
    tm = req.get("tool_mapping")
    return isinstance(tm, dict) and "posture" in tm


def _mapped_checks(req: Dict[str, Any]) -> List[str]:
    return list(((req.get("tool_mapping") or {}).get("posture") or {}).get("checks") or [])


def _iso(value: Any) -> Optional[str]:
    if value is None:
        return None
    if isinstance(value, str):
        parsed = mapping._aware(value)
        return parsed.astimezone(timezone.utc).isoformat() if parsed is not None else value
    if isinstance(value, datetime):
        dt = value if value.tzinfo else value.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).isoformat()
    return str(value)


def _tables_ready() -> bool:
    row = execute_one(
        "SELECT to_regclass('public.posture_connections') AS c, "
        "to_regclass('public.posture_runs') AS runs, "
        "to_regclass('public.posture_check_results') AS r"
    )
    return bool(row and row.get("c") and row.get("runs") and row.get("r"))


def load_context(org_id: str) -> Dict[str, Any]:
    """Load active posture connections and latest check results per (connection_id, check_key)."""
    if not enabled() or not _tables_ready():
        return {"enabled": False, "connections": [], "checks": []}
    connections = execute_query(
        "SELECT id, provider, display_name, external_account_id, status, last_tested_at, last_collected_at "
        "FROM posture_connections WHERE org_id = %s AND status <> 'disconnected' "
        "ORDER BY created_at ASC, id ASC",
        (org_id,),
    ) or []
    active_ids = [str(c["id"]) for c in connections]
    checks: List[Dict[str, Any]] = []
    if active_ids:
        checks = execute_query(
            "SELECT DISTINCT ON (connection_id, check_key) "
            "id, connection_id, run_id, provider, check_key, title, severity, status, "
            "reason_code, summary, resources_evaluated, resources_failing, remediation_hint, observed_at "
            "FROM posture_check_results "
            "WHERE org_id = %s AND connection_id = ANY(%s::uuid[]) "
            "ORDER BY connection_id, check_key, observed_at DESC, created_at DESC",
            (org_id, active_ids),
        ) or []
    return {"enabled": True, "connections": connections, "checks": checks}


def requirement_status(
    requirement: Dict[str, Any],
    posture_ctx: Optional[Dict[str, Any]],
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    """Derive a cloud_observed requirement's status from active connections and latest checks."""
    now = mapping._aware(now) if now is not None else datetime.now(timezone.utc)
    if now is None:
        now = datetime.now(timezone.utc)
    mapped = _mapped_checks(requirement)
    if not posture_ctx or posture_ctx.get("enabled") is False or not mapped:
        return {
            "status": mapping.AWAITING_INPUT,
            "reason": "no_internal_connection",
            "domains": [],
            "unlinked_finding_ids": [],
            "cloud_checks": [],
        }

    connections = [
        c for c in (posture_ctx.get("connections") or [])
        if str(c.get("status") or "") != "disconnected"
    ]
    providers_in_req = {
        contracts.CHECK_CATALOG[k]["provider"]
        for k in mapped
        if k in contracts.CHECK_CATALOG
    }
    relevant_conns = [c for c in connections if c.get("provider") in providers_in_req]
    if not relevant_conns:
        return {
            "status": mapping.AWAITING_INPUT,
            "reason": "no_internal_connection",
            "domains": [],
            "unlinked_finding_ids": [],
            "cloud_checks": [],
        }

    conn_by_id = {str(c["id"]): c for c in relevant_conns}
    by_conn_check: Dict[tuple, Dict[str, Any]] = {}
    for row in posture_ctx.get("checks") or []:
        cid = str(row.get("connection_id") or "")
        ck = str(row.get("check_key") or "")
        if cid in conn_by_id and ck in mapped:
            by_conn_check[(cid, ck)] = row

    freshness = timedelta(days=int(requirement.get("freshness_days") or 7))
    cloud_checks: List[Dict[str, Any]] = []
    any_fresh_fail = False
    any_missing = False
    any_expired = False
    any_not_evaluated = False
    any_pass = False
    all_not_applicable = True

    for conn in relevant_conns:
        cid = str(conn["id"])
        prov = str(conn["provider"])
        expected_keys = [
            k for k in mapped
            if k in contracts.CHECK_CATALOG and contracts.CHECK_CATALOG[k]["provider"] == prov
        ]
        for ck in expected_keys:
            row = by_conn_check.get((cid, ck))
            if row is None:
                any_missing = True
                all_not_applicable = False
                continue
            obs = mapping._aware(row.get("observed_at"))
            expired = obs is None or (obs + freshness <= now)
            st = str(row.get("status") or "not_evaluated")
            cloud_checks.append({
                "connection_id": cid,
                "connection_name": str(conn.get("display_name") or PROVIDER_LABELS.get(prov, prov)),
                "provider": prov,
                "provider_label": PROVIDER_LABELS.get(prov, prov),
                "check_key": ck,
                "title": str(row.get("title") or ck),
                "severity": str(row.get("severity") or contracts.CHECK_CATALOG[ck]["severity"]),
                "status": st,
                "reason_code": str(row.get("reason_code") or st),
                "summary": str(row.get("summary") or ""),
                "resources_evaluated": int(row.get("resources_evaluated") or 0),
                "resources_failing": int(row.get("resources_failing") or 0),
                "remediation_hint": str(row.get("remediation_hint") or ""),
                "observed_at": _iso(obs),
                "expired": expired,
            })
            if expired:
                any_expired = True
                all_not_applicable = False
            elif st == "fail":
                any_fresh_fail = True
                all_not_applicable = False
            elif st == "not_evaluated":
                any_not_evaluated = True
                all_not_applicable = False
            elif st == "pass":
                any_pass = True
                all_not_applicable = False
            elif st == "not_applicable":
                pass
            else:
                any_not_evaluated = True
                all_not_applicable = False

    if any_fresh_fail:
        status, reason = mapping.GAP, "cloud_checks_failing"
    elif any_missing:
        status, reason = mapping.NOT_ASSESSED, "no_posture_collection"
    elif any_expired:
        status, reason = mapping.NOT_ASSESSED, "cloud_evidence_expired"
    elif any_not_evaluated:
        status, reason = mapping.NOT_ASSESSED, "cloud_checks_incomplete"
    elif all_not_applicable and cloud_checks:
        status, reason = mapping.NOT_APPLICABLE, "cloud_checks_not_applicable"
    elif any_pass:
        status, reason = mapping.PRESENT, "cloud_checks_passed"
    else:
        status, reason = mapping.NOT_ASSESSED, "no_posture_collection"

    return {
        "status": status,
        "reason": reason,
        "domains": [],
        "unlinked_finding_ids": [],
        "cloud_checks": cloud_checks,
    }


def frozen_snapshot_section(posture_ctx: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """Build the sanitized `internal_posture` section to freeze in assessment snapshots.

    Returns None when the org has no active posture connections and no check results
    so external-only snapshots remain unchanged.
    """
    if not posture_ctx or posture_ctx.get("enabled") is False:
        return None
    connections = [
        c for c in (posture_ctx.get("connections") or [])
        if str(c.get("status") or "") != "disconnected"
    ]
    active_ids = {str(c["id"]) for c in connections}
    checks = [
        r for r in (posture_ctx.get("checks") or [])
        if str(r.get("connection_id") or "") in active_ids
    ]
    if not connections:
        return None

    conn_names = {
        str(c["id"]): str(c.get("display_name") or PROVIDER_LABELS.get(str(c.get("provider")), str(c.get("provider"))))
        for c in connections
    }
    frozen_conns = [
        {
            "id": str(c["id"]),
            "provider": str(c["provider"]),
            "provider_label": PROVIDER_LABELS.get(str(c["provider"]), str(c["provider"])),
            "display_name": str(c.get("display_name") or ""),
            "external_account_id": c.get("external_account_id"),
            "status": str(c.get("status") or ""),
            "last_collected_at": _iso(c.get("last_collected_at")),
        }
        for c in connections
    ]
    counts = {"pass": 0, "fail": 0, "not_evaluated": 0, "not_applicable": 0}
    frozen_checks: List[Dict[str, Any]] = []
    for r in sorted(checks, key=lambda x: (str(x.get("provider") or ""), str(x.get("check_key") or ""), str(x.get("connection_id") or ""))):
        st = str(r.get("status") or "not_evaluated")
        counts[st] = counts.get(st, 0) + 1
        cid = str(r.get("connection_id") or "")
        prov = str(r.get("provider") or "")
        frozen_checks.append({
            "connection_id": cid,
            "connection_name": conn_names.get(cid, PROVIDER_LABELS.get(prov, prov)),
            "provider": prov,
            "provider_label": PROVIDER_LABELS.get(prov, prov),
            "check_key": str(r.get("check_key") or ""),
            "title": str(r.get("title") or ""),
            "severity": str(r.get("severity") or ""),
            "status": st,
            "reason_code": str(r.get("reason_code") or ""),
            "summary": str(r.get("summary") or ""),
            "resources_evaluated": int(r.get("resources_evaluated") or 0),
            "resources_failing": int(r.get("resources_failing") or 0),
            "remediation_hint": str(r.get("remediation_hint") or ""),
            "observed_at": _iso(r.get("observed_at")),
        })
    return {
        "connections": frozen_conns,
        "summary": {**counts, "total": len(frozen_checks), "active_connections": len(frozen_conns)},
        "checks": frozen_checks,
    }


def reviewer_project_checks(cloud_checks: Iterable[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Strict allow-list projection of mapped cloud checks for external reviewers (no IDs/names/evidence)."""
    out: List[Dict[str, Any]] = []
    for c in cloud_checks or []:
        out.append({
            "provider": c.get("provider"),
            "provider_label": c.get("provider_label") or PROVIDER_LABELS.get(str(c.get("provider") or ""), ""),
            "check_key": c.get("check_key"),
            "title": c.get("title"),
            "severity": c.get("severity"),
            "status": c.get("status"),
            "reason_code": c.get("reason_code"),
            "summary": c.get("summary"),
            "resources_evaluated": int(c.get("resources_evaluated") or 0),
            "resources_failing": int(c.get("resources_failing") or 0),
            "observed_at": _iso(c.get("observed_at")),
        })
    return out


def reviewer_summary(posture_ctx: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """Allow-listed read-only internal posture summary for external reviewer overview."""
    section = frozen_snapshot_section(posture_ctx)
    if section is None:
        return None
    providers = sorted({c["provider"] for c in section["connections"]})
    return {
        "active_connections": section["summary"]["active_connections"],
        "providers": providers,
        "provider_labels": [PROVIDER_LABELS.get(p, p) for p in providers],
        "counts": {
            k: section["summary"][k]
            for k in ("pass", "fail", "not_evaluated", "not_applicable", "total")
        },
        "checks": reviewer_project_checks(section["checks"]),
    }


def all_static_text() -> List[str]:
    return [*REASON_TEXT.values(), POSTURE_NOTE]
