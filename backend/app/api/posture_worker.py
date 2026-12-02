"""Outbound-only worker protocol for the isolated Internal Posture collector.

Mirrors browser_worker.py:
- Answers 503 until INTERNAL_POSTURE_ENABLED is on and POSTURE_WORKER_API_KEY is set.
- Uses its own key (distinct from SCANNER_API_KEY and BROWSER_WORKER_API_KEY) and
  requires the `internal_posture` capability + X-Posture-Protocol: 1 header.
- Claim tokens are stored only as SHA-256 hashes; every state transition fences on
  worker identity, claim_generation, claim_token hash, and database lease expiry.
- Sealed customer secrets (`cw-seal-v1:...`) pass through as opaque ciphertext:
  the API never decrypts them; only the isolated worker holds POSTURE_SEAL_PRIVATE_KEYS.
"""
import secrets
import time
from typing import Annotated, Optional
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool

from backend.app.core import config
from backend.app.core.execution_fence import ClaimLost
from backend.app.posture import contracts, store

router = APIRouter(prefix="/api/v1/posture-worker", tags=["Posture Worker"])
_TIMESTAMP_SKEW_SECONDS = 300


def require_posture_worker(
    authorization: Annotated[Optional[str], Header()] = None,
    x_scanner_id: Annotated[Optional[str], Header(alias="X-Scanner-Id")] = None,
    x_timestamp: Annotated[Optional[str], Header(alias="X-Timestamp")] = None,
    x_posture_protocol: Annotated[Optional[str], Header(alias="X-Posture-Protocol")] = None,
    x_capabilities: Annotated[Optional[str], Header(alias=contracts.CAPABILITIES_HEADER)] = None,
) -> str:
    key = config.POSTURE_WORKER_API_KEY
    if not config.INTERNAL_POSTURE_ENABLED or not key:
        raise HTTPException(503, "Posture worker interface disabled.")
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(401, "Missing bearer token")
    token = authorization.split(" ", 1)[1].strip()
    if not secrets.compare_digest(token.encode(), key.encode()):
        raise HTTPException(401, "Invalid posture worker credentials")
    worker = (x_scanner_id or "").strip()
    if not worker or len(worker) > 64:
        raise HTTPException(400, "Valid X-Scanner-Id header required")
    if worker == "core-recovery" or worker.startswith("local:"):
        raise HTTPException(400, "Reserved worker identity")
    try:
        ts = int(x_timestamp or "")
    except ValueError:
        raise HTTPException(400, "X-Timestamp header (unix seconds) required")
    if abs(int(time.time()) - ts) > _TIMESTAMP_SKEW_SECONDS:
        raise HTTPException(401, "Timestamp outside allowed window")
    if x_posture_protocol != str(contracts.POSTURE_PROTOCOL_VERSION):
        raise HTTPException(426, "Posture protocol v1 is required.")
    if config.POSTURE_WORKER_IDS and worker not in config.POSTURE_WORKER_IDS:
        raise HTTPException(403, "Worker id is not allowed.")
    capabilities = {c.strip() for c in (x_capabilities or "").split(",") if c.strip()}
    if contracts.POSTURE_CAPABILITY not in capabilities:
        raise HTTPException(403, "The internal_posture capability is required.")
    return worker


Worker = Annotated[str, Depends(require_posture_worker)]


def _claim_headers(
    run_id: str,
    worker: Worker,
    x_claim_generation: Annotated[int, Header(alias="X-Claim-Generation", ge=1)],
    x_claim_token: Annotated[
        str, Header(alias="X-Claim-Token", min_length=32, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")
    ],
) -> store.RunClaim:
    try:
        UUID(run_id)
    except ValueError:
        raise HTTPException(404, "Run not found.")
    return store.RunClaim(run_id, worker, x_claim_generation, x_claim_token)


RunAuthority = Annotated[store.RunClaim, Depends(_claim_headers)]


def _guard(fn, *args):
    try:
        return fn(*args)
    except ClaimLost as exc:
        raise HTTPException(409, "Run claim is expired, revoked or superseded.") from exc
    except store.AccountMismatchError as exc:
        raise HTTPException(409, str(exc)) from exc


@router.get("/protocol")
def protocol(worker: Worker) -> dict:
    return {
        "version": contracts.POSTURE_PROTOCOL_VERSION,
        "capabilities": [contracts.POSTURE_CAPABILITY],
        "providers": ["aws", "microsoft_365"],
    }


_last_claim = {"at": None}


def _claim_rate_limit() -> None:
    interval = config.POSTURE_CLAIM_MIN_INTERVAL_SECONDS
    now = time.monotonic()
    previous = _last_claim["at"]
    if interval > 0 and previous is not None and now - previous < interval:
        raise HTTPException(429, "Claiming too often.", headers={"Retry-After": str(max(1, int(interval)))})
    _last_claim["at"] = now


@router.post("/claim", response_model=contracts.PostureJob, responses={204: {"description": "Queue empty"}})
def claim_run(worker: Worker):
    _claim_rate_limit()
    job = store.claim_next_run(worker)
    if job is None:
        return Response(status_code=204)
    return job


@router.post("/runs/{run_id}/heartbeat")
def heartbeat(run_id: str, claim: RunAuthority) -> dict:
    _guard(store.heartbeat_run, run_id, claim)
    return {"ok": True}


@router.post("/runs/{run_id}/complete", status_code=202)
async def complete_run(run_id: str, request: Request, claim: RunAuthority) -> dict:
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > contracts.MAX_RESULT_BODY_BYTES:
        raise HTTPException(413, "Result too large.")
    buf = bytearray()
    async for chunk in request.stream():
        buf.extend(chunk)
        if len(buf) > contracts.MAX_RESULT_BODY_BYTES:
            raise HTTPException(413, "Result too large.")
    try:
        payload = contracts.RunCompletionPayload.model_validate_json(bytes(buf))
    except ValidationError:
        raise HTTPException(422, "Result does not match the posture completion schema.")
    summary = await run_in_threadpool(_guard, store.complete_run, run_id, claim, payload)
    if summary is None:
        raise HTTPException(409, "The connection or organization is no longer eligible; results were not stored.")
    return {"ok": True, "summary": summary}


@router.post("/runs/{run_id}/fail")
def fail_run(run_id: str, body: contracts.RunFailurePayload, claim: RunAuthority) -> dict:
    outcome = _guard(store.fail_run, run_id, claim, body)
    return {"ok": True, "status": outcome}
