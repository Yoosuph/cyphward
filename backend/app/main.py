from fastapi import FastAPI, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.openapi.docs import get_swagger_ui_html, get_redoc_html

import asyncio
import logging
import re

from backend.app.core.config import CORS_ORIGINS, SCHEDULER_ENABLED
from backend.app.core.runtime_guard import (
    REFUSAL_REASON,
    background_work_allowed,
    set_background_status,
    track_background_task,
)
from backend.app.api import (
    overview,
    domains,
    assets,
    findings,
    scans,
    ai,
    settings,
    health,
    reports,
    organizations,
    members,
    remediation,
    dashboard,
    notifications,
    scanner_jobs,
    browser_worker,
    auth,
    auth_google,
    platform,
    owner,
    owner_views,
    owner_actions,
    owner_analytics,
    owner_exports,
    owner_reviewers,
    compliance,
    compliance_reviewer,
    snapshots,
    packs,
    billing,
    contact,
    newsletter,
    posture,
    posture_worker,
    network_scanner,
)
from backend.app.workflows.inngest_workflow import (
    inngest_client,
    inngest_scan_pipeline_fn,
    inngest_daily_scan_cron,
    inngest_compliance_reminders_cron,
)
import inngest.fast_api
from backend.app.core.security_headers import SecurityHeadersMiddleware

app = FastAPI(
    title="Cyphward API",
    description="Sovereign Attack Surface Management & Risk Engine API per MVP Architecture",
    version="2.0.0",
    openapi_url="/api/v1/openapi.json",
    docs_url="/docs",
    redoc_url="/redoc",
)

# CORS Middleware
app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Security headers on every API response, including CORS preflights (added last = outermost).
app.add_middleware(SecurityHeadersMiddleware)

# Inngest endpoint registration: /api/inngest
inngest.fast_api.serve(
    app,
    inngest_client,
    [inngest_scan_pipeline_fn, inngest_daily_scan_cron, inngest_compliance_reminders_cron],
    serve_path="/api/inngest"
)

# Alias /api/v1/docs to Swagger UI
@app.get("/api/v1/docs", include_in_schema=False)
def api_v1_docs():
    return get_swagger_ui_html(
        openapi_url="/api/v1/openapi.json",
        title="Cyphward API — Documentation",
    )

# Database saturation backpressure: the bounded pool waits, then raises
# PoolTimeout — surface it as an explicit 503 (retryable) instead of a 500.
# No connection is ever opened outside the pool to "help" (review P1 —
# processing and database capacity).
from psycopg_pool import PoolTimeout


@app.exception_handler(PoolTimeout)
async def database_busy_handler(request: Request, exc: PoolTimeout):
    return JSONResponse(
        status_code=503,
        headers={"Retry-After": "5"},
        content={
            "type": "https://errors.cyphward.com/v1/service-unavailable",
            "title": "Service Unavailable",
            "status": 503,
            "detail": "The service is at database capacity right now. Please retry in a few seconds.",
            "instance": request.url.path,
        },
    )


_SECRET_INPUT_KEYS = frozenset({
    "clientsecret", "secret", "password", "newpassword", "currentpassword",
    "refreshtoken", "accesstoken", "apikey", "privatekey", "token",
    "xclaimtoken", "preparetoken", "authorization", "secretciphertext",
    "enrollmenttoken", "sensorkey",
})


def _redact_validation_value(value):
    if isinstance(value, dict):
        return {
            k: ("[REDACTED]" if re.sub(r"[^a-z0-9]", "", str(k).lower()) in _SECRET_INPUT_KEYS
                else _redact_validation_value(v))
            for k, v in value.items()
        }
    if isinstance(value, list):
        return [_redact_validation_value(item) for item in value]
    return value


@app.exception_handler(RequestValidationError)
async def sanitized_validation_handler(request: Request, exc: RequestValidationError):
    """Preserve FastAPI 422 structure while never echoing credential inputs (including union mismatches)."""
    sanitized = []
    for err in exc.errors():
        item = dict(err)
        loc = item.get("loc") or ()
        if "input" in item:
            last = re.sub(r"[^a-z0-9]", "", str(loc[-1]).lower()) if loc else ""
            if last in _SECRET_INPUT_KEYS:
                item["input"] = "[REDACTED]"
            else:
                item["input"] = _redact_validation_value(item["input"])
        sanitized.append(item)
    return JSONResponse(status_code=422, content={"detail": jsonable_encoder(sanitized)})


# RFC 9457 Global Exception Handler — never leak internals to clients
@app.exception_handler(Exception)
async def global_exception_handler(request: Request, exc: Exception):
    import logging

    logging.getLogger("cyphward").exception("Unhandled error on %s", request.url.path)
    return JSONResponse(
        status_code=500,
        content={
            "type": "https://errors.cyphward.com/v1/internal-server-error",
            "title": "Internal Server Error",
            "status": 500,
            "detail": "An unexpected error occurred. Please try again later.",
            "instance": request.url.path,
        },
    )

# MVP Routers
app.include_router(organizations.router)
app.include_router(members.router)
app.include_router(overview.router)
app.include_router(dashboard.router)
app.include_router(domains.router)
app.include_router(assets.router)
app.include_router(findings.router)
app.include_router(scans.router)
app.include_router(remediation.router)
app.include_router(ai.router)
app.include_router(settings.router)
app.include_router(reports.router)
app.include_router(notifications.router)
app.include_router(notifications.owner_router)
app.include_router(auth.router)
app.include_router(auth_google.google_router)
app.include_router(health.router)
app.include_router(scanner_jobs.router)
app.include_router(browser_worker.router)
app.include_router(browser_worker.customer_router)
app.include_router(platform.router)
app.include_router(owner.router)
app.include_router(owner_views.router)
app.include_router(owner_actions.router)
app.include_router(owner_analytics.router)
app.include_router(owner_exports.router)
app.include_router(owner_reviewers.router)
app.include_router(compliance.router)
app.include_router(compliance_reviewer.owner_router)
app.include_router(compliance_reviewer.router)
app.include_router(snapshots.router)
app.include_router(packs.router)
app.include_router(billing.router)
app.include_router(contact.router)
app.include_router(newsletter.router)
app.include_router(posture.router)
app.include_router(posture_worker.router)
app.include_router(network_scanner.router)

# ---------------------------------------------------------------------------
# Startup recovery for legacy unleased local work. New local/Core executions
# use the independent lease-backed queue consumer below.
# Runs before the scheduler so a stale queued/running row cannot suppress
# today's due-domain check.
# ---------------------------------------------------------------------------
@app.on_event("startup")
async def recover_interrupted_scans_on_startup() -> None:
    if not background_work_allowed("startup scan recovery"):
        return
    try:
        from backend.app.core.scan_recovery import recover_interrupted_scans
        recover_interrupted_scans()
    except Exception:
        logging.getLogger("cyphward.scan_recovery").exception(
            "startup scan recovery failed"
        )


_execution_task: asyncio.Task | None = None
_execution_stop: asyncio.Event | None = None


@app.on_event("startup")
async def start_execution_recovery() -> None:
    from backend.app.core.config import EXECUTION_RECOVERY_ENABLED
    if not EXECUTION_RECOVERY_ENABLED:
        set_background_status("recovery", "disabled (CYPHWARD_EXECUTION_RECOVERY_ENABLED=false)")
        return
    if not background_work_allowed("execution recovery loop"):
        set_background_status("recovery", f"refused ({REFUSAL_REASON})")
        return
    from backend.app.core.scan_recovery import recover_scan_queue
    global _execution_task, _execution_stop
    _execution_stop = asyncio.Event()
    _execution_task = asyncio.create_task(recover_scan_queue(_execution_stop))
    track_background_task("recovery", _execution_task)


@app.on_event("shutdown")
async def stop_execution_recovery() -> None:
    if _execution_stop is not None:
        _execution_stop.set()
    if _execution_task is not None:
        _execution_task.cancel()
        await asyncio.gather(_execution_task, return_exceptions=True)


# ---------------------------------------------------------------------------
# In-process daily scan scheduler (06:00 UTC sweep) — backend.app.scheduler
# ---------------------------------------------------------------------------
_scheduler_task: asyncio.Task | None = None
_scheduler_stop: asyncio.Event | None = None
_reminders_task: asyncio.Task | None = None


@app.on_event("startup")
async def warn_if_document_rewording_is_on() -> None:
    from backend.app.compliance import documents as compliance_documents

    compliance_documents.log_model_path_warning()


@app.on_event("startup")
async def start_daily_scan_scheduler() -> None:
    global _scheduler_task, _scheduler_stop
    if not SCHEDULER_ENABLED:
        logging.getLogger("cyphward.scheduler").info(
            "daily scan scheduler disabled (CYPHWARD_SCHEDULER_ENABLED=false)"
        )
        set_background_status("scheduler", "disabled (CYPHWARD_SCHEDULER_ENABLED=false)")
        return
    if not background_work_allowed("daily scan scheduler"):
        set_background_status("scheduler", f"refused ({REFUSAL_REASON})")
        return
    from backend.app.scheduler import daily_scan_scheduler

    _scheduler_stop = asyncio.Event()
    _scheduler_task = asyncio.create_task(daily_scan_scheduler(_scheduler_stop))
    track_background_task("scheduler", _scheduler_task)

    from backend.app.scheduler import compliance_reminders_scheduler

    global _reminders_task
    _reminders_task = asyncio.create_task(compliance_reminders_scheduler(_scheduler_stop))
    track_background_task("compliance_reminders", _reminders_task)


@app.on_event("shutdown")
async def stop_daily_scan_scheduler() -> None:
    if _scheduler_stop is not None:
        _scheduler_stop.set()
    for task in (_scheduler_task, _reminders_task):
        if task is None:
            continue
        try:
            await asyncio.wait_for(task, timeout=5)
        except asyncio.TimeoutError:
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
        except asyncio.CancelledError:
            pass


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("backend.app.main:app", host="0.0.0.0", port=8000, reload=True)
