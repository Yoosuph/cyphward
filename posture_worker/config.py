"""Isolated Internal Posture worker configuration.

Security invariants:
- Secrets (`POSTURE_WORKER_API_KEY`, `POSTURE_SEAL_PRIVATE_KEYS`) are read from
  mounted secret files (`*_FILE`) when configured, and always popped from
  `os.environ` before any collector runs.
- `POSTURE_CORE_URL` must use `https://` (plain `http://` is permitted only for
  loopback addresses in local testing) and must not embed credentials, query
  strings, or fragments.
- `POSTURE_SEAL_PRIVATE_KEYS` is validated immediately at startup (fail closed
  on malformed key material or duplicate key IDs).
"""
from dataclasses import dataclass, field
import os
import socket
from urllib.parse import urlsplit

from backend.app.posture import contracts, crypto

_ALLOWED_LOG_LEVELS = frozenset({"CRITICAL", "ERROR", "WARNING", "INFO", "DEBUG"})


@dataclass(frozen=True)
class PostureWorkerConfig:
    core_url: str
    api_key: str = field(repr=False)
    private_keys_spec: str = field(repr=False)
    worker_id: str
    sts_region: str = "af-south-1"
    collector_account_id: str = ""
    poll_interval_seconds: int = 20
    heartbeat_seconds: int = 20
    http_timeout_seconds: int = 30
    log_level: str = "INFO"


def _read_secret(file_env: str, raw_env: str, *, label: str) -> str:
    """Read a secret from `<file_env>` or `<raw_env>`, always removing `<raw_env>` from os.environ."""
    raw_val = os.environ.pop(raw_env, "").strip()
    path = os.environ.get(file_env, "").strip()
    if path:
        try:
            with open(path, encoding="utf-8") as handle:
                return handle.read().strip()
        except OSError as exc:
            raise SystemExit(f"{file_env} ({label}) cannot be read (fail closed).") from exc
    return raw_val


def _parse_int(env_name: str, default: int, *, minimum: int, maximum: int) -> int:
    raw = os.getenv(env_name, "").strip()
    if not raw:
        return default
    try:
        val = int(raw)
    except ValueError as exc:
        raise SystemExit(f"{env_name} must be an integer (fail closed).") from exc
    return max(minimum, min(maximum, val))


def load_config(require: bool = True) -> PostureWorkerConfig:
    api_key = _read_secret("POSTURE_WORKER_API_KEY_FILE", "POSTURE_WORKER_API_KEY", label="worker API key")
    private_keys = _read_secret(
        "POSTURE_SEAL_PRIVATE_KEYS_FILE", "POSTURE_SEAL_PRIVATE_KEYS", label="unsealing private keys"
    )
    allow_no_unseal = os.getenv("POSTURE_ALLOW_NO_UNSEAL_KEYS", "0").strip() == "1"

    worker_id = (os.getenv("POSTURE_WORKER_ID", "").strip() or socket.gethostname())[:64]
    sts_region = os.getenv("POSTURE_AWS_STS_REGION", "af-south-1").strip().lower()
    collector_acct = os.getenv("POSTURE_AWS_COLLECTOR_ACCOUNT_ID", "").strip()
    raw_log_level = os.getenv("POSTURE_LOG_LEVEL", "INFO").strip().upper() or "INFO"
    log_level = raw_log_level if raw_log_level in _ALLOWED_LOG_LEVELS else "INFO"

    cfg = PostureWorkerConfig(
        core_url=os.getenv("POSTURE_CORE_URL", "").strip().rstrip("/"),
        api_key=api_key,
        private_keys_spec=private_keys,
        worker_id=worker_id,
        sts_region=sts_region,
        collector_account_id=collector_acct,
        poll_interval_seconds=_parse_int("POSTURE_POLL_INTERVAL_SECONDS", 20, minimum=5, maximum=300),
        heartbeat_seconds=_parse_int("POSTURE_HEARTBEAT_SECONDS", 20, minimum=5, maximum=60),
        http_timeout_seconds=_parse_int("POSTURE_HTTP_TIMEOUT_SECONDS", 30, minimum=5, maximum=60),
        log_level=log_level,
    )

    if collector_acct and not contracts.AWS_ACCOUNT_ID_RE.match(collector_acct):
        raise SystemExit("POSTURE_AWS_COLLECTOR_ACCOUNT_ID must be a 12-digit AWS account ID (fail closed).")

    if require:
        if not cfg.core_url or not cfg.api_key:
            raise SystemExit(
                "POSTURE_CORE_URL and POSTURE_WORKER_API_KEY (or POSTURE_WORKER_API_KEY_FILE) "
                "are required (fail closed)."
            )
        if contracts.contains_control_chars(cfg.core_url):
            raise SystemExit("POSTURE_CORE_URL must not contain control characters (fail closed).")
        try:
            parts = urlsplit(cfg.core_url)
            _ = parts.port
        except ValueError as exc:
            raise SystemExit("POSTURE_CORE_URL is malformed (fail closed).") from exc
        local = parts.hostname in ("localhost", "127.0.0.1", "::1")
        if parts.scheme != "https" and not (parts.scheme == "http" and local):
            raise SystemExit("POSTURE_CORE_URL must use https (http is accepted for localhost only).")
        if parts.username is not None or parts.password is not None or not parts.hostname:
            raise SystemExit("POSTURE_CORE_URL must not contain embedded credentials.")
        if parts.query or parts.fragment:
            raise SystemExit("POSTURE_CORE_URL must not include query or fragment components.")
        if (
            not cfg.worker_id
            or contracts.contains_control_chars(cfg.worker_id)
            or cfg.worker_id == "core-recovery"
            or cfg.worker_id.startswith("local:")
        ):
            raise SystemExit("POSTURE_WORKER_ID is missing, invalid, or uses a reserved prefix (fail closed).")
        if cfg.sts_region not in contracts.AWS_ALLOWED_REGIONS:
            raise SystemExit(f"POSTURE_AWS_STS_REGION '{cfg.sts_region}' is not an allowed AWS region (fail closed).")
        if cfg.private_keys_spec:
            try:
                crypto._parse_private_keys(cfg.private_keys_spec)
            except crypto.PostureCryptoNotConfigured as exc:
                raise SystemExit(f"POSTURE_SEAL_PRIVATE_KEYS is invalid: {exc}") from exc
        elif not allow_no_unseal:
            raise SystemExit(
                "POSTURE_SEAL_PRIVATE_KEYS (or POSTURE_SEAL_PRIVATE_KEYS_FILE) is required. "
                "Set POSTURE_ALLOW_NO_UNSEAL_KEYS=1 only for AWS-only workers (fail closed)."
            )
    elif cfg.private_keys_spec:
        try:
            crypto._parse_private_keys(cfg.private_keys_spec)
        except crypto.PostureCryptoNotConfigured as exc:
            raise SystemExit(f"POSTURE_SEAL_PRIVATE_KEYS is invalid: {exc}") from exc

    return cfg
