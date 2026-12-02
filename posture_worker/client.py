"""Outbound-only Core API client for the isolated Internal Posture worker."""
import json
import logging
import time
from typing import Any, Dict, Optional

import httpx

from backend.app.posture import contracts
from posture_worker.config import PostureWorkerConfig
from posture_worker.errors import sanitize_error_summary

logger = logging.getLogger("cyphward.posture.client")
BASE = "/api/v1/posture-worker"


class CoreError(Exception):
    """Core returned a transient/protocol error worth backing off for."""

    def __init__(self, message: str, *, retry_after: Optional[float] = None):
        self.retry_after = retry_after
        super().__init__(message)


class JobLost(Exception):
    """409: this worker no longer holds the active run lease."""


def _parse_retry_after(resp: httpx.Response) -> Optional[float]:
    raw = (resp.headers.get("retry-after") or "").strip()
    if not raw:
        return None
    try:
        secs = float(raw)
    except ValueError:
        return None
    if secs <= 0:
        return 1.0
    return min(60.0, secs)


class CoreClient:
    def __init__(self, cfg: PostureWorkerConfig, transport: Optional[httpx.AsyncBaseTransport] = None):
        self._cfg = cfg
        self._http = httpx.AsyncClient(
            base_url=cfg.core_url,
            timeout=cfg.http_timeout_seconds,
            follow_redirects=False,
            transport=transport,
            headers={"User-Agent": f"cyphward-posture-worker/{cfg.worker_id}"},
        )

    async def aclose(self) -> None:
        await self._http.aclose()

    def _headers(self, job: Optional[contracts.PostureJob] = None) -> Dict[str, str]:
        headers = {
            "Authorization": f"Bearer {self._cfg.api_key}",
            "X-Scanner-Id": self._cfg.worker_id,
            "X-Timestamp": str(int(time.time())),
            "X-Posture-Protocol": str(contracts.POSTURE_PROTOCOL_VERSION),
            contracts.CAPABILITIES_HEADER: contracts.POSTURE_CAPABILITY,
        }
        if job is not None:
            headers["X-Claim-Generation"] = str(job.claim_generation)
            headers["X-Claim-Token"] = job.claim_token
        return headers

    async def _request(
        self,
        method: str,
        path: str,
        *,
        job: Optional[contracts.PostureJob] = None,
        json_body: Optional[Dict[str, Any]] = None,
    ) -> httpx.Response:
        try:
            return await self._http.request(method, path, headers=self._headers(job), json=json_body)
        except httpx.TransportError as exc:
            # Never log raw exception strings that could echo request internals.
            raise CoreError(f"network error on {path}: {type(exc).__name__}") from exc

    @staticmethod
    def _check(resp: httpx.Response, path: str) -> None:
        if resp.status_code == 409:
            raise JobLost(f"{path}: 409")
        if resp.status_code == 429:
            raise CoreError(f"{path}: HTTP 429", retry_after=_parse_retry_after(resp) or 1.0)
        if resp.status_code in (301, 302, 303, 307, 308):
            raise CoreError(f"{path}: unexpected redirect HTTP {resp.status_code}")
        if resp.status_code >= 400:
            raise CoreError(f"{path}: HTTP {resp.status_code}")

    async def protocol(self) -> Dict[str, Any]:
        resp = await self._request("GET", f"{BASE}/protocol")
        self._check(resp, "protocol")
        try:
            data = resp.json()
        except ValueError as exc:
            raise CoreError("protocol: invalid JSON response") from exc
        if not isinstance(data, dict):
            raise CoreError("protocol: unexpected JSON shape")
        return data

    async def claim(self) -> Optional[contracts.PostureJob]:
        # No retry on claim: lost responses recover via lease expiry, never double dispatch.
        resp = await self._request("POST", f"{BASE}/claim")
        if resp.status_code == 204:
            return None
        self._check(resp, "claim")
        try:
            return contracts.PostureJob.model_validate(resp.json())
        except ValueError as exc:
            raise CoreError("malformed or incompatible posture claim payload") from exc

    async def heartbeat(self, job: contracts.PostureJob) -> None:
        resp = await self._request("POST", f"{BASE}/runs/{job.run_id}/heartbeat", job=job)
        self._check(resp, "heartbeat")

    async def complete(self, job: contracts.PostureJob, payload: contracts.RunCompletionPayload) -> Dict[str, Any]:
        body = payload.model_dump(mode="json")
        encoded = json.dumps(body, allow_nan=False).encode("utf-8")
        if len(encoded) > contracts.MAX_RESULT_BODY_BYTES:
            raise ValueError(f"serialized completion payload exceeds {contracts.MAX_RESULT_BODY_BYTES} bytes")
        resp = await self._request("POST", f"{BASE}/runs/{job.run_id}/complete", job=job, json_body=body)
        self._check(resp, "complete")
        try:
            data = resp.json()
            return data if isinstance(data, dict) else {"ok": True}
        except ValueError:
            return {"ok": True}

    async def fail(
        self,
        job: contracts.PostureJob,
        error_code: str,
        error_summary: str,
        *,
        permanent: bool = False,
    ) -> Dict[str, Any]:
        payload = contracts.RunFailurePayload(
            error_code=error_code,
            error_summary=sanitize_error_summary(error_summary),
            permanent=bool(permanent),
        )
        resp = await self._request(
            "POST",
            f"{BASE}/runs/{job.run_id}/fail",
            job=job,
            json_body=payload.model_dump(mode="json"),
        )
        self._check(resp, "fail")
        try:
            data = resp.json()
            return data if isinstance(data, dict) else {"ok": True}
        except ValueError:
            return {"ok": True}
