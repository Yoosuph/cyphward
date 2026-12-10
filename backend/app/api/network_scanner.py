"""Customer dashboard and outbound-only sensor endpoints for Cyphward Network Scanner.

Two trust surfaces on one cohesive prefix (`/api/v1/network-scanner`):
1. Dashboard routes (customer JWT + RBAC + Scale/Enterprise entitlement):
   - GET    /overview                       sensors, recent runs, finding summary, binary downloads
   - GET    /inventory                      latest finished/completed run and discovered hosts per sensor
   - GET    /sensors                        admin sensor inventory (remains open on downgraded/lapsed plans for protective revocation)
   - POST   /sensors                        create sensor + return single-use 15-min enrollment token once (`Cache-Control: no-store`)
   - PATCH  /sensors/{sensor_id}            rename, pause, or resume sensor
   - DELETE /sensors/{sensor_id}            protective revoke: wipes key/token hashes & cancels queued/running runs
   - POST   /sensors/{sensor_id}/runs       queue a daemon scan (validated private CIDRs & ports)
   - POST   /runs/{run_id}/cancel           cancel a queued or stuck running scan without revoking the sensor
   - GET    /runs/{run_id}                  inspect a scan run, discovered hosts, and findings
   - GET    /findings                       filterable internal findings across sensors
   - PATCH  /findings/{finding_id}          accept risk, mark resolved, or reopen

2. Sensor machine-auth routes (exact wire contract of `sensor/internal/client/client.go`):
   - POST   /sensors/enroll                 exchange single-use `cws_enroll_...` token for `cws_live_...` key (`Cache-Control: no-store`)
   - POST   /sensor/heartbeat               update liveness/CIDRs, reconcile `active_run_id`, refresh lease, return desired status
   - POST   /sensor/claim                   atomically claim next queued dashboard scan (`FOR UPDATE SKIP LOCKED`)
   - POST   /sensor/runs/ingest             idempotent CLI one-shot scan upload (streaming 2 MiB cap)
   - POST   /sensor/runs/{run_id}/complete  complete a daemon-claimed run (streaming 2 MiB cap)
   - POST   /sensor/runs/{run_id}/fail      record terminal failure on a daemon-claimed run
"""
import hashlib
import re
import threading
import time
from collections import OrderedDict
from typing import Annotated, Any, Dict, Optional, Type, TypeVar

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response
from pydantic import BaseModel, ValidationError
from starlette.concurrency import run_in_threadpool

from backend.app.compliance import status as compliance_status
from backend.app.core import config
from backend.app.core.auth import get_current_org, require_admin
from backend.app.core.rate_limit import check_rate_limit
from backend.app.core.suspension import require_active_admin
from backend.app.network_scanner import contracts, store

router = APIRouter(prefix="/api/v1/network-scanner", tags=["Network Scanner"])

SCALE_DETAIL = "Internal Security (internal network & Active Directory sensor) is included on the Scale and Enterprise plans."
_WRITE_LIMIT_PER_HOUR = 60
_RUN_LIMIT_PER_HOUR = 60
_REVOKE_LIMIT_PER_HOUR = 60
_ENROLL_IP_LIMIT_PER_HOUR = 20
_ENROLL_FAIL_GLOBAL_LIMIT_PER_HOUR = 600
_HEARTBEAT_LIMIT_PER_MINUTE = 30
_CLAIM_LIMIT_PER_MINUTE = 60
_PROGRESS_LIMIT_PER_MINUTE = 60
_UPLOAD_LIMIT_PER_HOUR = 60
_RETIRE_LIMIT_PER_HOUR = 10

TModel = TypeVar("TModel", bound=BaseModel)


class _BadAuthLimiter:
    """Bounded in-memory pre-DB fast-reject for repeated failed sensor/enroll credentials per IP.

    Prevents unauthenticated credential-spray floods from hitting PostgreSQL's connection pool.
    """

    def __init__(self, *, max_failures: int = 30, window_seconds: float = 300.0, max_entries: int = 4096) -> None:
        self._max_failures = max_failures
        self._window = window_seconds
        self._max_entries = max_entries
        self._lock = threading.Lock()
        self._buckets: "OrderedDict[str, tuple[float, int]]" = OrderedDict()

    def check(self, key: str) -> None:
        now = time.monotonic()
        with self._lock:
            entry = self._buckets.get(key)
            if entry is None:
                return
            started, count = entry
            if now - started > self._window:
                self._buckets.pop(key, None)
                return
            if count >= self._max_failures:
                retry_after = max(1, int(self._window - (now - started)))
                raise HTTPException(
                    status_code=429,
                    detail="Too many failed sensor authentication attempts — please wait before trying again.",
                    headers={"Retry-After": str(retry_after)},
                )

    def record_failure(self, key: str) -> None:
        now = time.monotonic()
        with self._lock:
            entry = self._buckets.get(key)
            if entry is None or now - entry[0] > self._window:
                self._buckets[key] = (now, 1)
            else:
                self._buckets[key] = (entry[0], entry[1] + 1)
            self._buckets.move_to_end(key)
            while len(self._buckets) > self._max_entries:
                self._buckets.popitem(last=False)

    def reset(self) -> None:
        with self._lock:
            self._buckets.clear()


_bad_auth_limiter = _BadAuthLimiter()


def _set_no_store(response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"


def _require_enabled() -> None:
    if not config.NETWORK_SCANNER_ENABLED:
        raise HTTPException(404, "Not found.")


def _require_sensor_enabled() -> None:
    if not config.NETWORK_SCANNER_ENABLED:
        raise HTTPException(503, "Network Scanner sensor interface is disabled.")


def _require_enabled_and_plan(org: Dict[str, Any]) -> int:
    _require_enabled()
    limit = compliance_status.internal_sensor_limit(org)
    if limit <= 0:
        raise HTTPException(403, SCALE_DETAIL)
    return limit


_SENSOR_VERSION_RE = re.compile(r"^v[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.-]+)?\Z")
_DEFAULT_INSTALLER_VERSION = "v0.3.2"


def _downloads_info() -> Dict[str, Any]:
    raw_ver = (config.NETWORK_SENSOR_RELEASE_VERSION or _DEFAULT_INSTALLER_VERSION).strip()
    version = raw_ver[len("sensor-"):] if raw_ver.startswith("sensor-") else raw_ver
    if not version.startswith("v"):
        version = f"v{version}"
    if not _SENSOR_VERSION_RE.match(version):
        version = _DEFAULT_INSTALLER_VERSION
    tag = f"sensor-{version}"
    repo = (config.NETWORK_SENSOR_RELEASE_REPO or "Yoosuph/cyphward").strip().strip("/")
    base = f"https://github.com/{repo}/releases/download/{tag}"
    if version == _DEFAULT_INSTALLER_VERSION:
        unix_cmd = "curl -fsSL https://cyphward.com/install-sensor.sh | sh"
        unix_service_cmd = "curl -fsSL https://cyphward.com/install-sensor.sh | sudo sh"
        windows_cmd = "irm https://cyphward.com/install-sensor.ps1 | iex"
    else:
        unix_cmd = f"curl -fsSL https://cyphward.com/install-sensor.sh | CYPHWARD_SENSOR_VERSION='{version}' sh"
        unix_service_cmd = f"curl -fsSL https://cyphward.com/install-sensor.sh | sudo env CYPHWARD_SENSOR_VERSION='{version}' sh"
        windows_cmd = f"$env:CYPHWARD_SENSOR_VERSION='{version}'; irm https://cyphward.com/install-sensor.ps1 | iex"
    return {
        "version": version,
        "tag": tag,
        "release_url": f"https://github.com/{repo}/releases/tag/{tag}",
        "checksums_url": f"{base}/SHA256SUMS.txt",
        "api_url": config.NETWORK_SCANNER_API_PUBLIC_URL,
        "installers": {
            "unix_url": "https://cyphward.com/install-sensor.sh",
            "unix_cmd": unix_cmd,
            "unix_service_cmd": unix_service_cmd,
            "windows_url": "https://cyphward.com/install-sensor.ps1",
            "windows_cmd": windows_cmd,
            "homebrew_tap": "Yoosuph/tap",
            "homebrew_cmd": "brew install Yoosuph/tap/cyphward-sensor",
        },
        "binaries": [
            {
                "id": "linux_amd64",
                "label": "Linux (x86_64 / amd64)",
                "os": "linux",
                "arch": "amd64",
                "filename": "cyphward-sensor-linux-amd64",
                "url": f"{base}/cyphward-sensor-linux-amd64",
                "sha256": config.NETWORK_SENSOR_SHA256_LINUX_AMD64 or None,
            },
            {
                "id": "linux_arm64",
                "label": "Linux (ARM64 / arm64)",
                "os": "linux",
                "arch": "arm64",
                "filename": "cyphward-sensor-linux-arm64",
                "url": f"{base}/cyphward-sensor-linux-arm64",
                "sha256": config.NETWORK_SENSOR_SHA256_LINUX_ARM64 or None,
            },
            {
                "id": "darwin_arm64",
                "label": "macOS (Apple Silicon / arm64)",
                "os": "darwin",
                "arch": "arm64",
                "filename": "cyphward-sensor-darwin-arm64",
                "url": f"{base}/cyphward-sensor-darwin-arm64",
                "sha256": config.NETWORK_SENSOR_SHA256_DARWIN_ARM64 or None,
            },
            {
                "id": "darwin_amd64",
                "label": "macOS (Intel / amd64)",
                "os": "darwin",
                "arch": "amd64",
                "filename": "cyphward-sensor-darwin-amd64",
                "url": f"{base}/cyphward-sensor-darwin-amd64",
                "sha256": config.NETWORK_SENSOR_SHA256_DARWIN_AMD64 or None,
            },
            {
                "id": "windows_amd64",
                "label": "Windows (64-bit .exe)",
                "os": "windows",
                "arch": "amd64",
                "filename": "cyphward-sensor-windows-amd64.exe",
                "url": f"{base}/cyphward-sensor-windows-amd64.exe",
                "sha256": config.NETWORK_SENSOR_SHA256_WINDOWS_AMD64 or None,
            },
        ],
    }


def _client_ip(request: Request) -> str:
    """Extract client IP without trusting spoofable leftmost X-Forwarded-For values.

    Only trusts proxy headers (`X-Real-IP` or rightmost `X-Forwarded-For` hop) when the
    direct TCP peer is a local loopback reverse proxy (e.g. Nginx on the same EC2 host).
    """
    peer = (request.client.host if request.client else "").strip()
    if peer in ("127.0.0.1", "::1"):
        real_ip = (request.headers.get("x-real-ip") or "").strip()
        if real_ip:
            return real_ip
        xff = request.headers.get("x-forwarded-for") or ""
        parts = [p.strip() for p in xff.split(",") if p.strip()]
        if parts:
            return parts[-1]
    return peer or "unknown"


def _ip_bucket(request: Request) -> str:
    return hashlib.sha256(_client_ip(request).encode("utf-8")).hexdigest()[:24]


async def _read_limited_json(request: Request, model_cls: Type[TModel], max_bytes: int) -> TModel:
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > max_bytes:
        raise HTTPException(413, "Request payload exceeds maximum allowed size.")
    buf = bytearray()
    async for chunk in request.stream():
        buf.extend(chunk)
        if len(buf) > max_bytes:
            raise HTTPException(413, "Request payload exceeds maximum allowed size.")
    try:
        return model_cls.model_validate_json(bytes(buf))
    except ValidationError:
        raise HTTPException(422, "Request payload does not match the Network Scanner schema.")


def require_sensor(
    request: Request,
    authorization: Annotated[Optional[str], Header()] = None,
) -> Dict[str, Any]:
    _require_sensor_enabled()
    ip_key = f"sensor:{_ip_bucket(request)}"
    _bad_auth_limiter.check(ip_key)
    if not authorization or not authorization.lower().startswith("bearer "):
        _bad_auth_limiter.record_failure(ip_key)
        raise HTTPException(401, "Missing sensor bearer token.")
    token = authorization.split(" ", 1)[1].strip()
    try:
        contracts.validate_sensor_key_format(token)
    except ValueError:
        _bad_auth_limiter.record_failure(ip_key)
        raise HTTPException(401, "Invalid sensor credentials.")
    try:
        return store.authenticate_sensor_key(token)
    except HTTPException as exc:
        if exc.status_code == 401:
            _bad_auth_limiter.record_failure(ip_key)
        raise


SensorIdentity = Annotated[Dict[str, Any], Depends(require_sensor)]


# ── Dashboard routes ──────────────────────────────────────────────────────
@router.get("/overview")
def network_scanner_overview(
    include_revoked: bool = Query(default=False),
    org: Dict[str, Any] = Depends(get_current_org),
) -> Dict[str, Any]:
    """Return Network Scanner overview, registered sensors, recent runs, and sensor downloads."""
    max_sensors = _require_enabled_and_plan(org)
    data = store.get_overview(str(org["id"]), max_sensors=max_sensors, include_revoked=include_revoked)
    data["downloads"] = _downloads_info()
    return data


@router.get("/inventory")
def network_scanner_inventory(response: Response, org: Dict[str, Any] = Depends(get_current_org)) -> Dict[str, Any]:
    """Return the latest finished and latest completed run (with hosts) for each active sensor."""
    _require_enabled_and_plan(org)
    _set_no_store(response)
    response.headers["Cache-Control"] = "private, no-store"
    return store.get_inventory(str(org["id"]))


@router.get("/sensors")
def list_sensors(
    include_revoked: bool = Query(default=False),
    org: Dict[str, Any] = Depends(require_admin),
) -> Dict[str, Any]:
    """List deployed sensors for admins even on downgraded/lapsed/suspended plans so protective revocation is usable."""
    _require_enabled()
    max_sensors = compliance_status.internal_sensor_limit(org)
    sensors = store.list_sensors_for_admin(str(org["id"]), include_revoked=include_revoked)
    return {
        "entitled": max_sensors > 0,
        "max_sensors": max_sensors,
        "sensors": sensors,
    }


@router.post("/sensors", status_code=201)
def create_sensor(
    body: contracts.CreateSensorBody,
    response: Response,
    org: Dict[str, Any] = Depends(require_active_admin),
) -> Dict[str, Any]:
    """Register a new sensor and mint a single-use 15-minute enrollment token (returned once)."""
    _require_enabled_and_plan(org)
    check_rate_limit(f"netscan-write:{org['id']}", _WRITE_LIMIT_PER_HOUR, 3600)
    user_id = str(org["current_user_id"]) if org.get("current_user_id") else None
    result = store.create_sensor(str(org["id"]), user_id, name=body.name)
    _set_no_store(response)
    return result


@router.patch("/sensors/{sensor_id}")
def update_sensor(
    sensor_id: str,
    body: contracts.UpdateSensorBody,
    org: Dict[str, Any] = Depends(require_active_admin),
) -> Dict[str, Any]:
    """Rename a sensor or toggle active/paused state."""
    _require_enabled_and_plan(org)
    check_rate_limit(f"netscan-write:{org['id']}", _WRITE_LIMIT_PER_HOUR, 3600)
    user_id = str(org["current_user_id"]) if org.get("current_user_id") else None
    sensor = store.update_sensor(
        str(org["id"]),
        sensor_id,
        user_id,
        name=body.name,
        status=body.status,
    )
    return {"sensor": sensor}


@router.delete("/sensors/{sensor_id}")
def revoke_sensor(
    sensor_id: str,
    org: Dict[str, Any] = Depends(require_admin),
) -> Dict[str, Any]:
    """Protective action: immediately revoke a sensor key, wipe token hashes, and cancel active runs.

    Intentionally remains open while suspended or on downgraded plans so customers can always
    revoke deployed internal sensors.
    """
    _require_enabled()
    check_rate_limit(f"netscan-revoke:{org['id']}", _REVOKE_LIMIT_PER_HOUR, 3600)
    user_id = str(org["current_user_id"]) if org.get("current_user_id") else None
    return store.revoke_sensor(str(org["id"]), sensor_id, user_id)


@router.post("/sensors/{sensor_id}/runs", status_code=202)
def queue_run(
    sensor_id: str,
    body: contracts.QueueRunBody,
    org: Dict[str, Any] = Depends(require_active_admin),
) -> Dict[str, Any]:
    """Queue a scan run for an active daemon sensor to claim over outbound HTTPS."""
    _require_enabled_and_plan(org)
    check_rate_limit(f"netscan-run:{org['id']}", _RUN_LIMIT_PER_HOUR, 3600)
    user_id = str(org["current_user_id"]) if org.get("current_user_id") else None
    run = store.queue_dashboard_run(
        str(org["id"]),
        sensor_id,
        user_id,
        requested_cidrs=body.requested_cidrs,
        ports=body.ports,
    )
    return {"run": run}


@router.post("/runs/{run_id}/cancel")
def cancel_run(
    run_id: str,
    org: Dict[str, Any] = Depends(require_active_admin),
) -> Dict[str, Any]:
    """Cancel a queued or running scan run without revoking the sensor."""
    _require_enabled_and_plan(org)
    check_rate_limit(f"netscan-write:{org['id']}", _WRITE_LIMIT_PER_HOUR, 3600)
    user_id = str(org["current_user_id"]) if org.get("current_user_id") else None
    run = store.cancel_run(str(org["id"]), run_id, user_id)
    return {"run": run}


@router.get("/runs/{run_id}")
def get_run(
    run_id: str,
    org: Dict[str, Any] = Depends(get_current_org),
) -> Dict[str, Any]:
    """Inspect a completed, queued, running, or failed scan run with discovered hosts and findings."""
    _require_enabled_and_plan(org)
    return store.get_run_detail(str(org["id"]), run_id)


@router.get("/findings")
def list_findings(
    sensor_id: Optional[str] = Query(default=None),
    severity: Optional[contracts.Severity] = Query(default=None),
    category: Optional[contracts.Category] = Query(default=None),
    status: Optional[str] = Query(default="open", pattern=r"^(open|resolved|accepted|all)$"),
    q: Optional[str] = Query(default=None, max_length=100),
    limit: int = Query(default=100, ge=1, le=200),
    offset: int = Query(default=0, ge=0, le=10000),
    org: Dict[str, Any] = Depends(get_current_org),
) -> Dict[str, Any]:
    """List deduplicated internal network findings across the organization's sensors."""
    _require_enabled_and_plan(org)
    return store.list_findings(
        str(org["id"]),
        sensor_id=sensor_id,
        severity=severity,
        category=category,
        status=status,
        q=q,
        limit=limit,
        offset=offset,
    )


@router.patch("/findings/{finding_id}")
def update_finding(
    finding_id: str,
    body: contracts.UpdateFindingBody,
    org: Dict[str, Any] = Depends(require_active_admin),
) -> Dict[str, Any]:
    """Accept risk, manually resolve, or reopen an internal network finding."""
    _require_enabled_and_plan(org)
    check_rate_limit(f"netscan-write:{org['id']}", _WRITE_LIMIT_PER_HOUR, 3600)
    user_id = str(org["current_user_id"]) if org.get("current_user_id") else None
    finding = store.update_finding_status(
        str(org["id"]),
        finding_id,
        user_id,
        status=body.status,
        accepted_note=body.accepted_note,
    )
    return {"finding": finding}


# ── Sensor machine-auth routes ────────────────────────────────────────────
@router.post("/sensors/enroll")
async def enroll_sensor(request: Request, response: Response) -> Dict[str, Any]:
    """Exchange a single-use 15-minute enrollment token for a scoped `cws_live_...` sensor key."""
    _require_sensor_enabled()
    ip_hash = _ip_bucket(request)
    ip_key = f"enroll:{ip_hash}"
    _bad_auth_limiter.check(ip_key)
    # Validate schema & token format before touching Postgres rate-limit or sensor tables.
    try:
        payload = await _read_limited_json(request, contracts.EnrollPayload, contracts.MAX_CONTROL_BODY_BYTES)
    except HTTPException as exc:
        if exc.status_code == 422:
            _bad_auth_limiter.record_failure(ip_key)
        raise
    await run_in_threadpool(check_rate_limit, f"netscan-enroll-ip:{ip_hash}", _ENROLL_IP_LIMIT_PER_HOUR, 3600)
    try:
        result = await run_in_threadpool(store.enroll_sensor, payload)
    except HTTPException as exc:
        if exc.status_code == 401:
            _bad_auth_limiter.record_failure(ip_key)
            await run_in_threadpool(
                check_rate_limit, "netscan-enroll-fail:global", _ENROLL_FAIL_GLOBAL_LIMIT_PER_HOUR, 3600
            )
        raise
    _set_no_store(response)
    return result


@router.post("/sensor/heartbeat")
async def sensor_heartbeat(request: Request, sensor: SensorIdentity) -> Dict[str, str]:
    """Report sensor liveness/local CIDRs and receive desired state (`active` or `paused`)."""
    await run_in_threadpool(check_rate_limit, f"netscan-hb:{sensor['id']}", _HEARTBEAT_LIMIT_PER_MINUTE, 60)
    payload = await _read_limited_json(request, contracts.HeartbeatPayload, contracts.MAX_CONTROL_BODY_BYTES)
    return await run_in_threadpool(store.record_heartbeat, sensor, payload)


@router.post("/sensor/retire")
def sensor_retire(sensor: SensorIdentity) -> Dict[str, Any]:
    """Let a sensor revoke its own key when `setup --replace` re-enrolls the machine.

    The bearer key can only retire the sensor it belongs to; queued or running runs are cancelled
    exactly as for a dashboard revoke.
    """
    check_rate_limit(f"netscan-retire:{sensor['id']}", _RETIRE_LIMIT_PER_HOUR, 3600)
    result = store.revoke_sensor(str(sensor["org_id"]), str(sensor["id"]), None, reason="replaced_by_setup")
    return {"retired": True, "sensor_id": result["sensor"]["id"], "runs_cancelled": result["runs_cancelled"]}


@router.post("/sensor/claim")
def sensor_claim(sensor: SensorIdentity) -> Dict[str, Any]:
    """Atomically claim the next queued dashboard scan run for this sensor."""
    check_rate_limit(f"netscan-claim:{sensor['id']}", _CLAIM_LIMIT_PER_MINUTE, 60)
    job = store.claim_next_run(sensor)
    return {"job": job}


@router.post("/sensor/runs/ingest")
async def sensor_ingest_run(request: Request, sensor: SensorIdentity) -> Dict[str, Any]:
    """Ingest an on-demand CLI one-shot scan report (idempotent on `client_run_id`)."""
    await run_in_threadpool(check_rate_limit, f"netscan-upload:{sensor['id']}", _UPLOAD_LIMIT_PER_HOUR, 3600)
    payload = await _read_limited_json(request, contracts.ScanReportPayload, contracts.MAX_REPORT_BODY_BYTES)
    run_id, deduplicated = await run_in_threadpool(store.ingest_cli_run, sensor, payload)
    return {"run_id": run_id, "deduplicated": deduplicated}


@router.post("/sensor/runs/{run_id}/progress")
async def sensor_run_progress(run_id: str, request: Request, sensor: SensorIdentity) -> Dict[str, Any]:
    """Stream live mid-scan progress for a running daemon scan and return desired run status."""
    await run_in_threadpool(check_rate_limit, f"netscan-progress:{sensor['id']}", _PROGRESS_LIMIT_PER_MINUTE, 60)
    payload = await _read_limited_json(request, contracts.RunProgressPayload, contracts.MAX_CONTROL_BODY_BYTES)
    return await run_in_threadpool(store.update_run_progress, sensor, run_id, payload)


@router.post("/sensor/runs/{run_id}/complete")
async def sensor_complete_run(run_id: str, request: Request, sensor: SensorIdentity) -> Dict[str, Any]:
    """Upload results and findings for a daemon-claimed dashboard scan run."""
    await run_in_threadpool(check_rate_limit, f"netscan-upload:{sensor['id']}", _UPLOAD_LIMIT_PER_HOUR, 3600)
    payload = await _read_limited_json(request, contracts.ScanReportPayload, contracts.MAX_REPORT_BODY_BYTES)
    return await run_in_threadpool(store.complete_claimed_run, sensor, run_id, payload)


@router.post("/sensor/runs/{run_id}/fail")
async def sensor_fail_run(run_id: str, request: Request, sensor: SensorIdentity) -> Dict[str, Any]:
    """Record a terminal error on a daemon-claimed dashboard scan run."""
    await run_in_threadpool(check_rate_limit, f"netscan-upload:{sensor['id']}", _UPLOAD_LIMIT_PER_HOUR, 3600)
    payload = await _read_limited_json(request, contracts.RunFailurePayload, contracts.MAX_CONTROL_BODY_BYTES)
    return await run_in_threadpool(store.fail_claimed_run, sensor, run_id, payload.error_message)
