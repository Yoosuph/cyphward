"""DPCO reviewer access API (packet C6).

Owner endpoints (/api/v1/compliance/reviewer-grants): only an organisation OWNER grants, lists and revokes.
Granting is Growth plan only; listing and revoking work on any plan so an organisation that downgraded can
still see and end access. Reviewer endpoints (/api/v1/compliance/reviewer/...): the signed-in account's own
active grant for the organisation in X-Organization-Id, checked on every request (see compliance/reviewer.py).
A reviewer is not a member: none of the member endpoints accept them.

Reviewer experience: the grant carries a reviewer type and sends an invitation email (after commit); the owner may
re-send it (rate limited). A signed-out visitor holding the emailed link sees only the organisation's name, the type
and the end date (GET /invitations/{grant_id}). The reviewer gives their firm name and licence number once per grant
(PUT /details, edits audited) and saves a review with the clause reference check in one request (POST .../record).
"""
import hashlib
from typing import Any, Dict, Literal, Optional

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from backend.app.compliance import reviewer, reviewer_invite, status
from backend.app.compliance.practitioner import TextError
from backend.app.core.auth import get_current_user, require_owner
from backend.app.core.suspension import ensure_active, require_active_owner, suspension_gate
from backend.app.core.database import execute_one
from backend.app.core.rate_limit import check_rate_limit

owner_router = APIRouter(prefix="/api/v1/compliance/reviewer-grants", tags=["Reviewer access (owner)"])
router = APIRouter(prefix="/api/v1/compliance/reviewer", tags=["Reviewer access (reviewer)"])
GROWTH_DETAIL = "Reviewer access is part of the Growth plan."
NOTE = ("A practitioner review is the practitioner's own note about a clause reference or a requirement. It does not "
        "change any status and is not a statement about the organisation's obligations.")


def _busy(exc: Exception) -> HTTPException:
    return HTTPException(status_code=503, detail=str(exc), headers={"Retry-After": "3"})


class GrantIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    email: str = Field(min_length=3, max_length=254)
    days: int = Field(default=reviewer.DEFAULT_DAYS, ge=reviewer.MIN_DAYS, le=reviewer.MAX_DAYS)
    purpose: str = Field(min_length=1, max_length=reviewer.PURPOSE_MAX)
    # The owner's form always sends it. Absent (an older client) means a DPCO practitioner, the only kind there was.
    reviewer_type: Literal["dpco_practitioner", "outsourced_dpo"] = "dpco_practitioner"


class DetailsIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    firm_name: str = Field(min_length=1, max_length=reviewer.FIRM_MAX + 40)
    licence_number: Optional[str] = Field(default=None, max_length=reviewer.LICENCE_MAX + 20)


class ClauseChoice(BaseModel):
    model_config = ConfigDict(extra="forbid")

    verified: bool


class CombinedIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    outcome: Literal["reviewed", "reviewed_with_comments"]
    comment: Optional[str] = Field(default=None, max_length=500)
    clause: Optional[ClauseChoice] = None
    request_key: Optional[str] = Field(default=None, max_length=80)


class ReviewIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    outcome: Literal["reviewed", "reviewed_with_comments"]
    comment: Optional[str] = Field(default=None, max_length=500)
    request_key: Optional[str] = Field(default=None, max_length=80)


class ClauseIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    verified: bool
    note: Optional[str] = Field(default=None, max_length=500)
    request_key: Optional[str] = Field(default=None, max_length=80)


# ── Owner ─────────────────────────────────────────────────────────────────


@owner_router.get("")
def list_grants(org: Dict[str, Any] = Depends(require_owner)) -> Dict[str, Any]:
    org_id = str(org["id"])
    return {"grants": reviewer.list_grants(org_id), "activity": reviewer.activity(org_id),
            "audit": reviewer.audit_trail(org_id), "note": NOTE,
            "limits": {"min_days": reviewer.MIN_DAYS, "default_days": reviewer.DEFAULT_DAYS,
                       "max_days": reviewer.MAX_DAYS, "purpose_max": reviewer.PURPOSE_MAX},
            "can_grant": not status.is_starter(org)}


@owner_router.post("", status_code=201)
def grant(body: GrantIn, background: BackgroundTasks, org: Dict[str, Any] = Depends(require_active_owner)) -> Dict[str, Any]:
    if status.is_starter(org):
        raise HTTPException(status_code=403, detail=GROWTH_DETAIL)
    org_id = str(org["id"])
    check_rate_limit(f"reviewer-grant:{org_id}", 20, 3600)
    check_rate_limit(f"reviewer-grant-user:{org['current_user_id']}", 30, 3600)
    try:
        row = reviewer.grant_access(org, str(org["current_user_id"]), body.email, body.days, body.purpose,
                                    body.reviewer_type)
    except reviewer.GrantError as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    except reviewer.Busy as exc:
        raise _busy(exc)
    # The invitation goes out once the grant has committed (a background task runs after the response).
    background.add_task(reviewer_invite.send, str(row["id"]), str(org["current_user_id"]), False)
    # Whether the address already has an account is not revealed: a new grant always reads "pending".
    mine = next(g for g in reviewer.list_grants(org_id) if g["id"] == str(row["id"]))
    return {"grant": {**mine, "status": "pending"}}


RESEND_PER_GRANT, RESEND_PER_ORG = 3, 20


@owner_router.post("/{grant_id}/resend", status_code=202)
def resend(grant_id: str, background: BackgroundTasks,
           org: Dict[str, Any] = Depends(require_active_owner)) -> Dict[str, Any]:
    """Send the invitation again for an active grant (an owner whose reviewer lost the email). Same email, same
    link; nothing about the grant changes. At most 3 per grant per day and 20 per organisation per hour."""
    if status.is_starter(org):
        raise HTTPException(status_code=403, detail=GROWTH_DETAIL)
    gid = reviewer._uuid(grant_id)
    row = gid and execute_one(
        "SELECT id, revoked_at, expires_at <= clock_timestamp() AS ended FROM compliance_reviewer_grants "
        "WHERE id = %s AND org_id = %s", (gid, str(org["id"])))
    if not row:
        raise HTTPException(status_code=404, detail="Grant not found.")
    if row["revoked_at"] is not None or row["ended"]:
        raise HTTPException(status_code=409, detail="That access has already ended.")
    check_rate_limit(f"reviewer-invite-resend:{gid}", RESEND_PER_GRANT, 86400)
    check_rate_limit(f"reviewer-invite-resend-org:{org['id']}", RESEND_PER_ORG, 3600)
    background.add_task(reviewer_invite.send, gid, str(org["current_user_id"]), True)
    return {"queued": True}


@owner_router.post("/{grant_id}/revoke")
def revoke(grant_id: str, org: Dict[str, Any] = Depends(require_owner)) -> Dict[str, Any]:
    # Allowed while suspended: revoking outside access only reduces it (founder decision). Granting stays refused.
    try:
        reviewer.revoke(str(org["id"]), grant_id, str(org["current_user_id"]))
    except reviewer.NotFound:
        raise HTTPException(status_code=404, detail="Grant not found.")
    except reviewer.AlreadyEnded:
        raise HTTPException(status_code=409, detail="That access has already ended.")
    except reviewer.Busy as exc:
        raise _busy(exc)
    return {"revoked": True}


# ── Reviewer ──────────────────────────────────────────────────────────────


@router.get("/grants")
def my_grants(user: Dict[str, Any] = Depends(get_current_user)) -> Dict[str, Any]:
    """The organisations this account may review right now (no organisation header: it picks one)."""
    out = []
    for g in reviewer.active_grants(str(user["id"]), user.get("session_id")):
        full = execute_one("SELECT * FROM organizations WHERE id = %s", (g["org_id"],))
        if full and not status.is_starter(full):
            out.append({"org_id": str(g["org_id"]), "org_name": g["org_name"], "purpose": g["purpose"],
                        "expires_at": g["expires_at"].isoformat(), "grant_id": str(g["grant_id"]),
                        "reviewer_type": g.get("reviewer_type"),
                        "reviewer_type_label": reviewer.REVIEWER_TYPES.get(g.get("reviewer_type") or ""),
                        "days_left": int(g.get("days_left") or 0),
                        "details_required": not g.get("firm_name")})
    return {"grants": out, "note": NOTE}


INVITATION_GONE = "This invitation is not available. It may have ended or been withdrawn."


def _invitation_ip_bucket(request: Request) -> str:
    """Rightmost proxy-added X-Forwarded-For hop (client-supplied leftmost hops cannot bypass the limit), hashed to a
    bounded bucket key."""
    joined = ",".join(request.headers.getlist("x-forwarded-for"))
    hops = [hop.strip() for hop in joined.split(",") if hop.strip()]
    addr = hops[-1] if hops else (request.client.host if request.client else "unknown")
    return f"reviewer-invitation-view:{hashlib.sha256(addr.encode('utf-8')).hexdigest()[:24]}"


@router.get("/invitations/{grant_id}")
def invitation(grant_id: str, request: Request) -> Dict[str, Any]:
    """Public (the emailed link): the organisation's name, the reviewer type and the end date of an active grant.
    Every other case is the same 404. Rate limited per address and globally; no audit row (it names nothing new)."""
    check_rate_limit(_invitation_ip_bucket(request), 60, 3600)
    check_rate_limit("reviewer-invitation-view:global", 600, 3600)
    found = reviewer.invitation(grant_id[:64])
    if not found:
        raise HTTPException(status_code=404, detail=INVITATION_GONE)
    return {"invitation": found, "note": NOTE}


@router.get("/overview")
def overview(ctx: Dict[str, Any] = Depends(reviewer.require_reviewer)) -> Dict[str, Any]:
    return {**reviewer.overview(ctx), "reviewer_note": NOTE}


@router.get("/requirements/{key}")
def requirement(key: str, ctx: Dict[str, Any] = Depends(reviewer.require_reviewer)) -> Dict[str, Any]:
    detail = reviewer.requirement_detail(ctx, key)
    if detail is None:
        raise HTTPException(status_code=404, detail="Requirement not found.")
    return detail


def _write(ctx: Dict[str, Any], call) -> Dict[str, Any]:
    check_rate_limit(f"reviewer-write:{ctx['grant_id']}", 120, 3600)
    try:
        return call()
    except TextError as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    except reviewer.GrantError as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    except reviewer.NotFound:
        raise HTTPException(status_code=404, detail="Requirement not found.")
    except reviewer.NoAccess:
        raise reviewer.denied()
    except reviewer.Busy as exc:
        raise _busy(exc)


@suspension_gate
def require_active_reviewer(ctx: Dict[str, Any] = Depends(reviewer.require_reviewer)) -> Dict[str, Any]:
    """A reviewer's writes land in the granting organisation's compliance records, so they pause while it is
    suspended (core/suspension.py). Reading through the grant keeps working."""
    ensure_active(ctx["org"]["id"])
    return ctx


@router.post("/requirements/{key}/review", status_code=201)
def record_review(key: str, body: ReviewIn, ctx: Dict[str, Any] = Depends(require_active_reviewer)) -> Dict[str, Any]:
    return {"practitioner_review": _write(ctx, lambda: reviewer.record_review(ctx, key[:120], body.outcome, body.comment, body.request_key))}


@router.post("/requirements/{key}/clause-reference", status_code=201)
def record_clause(key: str, body: ClauseIn, ctx: Dict[str, Any] = Depends(require_active_reviewer)) -> Dict[str, Any]:
    return {"clause_review": _write(ctx, lambda: reviewer.record_clause(ctx, key[:120], body.verified, body.note, body.request_key))}


@router.post("/requirements/{key}/record", status_code=201)
def record_combined(key: str, body: CombinedIn, ctx: Dict[str, Any] = Depends(require_active_reviewer)) -> Dict[str, Any]:
    """The workspace's Save: the review and, when chosen, the clause reference check, in one transaction."""
    clause = body.clause.verified if body.clause is not None else None
    return _write(ctx, lambda: reviewer.record_combined(ctx, key[:120], body.outcome, body.comment, clause, body.request_key))


@router.put("/details")
def set_details(body: DetailsIn, ctx: Dict[str, Any] = Depends(require_active_reviewer)) -> Dict[str, Any]:
    """The reviewer's firm name and, for a DPCO practitioner, NDPC licence number, on their own grant (the one for the
    organisation in X-Organization-Id). Stored as given and always shown as given; Cyphward does not check them here."""
    check_rate_limit(f"reviewer-details:{ctx['grant_id']}", 20, 3600)
    return _write(ctx, lambda: reviewer.set_details(ctx, body.firm_name, body.licence_number))
