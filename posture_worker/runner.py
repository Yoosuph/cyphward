"""Isolated Internal Posture worker loop: claim one run, collect read-only posture, report, repeat.

Security invariants:
- Re-validates every claimed job before touching AWS STS or Microsoft Graph.
- Heartbeats the active run in the background; immediately stops work via
  cancellation + cooperative `threading.Event` if Core revokes the lease
  (HTTP 409 `JobLost`) or if `run_timeout_seconds` fires.
- Runs blocking AWS boto3 calls in a worker thread (`asyncio.to_thread`) with
  cooperative cancellation so heartbeats and timeout enforcement stay responsive
  and disconnected customer accounts stop being queried promptly.
- Never logs raw tracebacks, decrypted secrets, OAuth tokens, or claim tokens.
"""
import asyncio
import contextlib
import logging
import random
import threading
import time
from typing import Callable, Optional
from uuid import UUID

import httpx

from backend.app.posture import contracts, crypto
from posture_worker.aws_collector import AwsSessionFactory, Boto3SessionFactory, collect_aws
from posture_worker.client import CoreClient, CoreError, JobLost
from posture_worker.config import PostureWorkerConfig
from posture_worker.errors import CollectorError
from posture_worker.m365_collector import collect_m365

logger = logging.getLogger("cyphward.posture.runner")
_CANCEL_CLEANUP_WAIT_SECONDS = 5.0
_MIN_CLAIM_PACING_SECONDS = 1.0


class InvalidJob(Exception):
    """Claimed job failed defense-in-depth validation on the worker."""


def validate_job(job: contracts.PostureJob, *, collector_account_id: str = "") -> None:
    """Defense-in-depth verification on top of Core's claim validation."""
    if job.version != contracts.POSTURE_PROTOCOL_VERSION:
        raise InvalidJob("Unsupported posture protocol version.")
    cfg = job.config or {}
    if not isinstance(cfg, dict):
        raise InvalidJob("Job configuration must be an object.")

    if job.provider == "aws":
        if job.secret_ciphertext is not None:
            raise InvalidJob("AWS jobs must never carry encrypted secrets.")
        if not job.external_id or not job.external_id.startswith("cw-ext-") or len(job.external_id) < 20:
            raise InvalidJob("AWS job is missing a valid server-minted ExternalId.")
        try:
            acct, _ = contracts.parse_aws_role_arn(str(cfg.get("role_arn") or ""))
            raw_regions = cfg.get("regions")
            if not isinstance(raw_regions, list) or not all(isinstance(r, str) for r in raw_regions):
                raise ValueError("AWS regions must be a non-empty list of region strings.")
            contracts.validate_aws_regions(raw_regions)
        except ValueError as exc:
            raise InvalidJob(str(exc)) from exc
        if collector_account_id and acct == collector_account_id:
            raise InvalidJob("AWS role ARN must not target the collector's own AWS account.")
        cfg_acct = str(cfg.get("account_id") or "").strip()
        if cfg_acct and cfg_acct != acct:
            raise InvalidJob("AWS config account_id does not match role_arn.")
        return

    if job.provider == "microsoft_365":
        for field in ("tenant_id", "client_id"):
            val = cfg.get(field)
            if not isinstance(val, str):
                raise InvalidJob(f"Invalid Microsoft 365 {field}.")
            try:
                UUID(val.strip())
            except ValueError as exc:
                raise InvalidJob(f"Invalid Microsoft 365 {field}.") from exc
        if not job.secret_ciphertext or not job.secret_ciphertext.startswith(f"{crypto.ENVELOPE_PREFIX}:"):
            raise InvalidJob("Microsoft 365 job is missing a valid sealed secret envelope.")
        return

    raise InvalidJob(f"Unsupported posture provider '{job.provider}'.")


def _consume_task_exception(task: asyncio.Task) -> None:
    """Prevent 'Task exception was never retrieved' logs (which include raw tracebacks)."""
    if task.cancelled():
        return
    try:
        task.exception()
    except Exception:  # noqa: BLE001
        pass


async def _cancel_and_cleanup_work(work_task: asyncio.Task, cancel_event: threading.Event, is_threaded: bool) -> None:
    """Signal cooperative cancellation, cancel the asyncio task, and await bounded cleanup."""
    cancel_event.set()
    if not work_task.done():
        work_task.cancel()
    if work_task.done():
        _consume_task_exception(work_task)
        return
    if is_threaded:
        # Threads cannot be forcefully interrupted mid-socket; wait briefly for cooperative exit,
        # and attach a done callback so an eventual exception is never logged with a raw traceback.
        work_task.add_done_callback(_consume_task_exception)
        with contextlib.suppress(asyncio.TimeoutError, asyncio.CancelledError, Exception):
            await asyncio.wait_for(asyncio.shield(work_task), timeout=_CANCEL_CLEANUP_WAIT_SECONDS)
    else:
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await work_task


async def _stop_heartbeat(heartbeat: asyncio.Task) -> None:
    if not heartbeat.done():
        heartbeat.cancel()
    with contextlib.suppress(asyncio.CancelledError, Exception):
        await heartbeat


async def _report_failure(
    client: CoreClient,
    job: contracts.PostureJob,
    error_code: str,
    summary: str,
    *,
    permanent: bool = False,
) -> str:
    logger.info("run=%s provider=%s failed code=%s permanent=%s", job.run_id, job.provider, error_code, permanent)
    try:
        await client.fail(job, error_code, summary, permanent=permanent)
    except JobLost:
        return "lost"
    return "failed"


async def run_job(
    client: CoreClient,
    job: contracts.PostureJob,
    cfg: PostureWorkerConfig,
    *,
    aws_session_factory: Optional[AwsSessionFactory] = None,
    m365_transport: Optional[httpx.AsyncBaseTransport] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> str:
    """Process one claimed posture run; returns 'completed', 'failed', or 'lost'."""
    lost = asyncio.Event()
    cancel_event = threading.Event()
    is_threaded = job.provider == "aws"

    async def beat() -> None:
        while True:
            await asyncio.sleep(cfg.heartbeat_seconds)
            try:
                await client.heartbeat(job)
            except JobLost:
                lost.set()
                cancel_event.set()
                return
            except CoreError as exc:
                logger.warning("run=%s heartbeat failed (%s); will retry", job.run_id, exc)
            except Exception as exc:  # noqa: BLE001 - never let heartbeat fault mask run completion
                logger.warning("run=%s heartbeat error (%s); will retry", job.run_id, type(exc).__name__)

    heartbeat = asyncio.create_task(beat())
    work_task: Optional[asyncio.Task] = None
    try:
        try:
            validate_job(job, collector_account_id=cfg.collector_account_id)
        except InvalidJob as exc:
            await _stop_heartbeat(heartbeat)
            return await _report_failure(client, job, "invalid_job", str(exc), permanent=True)

        async def _collect() -> contracts.RunCompletionPayload:
            if job.provider == "aws":
                factory = aws_session_factory or Boto3SessionFactory(sts_region=cfg.sts_region)
                return await asyncio.to_thread(
                    collect_aws,
                    job,
                    session_factory=factory,
                    sleep_fn=sleep_fn,
                    cancel_event=cancel_event,
                    collector_account_id=cfg.collector_account_id,
                )
            if job.provider == "microsoft_365":
                return await collect_m365(
                    job, private_keys_spec=cfg.private_keys_spec, transport=m365_transport
                )
            raise CollectorError("invalid_provider", "Unsupported posture provider.", permanent=True)

        work_task = asyncio.create_task(_collect())
        lost_task = asyncio.create_task(lost.wait())
        try:
            done, _ = await asyncio.wait(
                {work_task, lost_task},
                timeout=job.limits.run_timeout_seconds,
                return_when=asyncio.FIRST_COMPLETED,
            )
        finally:
            if not lost_task.done():
                lost_task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await lost_task

        if lost_task in done and lost.is_set():
            await _cancel_and_cleanup_work(work_task, cancel_event, is_threaded)
            return "lost"

        if work_task not in done:
            await _stop_heartbeat(heartbeat)
            await _cancel_and_cleanup_work(work_task, cancel_event, is_threaded)
            return await _report_failure(
                client,
                job,
                "run_timeout",
                f"Collection exceeded the {job.limits.run_timeout_seconds}-second run limit.",
                permanent=False,
            )

        # Stop heartbeat cleanly before submitting terminal state so completion never races a heartbeat.
        await _stop_heartbeat(heartbeat)
        if lost.is_set():
            _consume_task_exception(work_task)
            return "lost"

        try:
            payload = work_task.result()
            validated = contracts.RunCompletionPayload.model_validate(payload.model_dump(mode="json"))
        except asyncio.CancelledError:
            raise
        except CollectorError as exc:
            return await _report_failure(client, job, exc.error_code, exc.summary, permanent=exc.permanent)
        except ValueError as exc:
            logger.warning("run=%s provider=%s local validation failed: %s", job.run_id, job.provider, type(exc).__name__)
            return await _report_failure(
                client,
                job,
                "invalid_result",
                "Collected posture result failed local schema validation.",
                permanent=False,
            )
        except Exception as exc:  # noqa: BLE001 - isolate per-run faults; never dump tracebacks/locals
            logger.error("run=%s provider=%s unexpected collector error: %s", job.run_id, job.provider, type(exc).__name__)
            return await _report_failure(
                client,
                job,
                "unexpected_collector_error",
                f"Unexpected {type(exc).__name__} during posture collection.",
                permanent=False,
            )

        try:
            await client.complete(job, validated)
        except JobLost:
            return "lost"
        except ValueError as exc:
            logger.warning("run=%s payload size/encoding failed: %s", job.run_id, type(exc).__name__)
            return await _report_failure(
                client, job, "payload_too_large", "Collected posture payload exceeded transport size limits.", permanent=False
            )
        return "completed"
    except asyncio.CancelledError:
        if work_task is not None:
            await _cancel_and_cleanup_work(work_task, cancel_event, is_threaded)
        raise
    finally:
        cancel_event.set()
        await _stop_heartbeat(heartbeat)


async def _sleep_or_stop(stop: asyncio.Event, seconds: float) -> None:
    if seconds <= 0:
        return
    try:
        await asyncio.wait_for(stop.wait(), timeout=seconds)
    except asyncio.TimeoutError:
        pass


async def main_loop(
    cfg: PostureWorkerConfig,
    *,
    once: bool = False,
    stop_event: Optional[asyncio.Event] = None,
    client: Optional[CoreClient] = None,
) -> None:
    owns_client = client is None
    active_client = client or CoreClient(cfg)
    stop = stop_event or asyncio.Event()
    try:
        while not stop.is_set():
            job: Optional[contracts.PostureJob] = None
            retry_after: Optional[float] = None
            claim_started = time.monotonic()
            try:
                job = await active_client.claim()
            except CoreError as exc:
                retry_after = exc.retry_after
                logger.warning("claim failed: %s", exc)
            except Exception as exc:  # noqa: BLE001 - worker must stay alive across transient claim faults
                logger.error("claim crashed: %s", type(exc).__name__)

            if job is not None:
                try:
                    outcome = await run_job(active_client, job, cfg)
                except CoreError as exc:
                    outcome = "error"
                    logger.warning("run=%s could not report to Core: %s", job.run_id, exc)
                except Exception as exc:  # noqa: BLE001 - lease expiry will recover
                    outcome = "error"
                    logger.error("run=%s crashed: %s", job.run_id, type(exc).__name__)
                logger.info("run=%s provider=%s kind=%s outcome=%s", job.run_id, job.provider, job.kind, outcome)
                if once:
                    return
                # Respect Core's minimum claim interval so rapid jobs never trip HTTP 429.
                elapsed = time.monotonic() - claim_started
                if elapsed < _MIN_CLAIM_PACING_SECONDS:
                    await _sleep_or_stop(stop, _MIN_CLAIM_PACING_SECONDS - elapsed)
                continue

            if once:
                return
            wait_seconds = retry_after if retry_after is not None else cfg.poll_interval_seconds + random.uniform(0, 3)
            await _sleep_or_stop(stop, wait_seconds)
    finally:
        if owns_client:
            await active_client.aclose()
