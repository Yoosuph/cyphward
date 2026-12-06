#!/usr/bin/env python3
"""Trigger and wait for an EC2 deployment via AWS Systems Manager (SSM).

Used by `.github/workflows/deploy-aws.yml` with short-lived GitHub OIDC credentials.
Only allowlisted deployment targets and validated 40-char git commit SHAs are accepted.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time
from typing import Dict, List, Tuple

SHA_RE = re.compile(r"\A[0-9a-f]{40}\Z")
INSTANCE_ID_RE = re.compile(r"\Ai-[0-9a-f]{8,17}\Z")
REGION_RE = re.compile(r"\A[a-z]{2}(?:-[a-z]+)+-[0-9]+\Z")

# Target -> (repo_dir on EC2, script relative path, host lock name)
# posture and browser share cyphward-browser-aws, so they share one host lock.
TARGETS: Dict[str, Tuple[str, str, str]] = {
    "api": ("/home/ubuntu/api-src", "scripts/deploy/deploy-api.sh", "api-host"),
    "scanner": ("/opt/cyphward-scanner", "scripts/deploy/deploy-scanner.sh", "scanner-host"),
    "posture": ("/home/ubuntu/posture-src", "scripts/deploy/deploy-posture.sh", "browser-host"),
    "browser": ("/home/ubuntu/cyphward", "scripts/deploy/deploy-browser.sh", "browser-host"),
}

# Do NOT include "Cancelling" — wait until SSM reaches a real final state so lock release and stderr finish.
TERMINAL_STATUSES = {"Success", "Cancelled", "TimedOut", "Failed"}
AWS_CLI_TIMEOUT_SECONDS = 60
MAX_CONSECUTIVE_POLL_ERRORS = 5


def validate_inputs(target: str, sha: str, instance_id: str, region: str) -> Tuple[str, str, str]:
    if target not in TARGETS:
        raise ValueError(f"Unsupported deploy target: {target!r} (allowed: {sorted(TARGETS)})")
    if not SHA_RE.fullmatch(sha):
        raise ValueError(f"Invalid git SHA (must be 40 lowercase hex chars): {sha!r}")
    if not INSTANCE_ID_RE.fullmatch(instance_id):
        raise ValueError(f"Invalid EC2 instance ID: {instance_id!r}")
    if not REGION_RE.fullmatch(region):
        raise ValueError(f"Invalid AWS region: {region!r}")
    return TARGETS[target]


def build_remote_commands(
    target: str,
    sha: str,
    *,
    allow_rollback: bool = False,
    lock_wait_seconds: int = 900,
) -> List[str]:
    if target not in TARGETS:
        raise ValueError(f"Unsupported deploy target: {target!r}")
    if not SHA_RE.fullmatch(sha):
        raise ValueError(f"Invalid git SHA: {sha!r}")
    repo_dir, script_rel, lock_name = TARGETS[target]
    rollback_flag = " --allow-rollback" if allow_rollback else ""
    # AWS-RunShellScript runs under /bin/sh (dash on Ubuntu), so outer commands must be POSIX sh.
    return [
        "set -eu",
        "install -d -m 0700 -o root -g root /run/cyphward-deploy",
        f"flock -w {int(lock_wait_seconds)} /run/cyphward-deploy/{lock_name}.lock /usr/bin/env bash -s <<'CYPHWARD_DEPLOY_EOF'",
        "set -euo pipefail",
        f"sudo -Hu ubuntu git -C {repo_dir} fetch origin main",
        f"if ! sudo -Hu ubuntu git -C {repo_dir} cat-file -e {sha}^{{commit}} 2>/dev/null; then sudo -Hu ubuntu git -C {repo_dir} fetch origin {sha}; fi",
        'STAGE_SCRIPT=$(mktemp /run/cyphward-deploy/script.XXXXXX)',
        "trap 'rm -f \"$STAGE_SCRIPT\"' EXIT",
        f'sudo -Hu ubuntu git -C {repo_dir} show {sha}:{script_rel} > "$STAGE_SCRIPT"',
        'chmod 0700 "$STAGE_SCRIPT"',
        f'bash "$STAGE_SCRIPT" {sha}{rollback_flag}',
        "CYPHWARD_DEPLOY_EOF",
    ]


def _run_aws(args: List[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["aws", *args],
        capture_output=True,
        text=True,
        check=False,
        timeout=AWS_CLI_TIMEOUT_SECONDS,
    )


def send_and_wait(
    *,
    target: str,
    sha: str,
    instance_id: str,
    region: str,
    timeout_seconds: int = 900,
    delivery_timeout_seconds: int = 120,
    poll_interval: int = 10,
    allow_rollback: bool = False,
) -> int:
    validate_inputs(target, sha, instance_id, region)
    if timeout_seconds < 60 or timeout_seconds > 3600:
        raise ValueError(f"timeout_seconds must be between 60 and 3600, got {timeout_seconds}")
    commands = build_remote_commands(
        target,
        sha,
        allow_rollback=allow_rollback,
        lock_wait_seconds=timeout_seconds,
    )

    try:
        send = _run_aws(
            [
                "ssm",
                "send-command",
                "--region",
                region,
                "--document-name",
                "AWS-RunShellScript",
                "--instance-ids",
                instance_id,
                "--timeout-seconds",
                str(delivery_timeout_seconds),
                "--comment",
                f"Deploy cyphward-{target} @ {sha[:7]}",
                "--parameters",
                json.dumps(
                    {
                        "commands": commands,
                        "executionTimeout": [str(timeout_seconds)],
                    }
                ),
                "--query",
                "Command.CommandId",
                "--output",
                "text",
            ]
        )
    except subprocess.TimeoutExpired:
        print("ERROR: aws ssm send-command timed out", file=sys.stderr)
        return 1

    if send.returncode != 0:
        print(f"ERROR: aws ssm send-command failed:\n{send.stderr}", file=sys.stderr)
        return 1

    command_id = send.stdout.strip()
    print(f"Started SSM deploy target={target} instance={instance_id} sha={sha[:7]} command_id={command_id}")

    deadline = time.monotonic() + timeout_seconds + delivery_timeout_seconds + 60
    invocation_wait_deadline = time.monotonic() + 45
    last_status = None
    consecutive_errors = 0

    while time.monotonic() < deadline:
        time.sleep(poll_interval)
        try:
            inv = _run_aws(
                [
                    "ssm",
                    "get-command-invocation",
                    "--region",
                    region,
                    "--command-id",
                    command_id,
                    "--instance-id",
                    instance_id,
                    "--output",
                    "json",
                ]
            )
        except subprocess.TimeoutExpired:
            consecutive_errors += 1
            print(
                f"WARN: aws ssm get-command-invocation timed out ({consecutive_errors}/{MAX_CONSECUTIVE_POLL_ERRORS})",
                file=sys.stderr,
            )
            if consecutive_errors >= MAX_CONSECUTIVE_POLL_ERRORS:
                return 1
            continue

        if inv.returncode != 0:
            if "InvocationDoesNotExist" in inv.stderr and time.monotonic() < invocation_wait_deadline:
                continue
            consecutive_errors += 1
            print(
                f"WARN: aws ssm get-command-invocation error ({consecutive_errors}/{MAX_CONSECUTIVE_POLL_ERRORS}): "
                f"{inv.stderr.strip()}",
                file=sys.stderr,
            )
            if consecutive_errors >= MAX_CONSECUTIVE_POLL_ERRORS:
                print("ERROR: Exceeded max consecutive SSM polling errors", file=sys.stderr)
                return 1
            continue

        consecutive_errors = 0
        data = json.loads(inv.stdout)
        status = str(data.get("Status") or "")
        if status != last_status:
            print(f"SSM status: {status} ({data.get('StatusDetails', '')})")
            last_status = status

        if status in TERMINAL_STATUSES:
            stdout = (data.get("StandardOutputContent") or "").strip()
            stderr = (data.get("StandardErrorContent") or "").strip()
            response_code = data.get("ResponseCode")
            if stdout:
                print("=== Remote stdout ===")
                print(stdout)
            if stderr:
                print("=== Remote stderr ===", file=sys.stderr)
                print(stderr, file=sys.stderr)
            if "---output truncated---" in stdout or "---output truncated---" in stderr:
                print(
                    "WARN: SSM truncated remote output; check /var/log/cyphward-deploy/ on the host for full logs.",
                    file=sys.stderr,
                )
            if status == "Success" and response_code == 0:
                print(f"SSM_DEPLOY_SUCCESS target={target} sha={sha[:7]}")
                return 0
            print(
                f"ERROR: SSM deploy failed target={target} status={status} response_code={response_code}",
                file=sys.stderr,
            )
            return 1

    print(f"ERROR: Timed out waiting for SSM command {command_id}", file=sys.stderr)
    return 1


def main(argv: List[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Deploy a Cyphward EC2 service over AWS SSM")
    parser.add_argument("--target", required=True, choices=sorted(TARGETS))
    parser.add_argument("--sha", required=True, help="40-character lowercase git commit SHA")
    parser.add_argument("--instance-id", required=True, help="Target EC2 instance ID")
    parser.add_argument("--region", required=True, help="AWS region (e.g. af-south-1)")
    parser.add_argument("--timeout-seconds", type=int, default=900)
    parser.add_argument("--delivery-timeout-seconds", type=int, default=120)
    parser.add_argument("--poll-interval", type=int, default=10)
    parser.add_argument("--allow-rollback", action="store_true", default=False)
    args = parser.parse_args(argv)
    return send_and_wait(
        target=args.target,
        sha=args.sha,
        instance_id=args.instance_id,
        region=args.region,
        timeout_seconds=args.timeout_seconds,
        delivery_timeout_seconds=args.delivery_timeout_seconds,
        poll_interval=args.poll_interval,
        allow_rollback=args.allow_rollback,
    )


if __name__ == "__main__":
    raise SystemExit(main())
