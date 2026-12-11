"""Apply secret API settings to the host's env file from an SSM SecureString, without printing any value.

Run on the API host (via SSM), inside the API image, as root with the config directory mounted:

    docker run --rm --user 0 -v /etc/cyphward-api:/cfg <image> \\
        python -m backend.app.ops.env_overrides --parameter /cyphward/cutover/api-env --base /cfg/env --out /cfg/env

The parameter holds `KEY=VALUE` lines. Each key replaces its line in the base file (or is appended); every other
line is kept as it is. When the output file already exists it is first copied to `<out>.bak-<UTC timestamp>`. Both
files are written mode 0600, the output atomically. Only key names are printed. Keys the deploy script refuses to
find in the env file (AWS keys, the posture sealing keys) are refused here too.
"""
import argparse
import os
import re
import sys
import tempfile
import unicodedata
from datetime import datetime, timezone
from typing import Any, Dict, List, Mapping, Optional, Tuple

FORBIDDEN = frozenset({"AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "POSTURE_SEAL_PRIVATE_KEYS"})
_KEY = re.compile(r"^[A-Z][A-Z0-9_]*$")
_LINE_KEY = re.compile(r"^\s*([A-Za-z_][A-Za-z0-9_]*)=")


def _unsafe(value: str) -> bool:
    """Control characters (tab excepted) and Unicode line/paragraph separators: docker's env-file parser splits
    only on newline, so anything else that looks like a line break would be kept, or split, inconsistently."""
    return any(c != "\t" and unicodedata.category(c) in ("Cc", "Zl", "Zp") for c in value)


def _check(key: str, value: str, where: str) -> None:
    # Messages never quote text that failed validation: a mangled line can be a connection string.
    if not _KEY.match(key):
        raise ValueError(f"{where}: not an upper-case KEY=VALUE setting.")
    if key in FORBIDDEN:
        raise ValueError(f"{key} must never be stored in the API env file.")
    if _unsafe(value):
        raise ValueError(f"{key}: the value contains a line break or control character.")


def parse_overrides(blob: str) -> Dict[str, str]:
    overrides: Dict[str, str] = {}
    for number, line in enumerate(blob.split("\n"), start=1):  # newline only, as docker reads env files
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        key, sep, value = line.partition("=")
        if not sep:
            raise ValueError(f"line {number}: not an upper-case KEY=VALUE setting.")
        key = key.strip()
        _check(key, value, f"line {number}")
        if key in overrides:
            raise ValueError(f"{key} appears twice.")
        overrides[key] = value
    return overrides


def merge_env(text: str, overrides: Mapping[str, str]) -> Tuple[str, List[str]]:
    for key, value in overrides.items():
        _check(key, value, "an override")
    old: Dict[str, str] = {}
    placed = set()
    lines: List[str] = []
    parts = text.split("\n")  # newline only, as docker reads env files
    for line in [part + "\n" for part in parts[:-1]] + ([parts[-1]] if parts[-1] else []):
        match = _LINE_KEY.match(line)
        key = match.group(1) if match else None
        if key in overrides:
            old.setdefault(key, line.split("=", 1)[1].rstrip("\r\n"))
            if key in placed:
                continue  # a later duplicate would win in an env file: drop it
            placed.add(key)
            lines.append(f"{key}={overrides[key]}\n")
        else:
            lines.append(line)
    if lines and not lines[-1].endswith("\n"):
        lines[-1] += "\n"
    for key, value in overrides.items():
        if key not in placed:
            lines.append(f"{key}={value}\n")
    changed = [k for k, v in overrides.items() if old.get(k) != v]
    return "".join(lines), changed


def _write_private(path: str, data: str) -> None:
    """Write `data` to `path` atomically, mode 0600 from the first byte."""
    directory = os.path.dirname(os.path.abspath(path))
    fd, tmp = tempfile.mkstemp(prefix=".env-", dir=directory)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def main(argv: Optional[List[str]] = None, *, ssm: Any = None) -> int:
    parser = argparse.ArgumentParser(description="Apply API env overrides from an SSM SecureString.")
    parser.add_argument("--parameter", required=True)
    parser.add_argument("--base", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--region", default="af-south-1")
    args = parser.parse_args(argv)
    try:
        if ssm is None:
            import boto3
            ssm = boto3.session.Session().client("ssm", region_name=args.region)
        blob = ssm.get_parameter(Name=args.parameter, WithDecryption=True)["Parameter"]["Value"]
    except Exception as exc:  # never echo the error text: it may quote the request
        print(f"could not read {args.parameter} ({type(exc).__name__})", file=sys.stderr)
        return 1
    try:
        overrides = parse_overrides(blob)
        with open(args.base) as handle:
            merged, changed = merge_env(handle.read(), overrides)
    except (ValueError, OSError) as exc:
        message = str(exc) if isinstance(exc, ValueError) else type(exc).__name__
        print(f"refused: {message}", file=sys.stderr)
        return 1
    if os.path.exists(args.out):
        stamp = datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
        with open(args.out) as handle:
            _write_private(f"{args.out}.bak-{stamp}", handle.read())
    _write_private(args.out, merged)
    print("updated: " + (", ".join(changed) if changed else "(none)"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
