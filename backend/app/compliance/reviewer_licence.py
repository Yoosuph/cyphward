"""Licence checks on reviewer grants: Cyphward platform owner only (reviewer experience).

The reviewer types their NDPC licence number when they first open a grant. Cyphward does not check it unless the
platform owner looks it up in the NDPC published DPCO list and records that here, from the owner console (owner
session, console Origin, the licence number typed again to confirm, a short note, audited in owner_audit and in the
organisation's own activity log as done by Cyphward). The record can be withdrawn, audited the same way.

Nothing in the customer app can set these columns: no customer route writes them, and the grant's guard trigger
(20261108100000) refuses a change unless the transaction names a live owner-console session of a platform owner.

This module is the only reviewer code that deals with the owner console; compliance/reviewer.py never does, so
the reviewer authority and the platform authorities stay separate.
"""
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple

from fastapi import HTTPException

from backend.app.compliance import practitioner

NOTE_MIN, NOTE_MAX = 5, 300
LICENCE_MISMATCH = "The licence number you typed does not match this grant. Nothing was changed."
NO_LICENCE = "This grant has no licence number to check. Nothing was changed."
ALREADY_CHECKED = "A licence check is already recorded for these details. Nothing was changed."
NOT_CHECKED = "There is no licence check in force on this grant. Nothing was changed."
NOTE_REFUSED = "Describe what you looked at, without words that state a conclusion. Nothing was changed."
REVIEWED_DETAILS = (LICENCE_MISMATCH, NO_LICENCE, ALREADY_CHECKED, NOT_CHECKED, NOTE_REFUSED)

CHECK_STATES = ("not_applicable", "not_given", "not_checked", "checked", "outdated", "withdrawn")
CHECK_LABELS = {
    "not_applicable": "No licence number asked",
    "not_given": "Details not given yet",
    "not_checked": "Not checked",
    "checked": "Checked against the NDPC published list",
    "outdated": "Details changed after the check",
    "withdrawn": "Check withdrawn",
}


def check_state(row: Dict[str, Any]) -> str:
    if row.get("reviewer_type") != "dpco_practitioner" and not row.get("licence_number"):
        return "not_applicable"
    if not row.get("firm_name"):
        return "not_given"
    if not row.get("licence_check_at"):
        return "not_checked"
    if row.get("licence_check_withdrawn_at"):
        return "withdrawn"
    if practitioner.licence_check_current(row):
        return "checked"
    return "outdated"


GRANT_STATUS_SQL = ("CASE WHEN g.revoked_at IS NOT NULL AND g.revoked_at < g.expires_at THEN 'revoked' "
                    "WHEN g.revoked_at IS NOT NULL OR g.expires_at <= clock_timestamp() THEN 'expired' ELSE 'active' END")
CHECK_STATE_SQL = (
    "CASE WHEN g.reviewer_type IS DISTINCT FROM 'dpco_practitioner' AND g.licence_number IS NULL THEN 'not_applicable' "
    "WHEN g.firm_name IS NULL THEN 'not_given' WHEN g.licence_check_at IS NULL THEN 'not_checked' "
    "WHEN g.licence_check_withdrawn_at IS NOT NULL THEN 'withdrawn' "
    "WHEN g.licence_check_at >= g.details_provided_at THEN 'checked' ELSE 'outdated' END")


def list_query(q: str, kind: str, check: str, state: str, offset: int, limit: int) -> Tuple[str, Dict[str, Any]]:
    where, params = ["NOT EXISTS (SELECT 1 FROM organization_suspensions os WHERE os.org_id = g.org_id AND os.status = 'deleted')"], {"offset": offset, "limit": limit}
    if q:
        params["q"] = q
        where.append("(g.reviewer_email ILIKE %(q)s OR o.name ILIKE %(q)s OR g.firm_name ILIKE %(q)s "
                     "OR g.licence_number ILIKE %(q)s)")
    if kind in practitioner.REVIEWER_TYPES:
        params["kind"] = kind
        where.append("g.reviewer_type = %(kind)s")
    elif kind == "unset":
        where.append("g.reviewer_type IS NULL")
    if check in CHECK_STATES:
        params["check"] = check
        where.append(f"({CHECK_STATE_SQL}) = %(check)s")
    if state in ("active", "expired", "revoked"):
        params["state"] = state
        where.append(f"({GRANT_STATUS_SQL}) = %(state)s")
    base = (" FROM compliance_reviewer_grants g JOIN organizations o ON o.id = g.org_id "
            "LEFT JOIN profiles cb ON cb.id = g.licence_check_by WHERE " + " AND ".join(where))
    sql = ("SELECT g.id, g.org_id, o.name AS org_name, g.reviewer_email, g.reviewer_type, g.firm_name, g.licence_number, "
           "g.details_provided_at, g.licence_check_at, g.licence_check_note, g.licence_check_withdrawn_at, "
           "cb.email AS licence_check_by_email, g.granted_at, g.expires_at, g.revoked_at, "
           f"({GRANT_STATUS_SQL}) AS grant_status, count(*) OVER () AS total" + base +
           " ORDER BY g.details_provided_at DESC NULLS LAST, g.granted_at DESC, g.id OFFSET %(offset)s LIMIT %(limit)s")
    return sql, params


def _iso(value: Optional[datetime]) -> Optional[str]:
    return value.isoformat() if value else None


def item(row: Dict[str, Any]) -> Dict[str, Any]:
    state = check_state(row)
    return {"id": str(row["id"]), "org_id": str(row["org_id"]), "org_name": row["org_name"],
            "reviewer_email": row["reviewer_email"], "reviewer_type": row.get("reviewer_type"),
            "reviewer_type_label": practitioner.REVIEWER_TYPES.get(row.get("reviewer_type") or "") or "Not recorded",
            "firm_name": row.get("firm_name"), "licence_number": row.get("licence_number"),
            "details_provided_at": _iso(row.get("details_provided_at")),
            "grant_status": row["grant_status"], "granted_at": _iso(row["granted_at"]),
            "expires_at": _iso(row["expires_at"]), "revoked_at": _iso(row.get("revoked_at")),
            "check_state": state, "check_label": CHECK_LABELS[state],
            "licence_check_at": _iso(row.get("licence_check_at")),
            "licence_check_by": row.get("licence_check_by_email"),
            "licence_check_note": row.get("licence_check_note"),
            "licence_check_withdrawn_at": _iso(row.get("licence_check_withdrawn_at")),
            "customer_label": (practitioner.licence_label(row) if row.get("firm_name") else None)}


def clean_note(text: Optional[str]) -> str:
    note = " ".join((text or "").split())
    if not NOTE_MIN <= len(note) <= NOTE_MAX:
        raise HTTPException(status_code=422, detail=f"Write a note of {NOTE_MIN} to {NOTE_MAX} characters.")
    if practitioner.violation(note):
        raise HTTPException(status_code=422, detail=NOTE_REFUSED)
    return note


DELETED_REFUSED = "This organization has been deleted. Restore it before making any other change. Nothing was changed."


def _lock_grant(cur, grant_id: str) -> Dict[str, Any]:
    cur.execute("SELECT g.*, o.name AS org_name FROM compliance_reviewer_grants g JOIN organizations o ON o.id = g.org_id "
                "WHERE g.id = %s FOR UPDATE OF g", (grant_id,))
    row = cur.fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Grant not found.")
    cur.execute("SELECT status FROM organization_suspensions WHERE org_id = %s FOR SHARE", (row["org_id"],))
    if (cur.fetchone() or {}).get("status") == "deleted":
        raise HTTPException(status_code=409, detail=DELETED_REFUSED)
    return row


def _name_the_console_session(cur, owner: Dict[str, Any]) -> None:
    """The guard trigger accepts a licence-check change only in a transaction that names a live console session."""
    cur.execute("SELECT set_config('cyphward.owner_console_session', %s, true)", (owner["session_id"],))


def record_work(grant_id: str, owner: Dict[str, Any], typed: str, note: str):
    def work(cur):
        row = _lock_grant(cur, grant_id)
        if not row.get("licence_number"):
            raise HTTPException(status_code=409, detail=NO_LICENCE)
        if typed != row["licence_number"]:
            raise HTTPException(status_code=409, detail=LICENCE_MISMATCH)
        if check_state(row) == "checked":
            raise HTTPException(status_code=409, detail=ALREADY_CHECKED)
        _name_the_console_session(cur, owner)
        cur.execute(
            "UPDATE compliance_reviewer_grants SET "
            "licence_check_at = GREATEST(clock_timestamp(), details_provided_at, "
            "                            coalesce(licence_check_at, '-infinity') + interval '1 microsecond'), "
            "licence_check_by = %s, licence_check_note = %s, licence_check_withdrawn_at = NULL WHERE id = %s "
            "RETURNING licence_check_at, details_provided_at, licence_number, licence_check_withdrawn_at",
            (owner["user_id"], note, grant_id))
        done = cur.fetchone()
        cur.execute(
            "INSERT INTO audit_log (org_id, user_id, action, resource_type, resource_id, metadata) "
            "VALUES (%s, NULL, 'compliance.reviewer.licence_check_recorded', 'reviewer_grant', %s, %s::jsonb)",
            (str(row["org_id"]), grant_id, _json({"by": "cyphward", "grant_id": grant_id})))
        return {"result": {"licence_check_at": _iso(done["licence_check_at"]),
                           "customer_label": practitioner.licence_label(done)},
                "audit": {"grant_id": grant_id, "org_id": str(row["org_id"]), "licence_number": row["licence_number"],
                          "note": note, "previous_check_at": row.get("licence_check_at"),
                          "previous_withdrawn_at": row.get("licence_check_withdrawn_at")}}
    return work


def withdraw_work(grant_id: str, owner: Dict[str, Any], typed: str):
    def work(cur):
        row = _lock_grant(cur, grant_id)
        if typed != (row.get("licence_number") or ""):
            raise HTTPException(status_code=409, detail=LICENCE_MISMATCH)
        if not row.get("licence_check_at") or row.get("licence_check_withdrawn_at"):
            raise HTTPException(status_code=409, detail=NOT_CHECKED)
        _name_the_console_session(cur, owner)
        cur.execute(
            "UPDATE compliance_reviewer_grants SET "
            "licence_check_withdrawn_at = GREATEST(clock_timestamp(), licence_check_at) WHERE id = %s "
            "RETURNING licence_check_withdrawn_at", (grant_id,))
        done = cur.fetchone()
        cur.execute(
            "INSERT INTO audit_log (org_id, user_id, action, resource_type, resource_id, metadata) "
            "VALUES (%s, NULL, 'compliance.reviewer.licence_check_withdrawn', 'reviewer_grant', %s, %s::jsonb)",
            (str(row["org_id"]), grant_id, _json({"by": "cyphward", "grant_id": grant_id})))
        return {"result": {"licence_check_withdrawn_at": _iso(done["licence_check_withdrawn_at"]),
                           "customer_label": practitioner.DETAILS_AS_PROVIDED},
                "audit": {"grant_id": grant_id, "org_id": str(row["org_id"]), "licence_number": row["licence_number"],
                          "checked_at": row["licence_check_at"]}}
    return work


def _json(value: Dict[str, Any]) -> str:
    import json
    return json.dumps(value)


def rows_to_items(rows: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    return [item(r) for r in rows]
