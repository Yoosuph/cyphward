"""CLI entrypoint for the isolated Cyphward Internal Posture collector worker."""
import argparse
import asyncio
import importlib.util
import logging
import os
import signal
import sys

from backend.app.posture import contracts, crypto
from posture_worker.config import load_config
from posture_worker.runner import main_loop

_CLAMPED_THIRD_PARTY_LOGGERS = (
    "botocore",
    "boto3",
    "s3transfer",
    "urllib3",
    "httpx",
    "httpcore",
)


def configure_logging(level_name: str) -> None:
    """Configure worker logging while keeping third-party HTTP/SDK loggers clamped to WARNING.

    Prevents `POSTURE_LOG_LEVEL=DEBUG` from ever dumping live AWS STS temporary
    credentials, ExternalIds, IAM Credential Report CSVs, or Graph URLs via
    botocore/httpx wire debug loggers.
    """
    level = getattr(logging, (level_name or "INFO").upper(), logging.INFO)
    logging.basicConfig(
        level=logging.WARNING,
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    logging.getLogger("cyphward.posture").setLevel(level)
    for name in _CLAMPED_THIRD_PARTY_LOGGERS:
        lg = logging.getLogger(name)
        lg.setLevel(logging.WARNING)
        lg.propagate = True


def _run_smoke(*, strict_isolation: bool = False) -> int:
    """Offline startup self-check used by CI and container health verification."""
    pub, priv = crypto.generate_keypair("smoke-k1")
    org_id = "11111111-1111-4111-8111-111111111111"
    conn_id = "22222222-2222-4222-8222-222222222222"
    sealed = crypto.seal_secret(
        "smoke-secret-value",
        org_id=org_id,
        connection_id=conn_id,
        provider="microsoft_365",
        public_key_spec=pub,
    )
    unsealed = crypto.unseal_secret(
        sealed,
        org_id=org_id,
        connection_id=conn_id,
        provider="microsoft_365",
        private_keys_spec=priv,
    )
    if unsealed != "smoke-secret-value":
        raise SystemExit("Crypto round-trip failed.")

    if len(contracts.CHECK_CATALOG) != 18:
        raise SystemExit(f"Unexpected check catalog size: {len(contracts.CHECK_CATALOG)}")

    if strict_isolation:
        for forbidden in (
            "fastapi",
            "psycopg",
            "psycopg2",
            "playwright",
            "backend.app.api",
            "backend.app.core",
            "backend.app.posture.store",
            "shared",
        ):
            if importlib.util.find_spec(forbidden) is not None:
                raise SystemExit(f"Isolation violation: forbidden module '{forbidden}' is present in posture image.")
        for required in ("boto3", "httpx", "pydantic", "cryptography"):
            if importlib.util.find_spec(required) is None:
                raise SystemExit(f"Missing required worker dependency '{required}'.")

    print(f"posture-worker smoke OK (protocol=v{contracts.POSTURE_PROTOCOL_VERSION}, checks={len(contracts.CHECK_CATALOG)})")
    return 0


def _generate_keypair(kid: str) -> int:
    try:
        pub, priv = crypto.generate_keypair(kid)
    except ValueError as exc:
        raise SystemExit(f"Invalid key id: {exc}") from exc
    print(f"POSTURE_SEAL_PUBLIC_KEY={pub}")
    print(f"POSTURE_SEAL_PRIVATE_KEYS={priv}")
    return 0


def main() -> None:
    parser = argparse.ArgumentParser(description="Cyphward isolated Internal Posture worker")
    parser.add_argument("--once", action="store_true", help="Claim at most one job, then exit.")
    parser.add_argument("--smoke", action="store_true", help="Run offline crypto/contract self-check and exit.")
    parser.add_argument(
        "--strict-isolation",
        action="store_true",
        help="With --smoke, assert boto3 is present and FastAPI/psycopg/Core modules are absent (for container verification).",
    )
    parser.add_argument(
        "--generate-keypair",
        metavar="KID",
        help="Generate an X25519 POSTURE_SEAL_PUBLIC_KEY / POSTURE_SEAL_PRIVATE_KEYS pair for the given key ID.",
    )
    args = parser.parse_args()

    if args.generate_keypair:
        sys.exit(_generate_keypair(args.generate_keypair))
    if args.smoke:
        sys.exit(_run_smoke(strict_isolation=args.strict_isolation))

    cfg = load_config(require=True)
    # Belt-and-braces secret env cleanup (load_config already pops them).
    os.environ.pop("POSTURE_WORKER_API_KEY", None)
    os.environ.pop("POSTURE_SEAL_PRIVATE_KEYS", None)

    configure_logging(cfg.log_level)

    async def _serve() -> None:
        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(sig, stop.set)
            except NotImplementedError:
                pass
        await main_loop(cfg, once=args.once, stop_event=stop)

    asyncio.run(_serve())


if __name__ == "__main__":
    main()
