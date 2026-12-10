"""DPCO reviewer access (packet C6): customer-granted, time-limited, audited, read-only plus two notes.

An organisation OWNER grants one person (named by email) review access to that organisation's readiness
pages for 1 to 90 days. This is its own authority. It is not an organisation membership (the reviewer never
appears in members and cannot read anything outside the readiness pages), it is not platform staff, and
platform staff do not gain it. Nothing here reads a member's role, the staff tables or the owner-console
sessions to decide a reviewer's access.

Access is decided on EVERY request by one query that checks, on the database clock: the grant names the
signed-in account's own verified profile email, is not revoked, has not expired, the account is not a member
of the organisation, and the organisation is on the Growth plan. Every refusal is the same 403 so a caller
learns nothing about which organisations, grants or accounts exist.

A reviewer can do two things, both append-only and both audited (without the free text): record that they
reviewed a requirement, and mark an organisation's clause reference as reviewed. Neither changes any
evidence status. The workspace saves both in one request (`record_combined`): one transaction, both records
and both audit rows, or nothing.

Reviewer experience (20261108100000): the owner chooses a reviewer type when granting; on their first visit the
reviewer gives their firm name and, for a DPCO practitioner, their NDPC licence number. Those details are stored on
the grant as provided and always labelled so. Only the Cyphward owner console records a licence check
(compliance/reviewer_licence.py, kept out of this module so it never touches the owner tables).
"""
import logging
import re
import threading
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

import psycopg.errors
from fastapi import Depends, Header, HTTPException
from psycopg.types.json import Jsonb

from backend.app.compliance import posture_observation, practitioner, status
from backend.app.compliance.register import requirement as register_requirement
from backend.app.core import database
from backend.app.core.auth import get_current_user
from backend.app.core.database import execute_one, execute_query
from backend.app.core.plans import PLANS

logger = logging.getLogger("cyphward.reviewer")

MIN_DAYS, DEFAULT_DAYS, MAX_DAYS = 1, 30, 90
PURPOSE_MAX = 200
LOCK_WAIT_MS = 3000
DENIED = "Reviewer access is not available for this organisation."
EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
ACTIONS = {"granted": "compliance.reviewer.granted", "replaced": "compliance.reviewer.replaced",
           "revoked": "compliance.reviewer.revoked", "session": "compliance.reviewer.session",
           "review": "compliance.reviewer.review_recorded", "clause": "compliance.reviewer.clause_recorded",
           "details": "compliance.reviewer.details_provided", "details_edit": "compliance.reviewer.details_updated",
           "invited": "compliance.reviewer.invitation_sent"}
REVIEWER_TYPES = practitioner.REVIEWER_TYPES
EXPIRING_SOON_DAYS = 7
FIRM_MAX = 120
LICENCE_MAX = 40
# Letters in any script, digits, spaces and the punctuation firm names use. The licence number is free text because the
# official format cannot be confirmed: only its length and characters are checked, never a pattern.
FIRM_CHARS = re.compile(r"^[^\W_](?:[\w &.,'()/+-]*[\w.)])?$")
LICENCE_CHARS = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 /.-]{2,39}$")


class GrantError(ValueError):
    """A grant request the rules refuse. The API maps it to 422."""


class Busy(RuntimeError):
    """Another grant change for the same person is in progress (lock wait bounded). The API maps it to 503."""


class NoAccess(PermissionError):
    """The grant stopped being active between the check and the write. The API maps it to the same 403."""


class NotFound(LookupError):
    """No such grant, requirement or organisation record. The API maps it to 404."""


class AlreadyEnded(RuntimeError):
    """The grant is already revoked or expired. The API maps it to 409."""


def denied() -> HTTPException:
    return HTTPException(status_code=403, detail=DENIED)


def normalise_email(value: Optional[str]) -> str:
    email = (value or "").strip().lower()
    if not EMAIL.match(email) or not 3 <= len(email) <= 254:
        raise GrantError("Enter a valid email address.")
    return email


# ── Access check (every request) ──────────────────────────────────────────

ACTIVE_SQL = """
    SELECT g.id AS grant_id, g.org_id, g.purpose, g.expires_at, g.granted_at,
           g.reviewer_type, g.firm_name, g.licence_number, g.details_provided_at,
           g.licence_check_at, g.licence_check_withdrawn_at,
           p.id AS user_id, p.full_name, p.email
    FROM compliance_reviewer_grants g
    JOIN profiles p ON p.id = %(uid)s AND lower(p.email) = g.reviewer_email AND p.email_verified_at IS NOT NULL
    WHERE g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
      -- The session that authenticated the request must still be live in this same statement: a takeover of an
      -- unverified account revokes its sessions in the transaction that verifies the email, so a request
      -- authenticated just before it cannot pass here once it has committed.
      AND EXISTS (SELECT 1 FROM auth_sessions s WHERE s.id = %(sid)s AND s.user_id = p.id AND s.revoked_at IS NULL
                  AND s.expires_at > clock_timestamp())
      AND NOT EXISTS (SELECT 1 FROM organization_members m WHERE m.org_id = g.org_id AND m.user_id = p.id)
      -- A deleted organisation (owner console, core/suspension.py) gives outside reviewers nothing to see.
      AND NOT EXISTS (SELECT 1 FROM organization_suspensions os WHERE os.org_id = g.org_id AND os.status = 'deleted')
"""


def _uuid(value: Any) -> Optional[str]:
    from uuid import UUID
    try:
        return str(UUID(str(value)))
    except (ValueError, AttributeError, TypeError):
        return None


def active_grants(user_id: str, session_id: Optional[str]) -> List[Dict[str, Any]]:
    """Every organisation this account may review right now, with the organisation's name."""
    rows = execute_query(
        "SELECT a.grant_id, a.org_id, a.purpose, a.expires_at, a.reviewer_type, a.firm_name, a.licence_number, "
        "a.details_provided_at, o.name AS org_name, "
        "GREATEST(0, CEIL(EXTRACT(EPOCH FROM (a.expires_at - clock_timestamp())) / 86400))::int AS days_left "
        f"FROM ({ACTIVE_SQL}) a JOIN organizations o ON o.id = a.org_id ORDER BY o.name, a.grant_id",
        {"uid": str(user_id), "sid": _uuid(session_id)}) or []
    return rows


_seen: Dict[Any, bool] = {}
_seen_lock = threading.Lock()
_SEEN_MAX = 5000


def _note_session(ctx: Dict[str, Any]) -> None:
    """Audit the first request of a grant per UTC day. A process-local cache keeps the per-request cost at zero;
    a restart or another replica may write a second row for the same day, which is harmless. The day is marked
    seen only after the row exists (or already did), so a failed write is tried again on the next request."""
    day = datetime.now(timezone.utc).date()
    key = (str(ctx["grant_id"]), day)
    with _seen_lock:
        if key in _seen:
            return
    try:
        start = datetime(day.year, day.month, day.day, tzinfo=timezone.utc)
        done = execute_one(
            "SELECT 1 AS x FROM audit_log WHERE org_id = %s AND created_at >= %s AND action = %s AND resource_id = %s "
            "LIMIT 1", (ctx["org_id"], start, ACTIONS["session"], str(ctx["grant_id"])))
        if not done:
            execute_one(
                "INSERT INTO audit_log (org_id, user_id, action, resource_type, resource_id, metadata) "
                "VALUES (%s, %s, %s, 'reviewer_grant', %s, %s) RETURNING id",
                (ctx["org_id"], ctx["user_id"], ACTIONS["session"], str(ctx["grant_id"]),
                 Jsonb({"grant_id": str(ctx["grant_id"])})))
        with _seen_lock:
            if len(_seen) >= _SEEN_MAX:
                _seen.clear()
            _seen[key] = True
    except Exception as exc:  # the audit of a view must never break the view
        logger.warning("reviewer session audit failed: %s", exc)


def require_reviewer(
    user: Dict[str, Any] = Depends(get_current_user),
    x_organization_id: Optional[str] = Header(None, alias="X-Organization-Id"),
) -> Dict[str, Any]:
    """Dependency for the reviewer endpoints: the caller's active grant for the organisation in X-Organization-Id.

    Only a UUID selects the organisation. Anything else, and every reason the grant is not usable, is the same 403."""
    org_id = _uuid((x_organization_id or "").strip())
    if not org_id:
        raise denied()
    grant = execute_one(f"SELECT a.* FROM ({ACTIVE_SQL}) a WHERE a.org_id = %(org)s",
                        {"uid": str(user["id"]), "sid": _uuid(user.get("session_id")), "org": org_id})
    if not grant:
        raise denied()
    org = execute_one("SELECT * FROM organizations WHERE id = %s", (org_id,))
    if not org or status.is_starter(org):
        raise denied()
    ctx = {**grant, "org": org, "user": user, "session_id": _uuid(user.get("session_id"))}
    _note_session(ctx)
    return ctx


# ── Owner side: grant, revoke, list ───────────────────────────────────────


def _lock(conn, key: str) -> None:
    conn.execute(f"SET LOCAL lock_timeout = '{LOCK_WAIT_MS}ms'")
    conn.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", (key,))


# The purpose is held to the same wording rule as everything a reviewer writes, so it can never read as a result. The
# message says what to write instead (owners naturally reach for "compliance review").
PURPOSE_GUIDANCE = ("The purpose can't include '{word}' or other wording that reads as a result. Say what the review "
                    "is for, for example \"Annual NDPA readiness review\" or \"Review of our privacy notice and records\".")
GRANT_COLUMNS = "id, org_id, reviewer_email, purpose, granted_by, granted_at, expires_at, revoked_at, revoked_by"


def grant_access(org: Dict[str, Any], owner_id: str, email: str, days: int, purpose: str,
                 reviewer_type: str = "dpco_practitioner") -> Dict[str, Any]:
    """Grant (or replace) one reviewer's access in ONE transaction: the previous grant for the same person is
    revoked, the new one inserted and both audited, or nothing happens. A grant is never extended in place."""
    reviewer = normalise_email(email)
    if reviewer_type not in REVIEWER_TYPES:
        raise GrantError("Choose DPCO practitioner or Outsourced DPO.")
    if not MIN_DAYS <= int(days) <= MAX_DAYS:
        raise GrantError(f"Access can last from {MIN_DAYS} to {MAX_DAYS} days.")
    try:
        text = practitioner.clean_text(purpose, "Purpose", PURPOSE_MAX, required=True, guidance=PURPOSE_GUIDANCE)
    except practitioner.TextError as exc:
        raise GrantError(str(exc))
    org_id = str(org["id"])
    try:
        with database.get_db() as conn:
            with conn.transaction():
                _lock(conn, f"reviewer-grant:{org_id}:{reviewer}")
                if conn.execute(
                        "SELECT 1 FROM organization_members m JOIN profiles p ON p.id = m.user_id "
                        "WHERE m.org_id = %s AND lower(p.email) = %s", (org_id, reviewer)).fetchone():
                    raise GrantError("That person is already a member of this organisation. A reviewer is someone "
                                     "outside it; use a different address.")
                old = conn.execute(
                    "UPDATE compliance_reviewer_grants SET revoked_at = LEAST(clock_timestamp(), expires_at), "
                    "revoked_by = %s WHERE org_id = %s AND reviewer_email = %s AND revoked_at IS NULL "
                    "RETURNING id, expires_at, revoked_at", (owner_id, org_id, reviewer)).fetchall()
                row = conn.execute(
                    f"INSERT INTO compliance_reviewer_grants (org_id, reviewer_email, purpose, granted_by, granted_at, "
                    f"expires_at, reviewer_type) VALUES (%s, %s, %s, %s, now(), now() + make_interval(days => %s), %s) "
                    f"RETURNING {GRANT_COLUMNS}", (org_id, reviewer, text, owner_id, int(days), reviewer_type)).fetchone()
                for prior in old:
                    conn.execute(
                        "INSERT INTO audit_log (org_id, user_id, action, resource_type, resource_id, metadata) "
                        "VALUES (%s, %s, %s, 'reviewer_grant', %s, %s)",
                        (org_id, owner_id, ACTIONS["replaced"], str(prior["id"]),
                         Jsonb({"grant_id": str(prior["id"]), "replaced_by": str(row["id"])})))
                conn.execute(
                    "INSERT INTO audit_log (org_id, user_id, action, resource_type, resource_id, metadata) "
                    "VALUES (%s, %s, %s, 'reviewer_grant', %s, %s)",
                    (org_id, owner_id, ACTIONS["granted"], str(row["id"]),
                     Jsonb({"grant_id": str(row["id"]), "days": int(days), "expires_at": row["expires_at"].isoformat(),
                            "reviewer_type": reviewer_type, "replaced_grant_ids": [str(p["id"]) for p in old]})))
    except psycopg.errors.LockNotAvailable as exc:
        raise Busy("Another change to this reviewer's access is in progress.") from exc
    return row


def revoke(org_id: str, grant_id: str, actor_id: str) -> Dict[str, Any]:
    gid = _uuid(grant_id)
    if not gid:
        raise NotFound()
    try:
        with database.get_db() as conn:
            with conn.transaction():
                conn.execute(f"SET LOCAL lock_timeout = '{LOCK_WAIT_MS}ms'")
                row = conn.execute(
                    f"SELECT {GRANT_COLUMNS} FROM compliance_reviewer_grants WHERE id = %s AND org_id = %s FOR UPDATE",
                    (gid, str(org_id))).fetchone()
                if not row:
                    raise NotFound()
                ended = conn.execute("SELECT %s <= clock_timestamp() AS e", (row["expires_at"],)).fetchone()["e"]
                if row["revoked_at"] is not None or ended:
                    raise AlreadyEnded()
                row = conn.execute(
                    f"UPDATE compliance_reviewer_grants SET revoked_at = clock_timestamp(), revoked_by = %s "
                    f"WHERE id = %s AND org_id = %s AND revoked_at IS NULL RETURNING {GRANT_COLUMNS}",
                    (actor_id, gid, str(org_id))).fetchone()
                conn.execute(
                    "INSERT INTO audit_log (org_id, user_id, action, resource_type, resource_id, metadata) "
                    "VALUES (%s, %s, %s, 'reviewer_grant', %s, %s)",
                    (str(org_id), actor_id, ACTIONS["revoked"], gid, Jsonb({"grant_id": gid})))
    except psycopg.errors.LockNotAvailable as exc:
        raise Busy("The grant is being used right now. Try again in a moment.") from exc
    return row


def _iso(value: Optional[datetime]) -> Optional[str]:
    return value.astimezone(timezone.utc).isoformat() if value else None


def grant_status(row: Dict[str, Any], used: bool, now: datetime) -> str:
    """revoked / expired / pending (the reviewer has not opened it yet) / active (they have).

    pending-versus-active comes from the reviewer's own use, never from whether an account exists."""
    if row["revoked_at"] is not None and row["revoked_at"] < row["expires_at"]:
        return "revoked"
    if row["revoked_at"] is not None or row["expires_at"] <= now:
        return "expired"
    return "active" if used else "pending"


def days_left(expires_at: datetime, now: datetime) -> int:
    """Whole days until the grant ends, rounded up (0 once it has ended)."""
    seconds = (expires_at - now).total_seconds()
    return max(0, int(-(-seconds // 86400)))


def list_grants(org_id: str) -> List[Dict[str, Any]]:
    """Every grant of the organisation, newest first, for the owner's grant cards. Every key is always present (null
    when it does not apply), so a new grant reads the same whether or not the address has an account."""
    now = (execute_one("SELECT clock_timestamp() AS t") or {})["t"]
    rows = execute_query(
        f"SELECT {GRANT_COLUMNS}, g.reviewer_type, g.firm_name, g.licence_number, g.details_provided_at, "
        "g.licence_check_at, g.licence_check_withdrawn_at, "
        "(SELECT full_name FROM profiles WHERE id = g.granted_by) AS granted_by_name, "
        "(SELECT count(DISTINCT requirement_key) FROM compliance_practitioner_reviews r WHERE r.grant_id = g.id) AS reviewed, "
        "(SELECT count(DISTINCT requirement_key) FROM compliance_clause_verifications c WHERE c.grant_id = g.id) AS clause_checks, "
        "GREATEST((SELECT max(reviewed_at) FROM compliance_practitioner_reviews r WHERE r.grant_id = g.id), "
        "         (SELECT max(verified_at) FROM compliance_clause_verifications c WHERE c.grant_id = g.id), "
        "         g.details_provided_at) AS last_record_at "
        "FROM compliance_reviewer_grants g WHERE g.org_id = %s ORDER BY g.granted_at DESC, g.id LIMIT 200",
        (str(org_id),)) or []
    seen = {r["resource_id"]: r["at"] for r in execute_query(
        "SELECT resource_id, max(created_at) AS at FROM audit_log WHERE org_id = %s AND action = %s GROUP BY resource_id",
        (str(org_id), ACTIONS["session"])) or []}
    invited = {r["resource_id"]: r for r in execute_query(
        "SELECT resource_id, max(created_at) AS at, count(*) AS n FROM audit_log WHERE org_id = %s AND action = %s "
        "GROUP BY resource_id", (str(org_id), ACTIONS["invited"])) or []}
    out = []
    for r in rows:
        gid = str(r["id"])
        state = grant_status(r, gid in seen, now)
        live = state in ("pending", "active")
        last = max([t for t in (r.get("last_record_at"), seen.get(gid)) if t is not None], default=None)
        left = days_left(r["expires_at"], now) if live else 0
        details = practitioner.reviewer_details(r)
        out.append({
            "id": gid, "reviewer_email": r["reviewer_email"], "purpose": r["purpose"],
            "status": state, "granted_at": _iso(r["granted_at"]),
            "granted_by_name": r.get("granted_by_name"), "expires_at": _iso(r["expires_at"]),
            "revoked_at": _iso(r["revoked_at"]),
            "reviewer_type": r.get("reviewer_type"), "reviewer_type_label": REVIEWER_TYPES.get(r.get("reviewer_type") or ""),
            "firm_name": details["firm_name"] if details else None,
            "licence_number": details["licence_number"] if details else None,
            "details_provided_at": _iso(r.get("details_provided_at")),
            "details_label": details["label"] if details else None,
            "days_left": left, "expiring_soon": live and left <= EXPIRING_SOON_DAYS,
            "progress": {"reviewed": int(r.get("reviewed") or 0), "clause_checks": int(r.get("clause_checks") or 0)},
            "last_activity_at": _iso(last),
            "invitation": {"sent_count": int((invited.get(gid) or {}).get("n") or 0),
                           "last_sent_at": _iso((invited.get(gid) or {}).get("at"))},
        })
    return out


def activity(org_id: str, limit: int = 100) -> List[Dict[str, Any]]:
    """What reviewers did, newest first: practitioner reviews and clause verifications."""
    rows = execute_query(
        "SELECT * FROM ("
        " SELECT 'review' AS kind, id, requirement_key, reviewer_name, reviewed_at AS at, outcome, NULL::boolean AS verified,"
        "        comment AS text, grant_id FROM compliance_practitioner_reviews WHERE org_id = %(o)s"
        " UNION ALL"
        " SELECT 'clause', id, requirement_key, reviewer_name, verified_at, NULL, verified, note, grant_id"
        "   FROM compliance_clause_verifications WHERE org_id = %(o)s) u ORDER BY at DESC, id LIMIT %(n)s",
        {"o": str(org_id), "n": limit}) or []
    out = []
    for r in rows:
        req = register_requirement(r["requirement_key"])
        out.append({"kind": r["kind"], "id": str(r["id"]), "requirement_key": r["requirement_key"],
                    "requirement_title": req["title"] if req else r["requirement_key"],
                    "reviewer_name": r["reviewer_name"], "at": _iso(r["at"]), "grant_id": str(r["grant_id"]),
                    "outcome": r["outcome"], "outcome_label": practitioner.OUTCOMES.get(r["outcome"] or ""),
                    "verified": r["verified"], "text": r["text"]})
    return out


def audit_trail(org_id: str, limit: int = 100) -> List[Dict[str, Any]]:
    rows = execute_query(
        "SELECT a.action, a.created_at, a.metadata->>'grant_id' AS grant_id, a.metadata, a.user_id, p.full_name FROM audit_log a "
        "LEFT JOIN profiles p ON p.id = a.user_id WHERE a.org_id = %s AND a.action LIKE 'compliance.reviewer.%%' "
        "ORDER BY a.created_at DESC, a.id LIMIT %s", (str(org_id), limit)) or []
    return [{"action": r["action"], "at": _iso(r["created_at"]), "grant_id": r["grant_id"],
             "by": r.get("full_name"), "metadata": r["metadata"]} for r in rows]


# ── Reviewer side: what they may see and write ───────────────────────────


def _answer_values(org_id: str) -> Dict[str, Dict[str, Any]]:
    from backend.app.compliance import attestation_store
    return {k: {"value": (r["answer"] or {}).get("value"), "date": (r["answer"] or {}).get("date")}
            for k, r in attestation_store.current_rows(org_id).items()}


# What a reviewer receives is an ALLOW-LIST projection of the compliance view, not the view with things removed:
# a field added to the compliance API later reaches no reviewer until it is added here on purpose. Domains are
# numbered (no host names), findings are counted (no titles), and raw scan evidence details, evidence history,
# scan ids, the plan and free-text answers never appear.
REQUIREMENT_KEYS = ("key", "group", "title", "summary", "clause", "clause_verified", "clause_label", "clause_review",
                    "practitioner_review", "evidence_type_labels", "checks_performed", "not_checked", "freshness_days",
                    "remediation_hint", "status", "status_label", "reason", "reason_text", "source", "source_label")
SOURCE_KEYS = ("source", "source_label", "status", "status_label", "reason", "reason_text")
DOMAIN_KEYS = ("status", "status_label", "source", "source_label", "reason", "reason_text", "observed_at", "expires_at")
ANSWER_KEYS = ("question_key", "status", "status_label", "reason", "reason_text", "answered", "owner_name", "expires_at")


REVIEW_KEYS = ("outcome", "outcome_label", "reviewer_name", "reviewer_domain", "reviewed_at", "comment", "label")
CLAUSE_KEYS = ("verified", "reviewer_name", "reviewer_domain", "at", "note", "label")


def _nested(value: Optional[Dict[str, Any]], keys: tuple) -> Optional[Dict[str, Any]]:
    """The notes on file are allow-listed too: another reviewer's firm and licence number never reach a reviewer."""
    return {k: value.get(k) for k in keys if k in value} if value else value


def _project(view: Dict[str, Any], values: Dict[str, Dict[str, Any]], *, allow_cloud: bool = False) -> Dict[str, Any]:
    out = {k: view.get(k) for k in REQUIREMENT_KEYS if k in view}
    if "practitioner_review" in out:
        out["practitioner_review"] = _nested(out["practitioner_review"], REVIEW_KEYS)
    if "clause_review" in out:
        out["clause_review"] = _nested(out["clause_review"], CLAUSE_KEYS)
    out["sources"] = [{k: x.get(k) for k in SOURCE_KEYS} for x in view.get("sources") or []]
    out["answers"] = [{**{k: a.get(k) for k in ANSWER_KEYS}, **values.get(a["question_key"], {"value": None, "date": None})}
                      for a in view.get("answers") or []]
    out["domains"] = [{"domain": f"Domain {i}", "domain_id": str(i), **{k: d.get(k) for k in DOMAIN_KEYS}}
                      for i, d in enumerate(view.get("domains") or [], 1)]
    out["open_finding_count"] = len(view.get("findings") or []) + len(view.get("unlinked_finding_ids") or [])
    out["findings"] = []
    out["informational_findings"] = []
    if allow_cloud:
        cloud_checks = posture_observation.reviewer_project_checks(view.get("cloud_checks") or [])
        if cloud_checks:
            out["cloud_checks"] = cloud_checks
    return out


def overview(ctx: Dict[str, Any]) -> Dict[str, Any]:
    org = ctx["org"]
    data, eval_ctx = status._overview_with_ctx(org)
    values = _answer_values(str(org["id"]))
    plan_has_cloud = bool(PLANS.get(data.get("plan") or "", {}).get("cloud_security", False))
    groups = [{"key": g["key"], "title": g["title"], "locked": g["locked"], "counts": g["counts"],
               "requirement_count": g["requirement_count"],
               "requirements": [_project(v, values, allow_cloud=plan_has_cloud) for v in g["requirements"]]} for g in data["groups"]]
    posture_summary = posture_observation.reviewer_summary(eval_ctx.get("posture")) if plan_has_cloud else None
    out = {"disclaimer": data["disclaimer"], "note": data["note"], "register": data["register"],
           "readiness": data["readiness"], "groups": groups, "domain_count": len(data["domains"]),
           "organisation": {"id": str(org["id"]), "name": org["name"]},
           "grant": {"id": str(ctx["grant_id"]), "purpose": ctx["purpose"], "expires_at": _iso(ctx["expires_at"]),
                     **grant_profile(ctx)},
           "progress": progress(ctx)}
    if posture_summary is not None:
        out["internal_posture"] = posture_summary
    return out


def grant_profile(ctx: Dict[str, Any]) -> Dict[str, Any]:
    """The reviewer's own grant: its type and the details they gave (their own, so shown back to them as stored)."""
    kind = ctx.get("reviewer_type")
    return {"reviewer_type": kind, "reviewer_type_label": REVIEWER_TYPES.get(kind or ""),
            "licence_number_asked": kind == "dpco_practitioner",
            "details": ({"firm_name": ctx["firm_name"], "licence_number": ctx.get("licence_number"),
                         "provided_at": _iso(ctx.get("details_provided_at")),
                         "label": practitioner.licence_label(ctx)} if ctx.get("firm_name") else None),
            "details_required": not ctx.get("firm_name")}


def progress(ctx: Dict[str, Any]) -> Dict[str, Any]:
    """What this grant has recorded so far: the requirements reviewed and the clause references looked at."""
    row = execute_one(
        "SELECT (SELECT coalesce(array_agg(DISTINCT requirement_key ORDER BY requirement_key), '{}') "
        "          FROM compliance_practitioner_reviews WHERE org_id = %(o)s AND grant_id = %(g)s) AS reviewed, "
        "       (SELECT coalesce(array_agg(DISTINCT requirement_key ORDER BY requirement_key), '{}') "
        "          FROM compliance_clause_verifications WHERE org_id = %(o)s AND grant_id = %(g)s) AS clauses",
        {"o": str(ctx["org_id"]), "g": str(ctx["grant_id"])}) or {}
    return {"reviewed_keys": list(row.get("reviewed") or []), "clause_keys": list(row.get("clauses") or [])}


def requirement_detail(ctx: Dict[str, Any], key: str) -> Optional[Dict[str, Any]]:
    detail = status.requirement_detail(ctx["org"], key[:120])
    if detail is None or detail.get("locked"):
        return None
    allow_cloud = status.has_cloud_security(ctx["org"])
    return {
        **_project(detail, _answer_values(str(ctx["org"]["id"])), allow_cloud=allow_cloud),
        "locked": False,
        "disclaimer": detail["disclaimer"],
    }


def _display_name(ctx: Dict[str, Any]) -> str:
    """The name written beside a review, as the account has it at that moment. It appears in packs under Cyphward's
    name, and anyone may type any name at sign-up, so a name that states a conclusion is replaced, never copied."""
    raw = ((ctx.get("full_name") or "").strip() or ctx["email"].split("@")[0])[:200]
    try:
        return practitioner.clean_text(raw, "Name", 200, required=True) or "Reviewer"
    except practitioner.TextError:
        return "Reviewer (name withheld)"


KEY = re.compile(r"^[A-Za-z0-9._:-]{8,80}$")


def _same_request(row: Dict[str, Any], grant_id: str, key: str, columns: str, values: tuple) -> None:
    names = [c.strip() for c in columns.split(",")]
    if (str(row["grant_id"]) != grant_id or row["requirement_key"] != key
            or any(row[n] != v for n, v in zip(names, values))):
        raise GrantError("That request_key was already used for a different request.")


def _check_key(key: str, request_key: Optional[str]) -> None:
    if register_requirement(key) is None:
        raise NotFound()
    if request_key is not None and not KEY.match(request_key):
        raise GrantError("request_key must be 8-80 letters, digits or . _ : -")


def _hold_grant_and_session(conn, ctx: Dict[str, Any], for_update: bool = False) -> None:
    """Inside the caller's transaction: a lock on the live grant (FOR UPDATE when the caller will update the grant row
    so concurrent calls never deadlock upgrading FOR SHARE -> FOR UPDATE; FOR SHARE otherwise so a concurrent
    revocation waits) and a SHARE lock on the live session (a takeover that revokes it waits until this transaction
    ends). Either one missing is NoAccess."""
    conn.execute(f"SET LOCAL lock_timeout = '{LOCK_WAIT_MS}ms'")
    lock = "FOR UPDATE" if for_update else "FOR SHARE"
    live = conn.execute(
        f"SELECT 1 FROM compliance_reviewer_grants WHERE id = %s AND org_id = %s AND revoked_at IS NULL "
        f"AND expires_at > clock_timestamp() {lock}", (str(ctx["grant_id"]), str(ctx["org_id"]))).fetchone()
    session = conn.execute(
        "SELECT 1 FROM auth_sessions WHERE id = %s AND user_id = %s AND revoked_at IS NULL "
        "AND expires_at > clock_timestamp() FOR SHARE", (ctx.get("session_id"), str(ctx["user_id"]))).fetchone()
    if not live or not session:
        raise NoAccess()


def _prior(conn, table: str, org_id: str, request_key: Optional[str]) -> Optional[Dict[str, Any]]:
    if not request_key:
        return None
    return conn.execute(f"SELECT * FROM {table} WHERE org_id = %s AND request_key = %s", (org_id, request_key)).fetchone()


def _insert(conn, ctx: Dict[str, Any], table: str, columns: str, values: tuple, action: str, resource_type: str,
            meta: Dict[str, Any], key: str, request_key: Optional[str]) -> Dict[str, Any]:
    """Insert one record and its audit row in the caller's transaction (after _hold_grant_and_session). The table's own
    trigger re-checks the grant and the writer as the last line. A retry with the same request key returns the record
    already written and writes and audits nothing again."""
    org_id, grant_id, user_id = str(ctx["org_id"]), str(ctx["grant_id"]), str(ctx["user_id"])
    domain = (ctx["email"].rsplit("@", 1)[-1].lower() or "unknown")[:253]
    again = _prior(conn, table, org_id, request_key)
    if again:
        _same_request(again, grant_id, key, columns, values)
        return again
    placeholders = ", ".join(["%s"] * (len(values) + 7))
    row = conn.execute(
        f"INSERT INTO {table} (org_id, requirement_key, grant_id, reviewer_user_id, reviewer_name, "
        f"reviewer_domain, request_key, {columns}) VALUES ({placeholders}) "
        f"ON CONFLICT (org_id, request_key) WHERE request_key IS NOT NULL DO NOTHING RETURNING *",
        (org_id, key, grant_id, user_id, _display_name(ctx), domain, request_key) + values).fetchone()
    if row is None:  # a concurrent request with the same key won: return its record, write nothing
        again = _prior(conn, table, org_id, request_key)
        _same_request(again, grant_id, key, columns, values)
        return again
    conn.execute(
        "INSERT INTO audit_log (org_id, user_id, action, resource_type, resource_id, metadata) "
        "VALUES (%s, %s, %s, %s, %s, %s)",
        (org_id, user_id, action, resource_type, str(row["id"]),
         Jsonb({"grant_id": grant_id, "requirement_key": key, **meta})))
    return row


def _in_transaction(work):
    """Run work(conn) in one transaction, mapping a lock wait to Busy and a trigger refusal to NoAccess."""
    try:
        with database.get_db() as conn:
            with conn.transaction():
                return work(conn)
    except psycopg.errors.LockNotAvailable as exc:
        raise Busy("The grant is being changed right now. Try again in a moment.") from exc
    except psycopg.errors.CheckViolation as exc:
        raise NoAccess() from exc


def _write(ctx: Dict[str, Any], table: str, columns: str, values: tuple, action: str, resource_type: str,
           meta: Dict[str, Any], key: str, request_key: Optional[str]) -> Dict[str, Any]:
    """One record under the grant and session locks, audited in the same transaction."""
    _check_key(key, request_key)

    def work(conn):
        _hold_grant_and_session(conn, ctx)
        return _insert(conn, ctx, table, columns, values, action, resource_type, meta, key, request_key)

    return _in_transaction(work)


REVIEW_TABLE, CLAUSE_TABLE = "compliance_practitioner_reviews", "compliance_clause_verifications"


def _review_args(outcome: str, text: Optional[str], extra: Optional[Dict[str, Any]] = None):
    return (REVIEW_TABLE, "outcome, comment", (outcome, text), ACTIONS["review"], "practitioner_review",
            {"outcome": outcome, "has_comment": text is not None, **(extra or {})})


def _clause_args(verified: bool, text: Optional[str], extra: Optional[Dict[str, Any]] = None):
    return (CLAUSE_TABLE, "verified, note", (bool(verified), text), ACTIONS["clause"], "clause_verification",
            {"verified": bool(verified), "has_note": text is not None, **(extra or {})})


def record_review(ctx: Dict[str, Any], key: str, outcome: str, comment: Optional[str],
                  request_key: Optional[str] = None) -> Dict[str, Any]:
    if outcome not in practitioner.OUTCOMES:
        raise GrantError("Choose one of the listed outcomes.")
    text = practitioner.clean_text(comment, "Comment")
    row = _write(ctx, *_review_args(outcome, text), key, request_key)
    return practitioner.review_view(row)


def record_clause(ctx: Dict[str, Any], key: str, verified: bool, note: Optional[str],
                  request_key: Optional[str] = None) -> Dict[str, Any]:
    text = practitioner.clean_text(note, "Note")
    row = _write(ctx, *_clause_args(verified, text), key, request_key)
    return practitioner.clause_view(row)


SAME_KEY_DIFFERENT = "That request_key was already used for a different request."


def record_combined(ctx: Dict[str, Any], key: str, outcome: str, comment: Optional[str],
                    clause_verified: Optional[bool], request_key: Optional[str] = None) -> Dict[str, Any]:
    """The workspace's one action: the review and, when chosen, the clause reference check, in ONE transaction (both
    records and both audit rows, or nothing), under the same grant and session locks as a single write. Both tables
    stay append-only. The same request key is used in both tables (each has its own unique index), so a retry returns
    what was written; a retry that differs in any part, including adding or dropping the clause check, is refused."""
    if outcome not in practitioner.OUTCOMES:
        raise GrantError("Choose one of the listed outcomes.")
    text = practitioner.clean_text(comment, "Comment")
    if outcome == "reviewed_with_comments" and text is None:
        raise GrantError("Add a comment, or choose Reviewed.")
    _check_key(key, request_key)
    extra = {"combined": True}
    review_args = _review_args(outcome, text, extra)
    clause_args = _clause_args(bool(clause_verified), None, extra) if clause_verified is not None else None
    org_id, grant_id = str(ctx["org_id"]), str(ctx["grant_id"])

    def work(conn):
        _hold_grant_and_session(conn, ctx)
        if request_key:
            _lock(conn, f"reviewer-record:{org_id}:{request_key}")
        old_review = _prior(conn, REVIEW_TABLE, org_id, request_key)
        old_clause = _prior(conn, CLAUSE_TABLE, org_id, request_key)
        if old_review or old_clause:
            if not old_review or (old_clause is None) != (clause_args is None):
                raise GrantError(SAME_KEY_DIFFERENT)
        review = _insert(conn, ctx, *review_args, key, request_key)
        clause = _insert(conn, ctx, *clause_args, key, request_key) if clause_args else None
        if clause is None and request_key and _prior(conn, CLAUSE_TABLE, org_id, request_key):
            raise GrantError(SAME_KEY_DIFFERENT)  # a concurrent twin with a clause part won the key
        return review, clause

    review, clause = _in_transaction(work)
    if str(review["grant_id"]) != grant_id:
        raise GrantError(SAME_KEY_DIFFERENT)
    return {"practitioner_review": practitioner.review_view(review),
            "clause_review": practitioner.clause_view(clause) if clause else None}


# ── Reviewer details (first visit to a grant) ─────────────────────────────


def clean_details(reviewer_type: Optional[str], firm_name: Optional[str], licence_number: Optional[str]):
    """Firm name: 2-120 characters, letters, digits, spaces and & . , ' ( ) / + -. Licence number (DPCO practitioner
    only, required): 3-40 letters, digits, spaces and / . -, starting with a letter or digit. No format is enforced
    because the official one cannot be confirmed. Both are screened for conclusions: they print under Cyphward's name."""
    firm = " ".join((firm_name or "").split())
    if not 2 <= len(firm) <= FIRM_MAX or not FIRM_CHARS.match(firm):
        raise GrantError(f"Enter your firm's name: 2 to {FIRM_MAX} letters, digits, spaces or & . , ' ( ) / + -.")
    try:
        practitioner.clean_text(firm, "Firm name", FIRM_MAX, required=True)
    except practitioner.TextError:
        raise GrantError("Enter the firm's name only, without words about the outcome of a review.")
    licence = " ".join((licence_number or "").split()) or None
    if reviewer_type == "dpco_practitioner":
        if not licence or not LICENCE_CHARS.match(licence):
            raise GrantError(f"Enter your NDPC licence number: 3 to {LICENCE_MAX} letters, digits, spaces, / . or -.")
        if practitioner.violation(licence):
            raise GrantError("Enter the licence number only.")
    elif licence:
        raise GrantError("A licence number is asked for only when the reviewer type is DPCO practitioner.")
    return firm, licence


def set_details(ctx: Dict[str, Any], firm_name: Optional[str], licence_number: Optional[str]) -> Dict[str, Any]:
    """The reviewer's own details on their own active grant (the grant comes from require_reviewer: their verified
    email, a live session, not a member). The first time is audited as provided, each change as updated, with the
    values before and after; giving the same values again changes and audits nothing. Every change moves
    details_provided_at forward, so a licence check made for earlier details stops counting."""
    firm, licence = clean_details(ctx.get("reviewer_type"), firm_name, licence_number)
    org_id, grant_id, user_id = str(ctx["org_id"]), str(ctx["grant_id"]), str(ctx["user_id"])

    def work(conn):
        _hold_grant_and_session(conn, ctx, for_update=True)
        current = conn.execute(
            "SELECT reviewer_type, firm_name, licence_number, details_provided_at, licence_check_at, "
            "licence_check_withdrawn_at FROM compliance_reviewer_grants "
            "WHERE id = %s AND org_id = %s", (grant_id, org_id)).fetchone()
        if current["firm_name"] == firm and current["licence_number"] == licence:
            return False, current
        conn.execute("SELECT set_config('cyphward.reviewer_user_id', %s, true)", (user_id,))
        updated = conn.execute(
            "UPDATE compliance_reviewer_grants SET firm_name = %s, licence_number = %s, "
            "details_provided_at = GREATEST(clock_timestamp(), coalesce(details_provided_at, '-infinity') "
            "                               + interval '1 microsecond', coalesce(licence_check_at, '-infinity') "
            "                               + interval '1 microsecond') "
            "WHERE id = %s AND org_id = %s "
            "RETURNING reviewer_type, firm_name, licence_number, details_provided_at, licence_check_at, "
            "licence_check_withdrawn_at", (firm, licence, grant_id, org_id)).fetchone()
        first = current["firm_name"] is None
        conn.execute(
            "INSERT INTO audit_log (org_id, user_id, action, resource_type, resource_id, metadata) "
            "VALUES (%s, %s, %s, 'reviewer_grant', %s, %s)",
            (org_id, user_id, ACTIONS["details" if first else "details_edit"], grant_id,
             Jsonb({"grant_id": grant_id, "firm_name": firm, "licence_number": licence,
                    **({} if first else {"previous": {"firm_name": current["firm_name"],
                                                      "licence_number": current["licence_number"]}})})))
        return True, updated

    changed, row = _in_transaction(work)
    return {"changed": changed, "details": {"firm_name": row["firm_name"], "licence_number": row["licence_number"],
                                            "provided_at": _iso(row["details_provided_at"]),
                                            "label": practitioner.licence_label(row)}}


# ── Public invitation page (/reviews/accept) ──────────────────────────────


def invitation(grant_id: str) -> Optional[Dict[str, Any]]:
    """What a signed-out visitor holding the emailed link may see: the organisation's name, the reviewer type and
    the end date of an active grant. Nothing else (no email address, no purpose, no evidence). None, for every other
    case alike: unknown, revoked, expired, a deleted organisation, or one no longer on the Growth plan."""
    gid = _uuid(grant_id)
    if not gid:
        return None
    row = execute_one(
        "SELECT g.reviewer_type, g.expires_at, o.id AS org_id, o.name AS org_name FROM compliance_reviewer_grants g "
        "JOIN organizations o ON o.id = g.org_id WHERE g.id = %s AND g.revoked_at IS NULL "
        "AND g.expires_at > clock_timestamp() AND NOT EXISTS (SELECT 1 FROM organization_suspensions os "
        "WHERE os.org_id = g.org_id AND os.status = 'deleted')", (gid,))
    if not row:
        return None
    org = execute_one("SELECT * FROM organizations WHERE id = %s", (row["org_id"],))
    if not org or status.is_starter(org):
        return None
    return {"organisation_name": row["org_name"], "reviewer_type": row["reviewer_type"],
            "reviewer_type_label": REVIEWER_TYPES.get(row["reviewer_type"] or ""),
            "expires_at": _iso(row["expires_at"])}
