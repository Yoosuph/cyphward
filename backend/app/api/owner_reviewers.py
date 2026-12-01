"""Owner console: reviewer grants and licence checks (reviewer experience).

GET  /api/v1/owner/reviewer-grants                                   every grant with the reviewer's details as given
                                                                     and its licence check state, with filters
                                                                     (owner session; owner audit row before the read)
POST /api/v1/owner/reviewer-grants/{grant_id}/licence-check          record "checked against the NDPC published DPCO list"
POST /api/v1/owner/reviewer-grants/{grant_id}/licence-check/withdraw withdraw it

Both actions need the owner session and the console Origin (`require_owner_mutation`), the licence number typed
again, and a note or reason; each runs in one transaction with its owner_audit row (owner_actions._run). See
compliance/reviewer_licence.py.
"""
from typing import Any, Dict

from fastapi import APIRouter, Depends, Query, Request
from pydantic import BaseModel, Field

from backend.app.api.owner_actions import Reason, _run, _uuid
from backend.app.api.owner_views import _filters_meta, _like, _view
from backend.app.compliance import reviewer_licence as licence
from backend.app.core import owner as owner_mod
from backend.app.core import owner_reads as reads

router = APIRouter(prefix="/api/v1/owner", tags=["Owner console: reviewer grants"])


class CheckBody(BaseModel):
    confirm_licence_number: str = Field(min_length=1, max_length=40)
    note: str = Field(min_length=licence.NOTE_MIN, max_length=licence.NOTE_MAX)


class WithdrawBody(BaseModel):
    confirm_licence_number: str = Field(min_length=1, max_length=40)
    reason: Reason


@router.get("/reviewer-grants")
def reviewer_grants(request: Request, q: str = Query("", max_length=100), type: str = Query("", max_length=40),
                    check: str = Query("", max_length=40), status: str = Query("", max_length=20),
                    offset: int = Query(0, ge=0, le=100000), limit: int = Query(50, ge=1, le=200),
                    owner: Dict[str, Any] = Depends(owner_mod.require_owner)) -> Dict[str, Any]:
    capped = reads.page_size(limit)
    _view(request, owner, "reviewer_grants", metadata=_filters_meta({"q": q, "type": type, "check": check, "status": status}))
    sql, params = licence.list_query(_like(q) if q.strip() else "", type, check, status, offset, capped)
    (rows,) = reads.bounded_read([(sql, params)])
    return {"items": licence.rows_to_items(rows), "total": int(rows[0]["total"]) if rows else 0,
            "offset": offset, "limit": capped,
            "check_states": [{"key": k, "label": licence.CHECK_LABELS[k]} for k in licence.CHECK_STATES]}


@router.post("/reviewer-grants/{grant_id}/licence-check")
def record_licence_check(grant_id: str, body: CheckBody, request: Request,
                         owner: Dict[str, Any] = Depends(owner_mod.require_owner_mutation)) -> Dict[str, Any]:
    grant_id = _uuid(grant_id)
    note = licence.clean_note(body.note)
    return _run(request, owner, "owner.action.reviewer_licence_check", "reviewer_grant", grant_id, note,
                licence.record_work(grant_id, owner, body.confirm_licence_number, note))


@router.post("/reviewer-grants/{grant_id}/licence-check/withdraw")
def withdraw_licence_check(grant_id: str, body: WithdrawBody, request: Request,
                           owner: Dict[str, Any] = Depends(owner_mod.require_owner_mutation)) -> Dict[str, Any]:
    grant_id = _uuid(grant_id)
    return _run(request, owner, "owner.action.reviewer_licence_check_withdrawn", "reviewer_grant", grant_id, body.reason,
                licence.withdraw_work(grant_id, owner, body.confirm_licence_number))
