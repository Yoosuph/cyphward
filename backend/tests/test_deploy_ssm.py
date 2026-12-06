"""Unit and static validation tests for AWS SSM deployment automation."""

from __future__ import annotations

import importlib.util
import json
import pathlib
import re
import subprocess
import types
import yaml
import pytest

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
DEPLOY_DIR = REPO_ROOT / "scripts" / "deploy"
WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "deploy-aws.yml"


def _load_ssm_module() -> types.ModuleType:
    spec = importlib.util.spec_from_file_location("run_ssm_deploy", DEPLOY_DIR / "run-ssm-deploy.py")
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_deploy_shell_scripts_pass_bash_syntax_and_safety_checks() -> None:
    scripts = sorted(DEPLOY_DIR.glob("deploy-*.sh"))
    assert [s.name for s in scripts] == [
        "deploy-api.sh",
        "deploy-browser.sh",
        "deploy-posture.sh",
        "deploy-scanner.sh",
    ]
    for script in scripts:
        res = subprocess.run(["bash", "-n", str(script)], capture_output=True, text=True)
        assert res.returncode == 0, f"{script.name} failed bash -n: {res.stderr}"
        text = script.read_text(encoding="utf-8")
        # Must never trip set -e on systemctl restart before rollback can run.
        assert "if ! systemctl restart " in text, f"{script.name} must guard systemctl restart for rollback"
        assert "sudo -Hu ubuntu" in text, f"{script.name} must use sudo -Hu ubuntu"
        assert "--network none" in text, f"{script.name} offline smoke tests must pass --network none"
        assert "journalctl -u " in text, f"{script.name} must capture journalctl diagnostics on failure"
        assert "ROLLBACK_FAILED" in text, f"{script.name} must verify rollback status"
        assert 'git -C "$REPO_DIR" archive' in text, f"{script.name} must stage clean git archive"
        assert "/run/cyphward-deploy" in text and 'install -d -m 0700 -o root -g root "$STATE_DIR" "$LOG_DIR" /run/cyphward-deploy' in text, (
            f"{script.name} must ensure /run/cyphward-deploy exists for standalone execution"
        )


def test_dockerfiles_and_dockerignore_hardening() -> None:
    api_df = (REPO_ROOT / "Dockerfile.api").read_text(encoding="utf-8")
    assert "FROM python:3.14.3-slim-bookworm" in api_df
    assert "USER 10001:10001" in api_df
    assert "chmod -R a-w /opt/render/project/src" in api_df
    assert "${PORT:-8000}" in api_df
    assert "COPY . ." not in api_df

    api_ignore = (REPO_ROOT / "Dockerfile.api.dockerignore").read_text(encoding="utf-8")
    assert "\n*\n" in f"\n{api_ignore}"
    assert "backend/tests/" in api_ignore

    scanner_df = (REPO_ROOT / "Dockerfile.scanner").read_text(encoding="utf-8")
    assert "USER 10001:10001" in scanner_df
    assert "chmod -R a-w /opt/cyphward-scanner" in scanner_df
    assert (REPO_ROOT / "Dockerfile.scanner.dockerignore").exists()


def test_ssm_deploy_validates_inputs_strictly_including_trailing_newlines() -> None:
    mod = _load_ssm_module()
    valid_sha = "a" * 40
    assert mod.validate_inputs("api", valid_sha, "i-03c01051773be8ef7", "af-south-1") == (
        "/home/ubuntu/api-src",
        "scripts/deploy/deploy-api.sh",
        "api-host",
    )
    # Multi-segment regions like us-gov-west-1 must be accepted.
    assert mod.validate_inputs("posture", valid_sha, "i-067bab557421a7f69", "us-gov-west-1")[2] == "browser-host"
    # Browser and posture must share one host lock.
    assert mod.TARGETS["posture"][2] == mod.TARGETS["browser"][2] == "browser-host"

    with pytest.raises(ValueError, match="Unsupported deploy target"):
        mod.validate_inputs("db", valid_sha, "i-03c01051773be8ef7", "af-south-1")

    for bad_sha in ("", "short", "A" * 40, valid_sha + "\n", valid_sha + ";id", "z" * 40):
        with pytest.raises(ValueError, match="Invalid git SHA"):
            mod.validate_inputs("api", bad_sha, "i-03c01051773be8ef7", "af-south-1")

    for bad_instance in ("", "i-123", "i-03c01051773be8ef7\n", "i-03c01051773be8ef7;rm -rf /", "ec2-12345678"):
        with pytest.raises(ValueError, match="Invalid EC2 instance ID"):
            mod.validate_inputs("api", valid_sha, bad_instance, "af-south-1")

    for bad_region in ("", "af-south-1\n", "af-south-1;id", "AF-SOUTH-1"):
        with pytest.raises(ValueError, match="Invalid AWS region"):
            mod.validate_inputs("api", valid_sha, "i-03c01051773be8ef7", bad_region)


def test_ssm_remote_commands_pass_posix_sh_and_bash_syntax_checks() -> None:
    mod = _load_ssm_module()
    sha = "8b4382e" + "0" * 33
    for target in mod.TARGETS:
        cmds = mod.build_remote_commands(target, sha, allow_rollback=(target == "api"))
        script = "\n".join(cmds) + "\n"
        # AWS-RunShellScript runs under /bin/sh (dash on Ubuntu) — must pass POSIX sh -n!
        sh_res = subprocess.run(["sh", "-n"], input=script, capture_output=True, text=True)
        assert sh_res.returncode == 0, f"POSIX sh -n failed for {target}: {sh_res.stderr}"
        assert cmds[0] == "set -eu"
        assert "install -d -m 0700 -o root -g root /run/cyphward-deploy" in cmds[1]
        assert "sudo -Hu ubuntu" in script
        assert f"git -C {mod.TARGETS[target][0]} show {sha}:{mod.TARGETS[target][1]}" in script


def test_ssm_send_and_wait_passes_execution_timeout_and_retries_transient_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    mod = _load_ssm_module()
    sha = "1" * 40
    calls: list[list[str]] = []

    def fake_run_aws(args: list[str]) -> subprocess.CompletedProcess[str]:
        calls.append(args)
        if args[:2] == ["ssm", "send-command"]:
            params_idx = args.index("--parameters") + 1
            params = json.loads(args[params_idx])
            assert params["executionTimeout"] == ["900"]
            timeout_idx = args.index("--timeout-seconds") + 1
            assert args[timeout_idx] == "120"
            return subprocess.CompletedProcess(["aws", *args], 0, stdout="cmd-12345\n", stderr="")
        if len(calls) == 2:
            return subprocess.CompletedProcess(["aws", *args], 254, stdout="", stderr="InvocationDoesNotExist")
        if len(calls) == 3:
            return subprocess.CompletedProcess(["aws", *args], 254, stdout="", stderr="ThrottlingException")
        if len(calls) == 4:
            return subprocess.CompletedProcess(
                ["aws", *args],
                0,
                stdout=json.dumps({"Status": "Cancelling", "StatusDetails": "Cancelling"}),
                stderr="",
            )
        return subprocess.CompletedProcess(
            ["aws", *args],
            0,
            stdout=json.dumps(
                {
                    "Status": "Success",
                    "StatusDetails": "Success",
                    "ResponseCode": 0,
                    "StandardOutputContent": "DEPLOY_API_OK cyphward-api:1111111",
                    "StandardErrorContent": "",
                }
            ),
            stderr="",
        )

    monkeypatch.setattr(mod, "_run_aws", fake_run_aws)
    monkeypatch.setattr(mod.time, "sleep", lambda _: None)

    rc = mod.send_and_wait(
        target="api",
        sha=sha,
        instance_id="i-03c01051773be8ef7",
        region="af-south-1",
        poll_interval=0,
    )
    assert rc == 0
    assert len(calls) == 5


@pytest.mark.parametrize(
    "status,response_code",
    [
        ("Failed", 1),
        ("TimedOut", -1),
        ("Cancelled", -1),
        ("Success", 1),
    ],
)
def test_ssm_send_and_wait_fails_on_non_success_or_nonzero_response_code(
    monkeypatch: pytest.MonkeyPatch, status: str, response_code: int
) -> None:
    mod = _load_ssm_module()
    sha = "2" * 40

    def fake_run_aws(args: list[str]) -> subprocess.CompletedProcess[str]:
        if args[:2] == ["ssm", "send-command"]:
            return subprocess.CompletedProcess(["aws", *args], 0, stdout="cmd-fail\n", stderr="")
        return subprocess.CompletedProcess(
            ["aws", *args],
            0,
            stdout=json.dumps(
                {
                    "Status": status,
                    "StatusDetails": status,
                    "ResponseCode": response_code,
                    "StandardOutputContent": "",
                    "StandardErrorContent": "error details",
                }
            ),
            stderr="",
        )

    monkeypatch.setattr(mod, "_run_aws", fake_run_aws)
    monkeypatch.setattr(mod.time, "sleep", lambda _: None)

    rc = mod.send_and_wait(
        target="scanner",
        sha=sha,
        instance_id="i-08fa7e5349ac3e986",
        region="af-south-1",
        poll_interval=0,
    )
    assert rc == 1


def test_deploy_aws_workflow_security_and_reliability_invariants() -> None:
    raw = WORKFLOW_PATH.read_text(encoding="utf-8")
    workflow = yaml.safe_load(raw)
    triggers = workflow.get("on") or workflow.get(True)
    assert "workflow_run" in triggers
    assert "workflow_dispatch" in triggers
    assert triggers["workflow_run"]["workflows"] == ["CI"]
    assert triggers["workflow_run"]["branches"] == ["main"]

    # Top-level permissions must stay read-only; id-token: write only on deploy jobs.
    assert workflow["permissions"] == {"contents": "read"}
    assert workflow["concurrency"]["cancel-in-progress"] is False

    jobs = workflow["jobs"]
    plan_if = jobs["plan"]["if"]
    assert "github.repository == 'Yoosuph/cyphward'" in plan_if
    assert "github.event.workflow_run.event == 'push'" in plan_if
    assert "github.event.workflow_run.head_branch == 'main'" in plan_if
    assert "github.event.workflow_run.conclusion == 'success'" in plan_if

    # Every job must set an explicit timeout-minutes bound.
    for job_name, job in jobs.items():
        assert isinstance(job.get("timeout-minutes"), int) and job["timeout-minutes"] <= 30, job_name

        # Every third-party action must be pinned to a full 40-char commit SHA, never a mutable tag.
        for step in job.get("steps", []):
            uses = step.get("uses")
            if uses:
                assert re.fullmatch(r"[^@]+@[0-9a-f]{40}", uses), f"Unpinned action in {job_name}: {uses}"
            # Never interpolate ${{ ... }} directly inside shell run: blocks.
            run_block = step.get("run", "")
            assert "${{" not in run_block, f"Unsafe expression interpolation in {job_name} run: block"

    # Per-tier isolated OIDC roles.
    role_vars = set()
    for deploy_job in ("deploy-api", "deploy-scanner", "deploy-posture", "deploy-browser"):
        assert jobs[deploy_job]["permissions"] == {"contents": "read", "id-token": "write"}
        aws_step = next(s for s in jobs[deploy_job]["steps"] if "configure-aws-credentials" in s.get("uses", ""))
        role_vars.add(aws_step["with"]["role-to-assume"])
    assert role_vars == {
        "${{ vars.AWS_DEPLOY_ROLE_ARN_API }}",
        "${{ vars.AWS_DEPLOY_ROLE_ARN_SCANNER }}",
        "${{ vars.AWS_DEPLOY_ROLE_ARN_WORKERS }}",
    }

    # Browser deploy must be serialized after posture deploy (shared EC2 host).
    assert "deploy-posture" in jobs["deploy-browser"]["needs"]

    # API public health check must parse status == healthy AND database == connected.
    api_health_step = jobs["deploy-api"]["steps"][-1]["run"]
    assert 'd.get("status") == "healthy"' in api_health_step
    assert 'd.get("database") == "connected"' in api_health_step

    # Obsolete SSH-based scanner deploy workflow must not coexist with SSM deploy.
    assert not (REPO_ROOT / ".github" / "workflows" / "deploy-scanner.yml").exists()

    # Baseline must use explicit verified GitHub Deployments, never workflow_runs?status=success.
    plan_run = jobs["plan"]["steps"][1]["run"]
    assert "environment=aws-ec2-deploy-baseline" in plan_run
    assert "workflow_runs" not in plan_run
    assert 'Could not resolve live origin/main SHA' in plan_run
    assert jobs["plan"]["permissions"] == {"contents": "read", "deployments": "read"}
    assert jobs["summary"]["permissions"] == {"contents": "read", "deployments": "write"}

    # Verify deploy-browser.sh restores seccomp backup inside cleanup() trap before cutover completes.
    browser_sh = (DEPLOY_DIR / "deploy-browser.sh").read_text(encoding="utf-8")
    assert "CUTOVER_COMPLETE=0" in browser_sh
    assert "systemctl cat cyphward-browser.service" in browser_sh
    assert 'SMOKE_SECCOMP="${BUILD_DIR}/browser_worker/deploy/chromium-seccomp.json"' in browser_sh


def test_deploy_aws_path_matching_regexes() -> None:
    plan_run = yaml.safe_load(WORKFLOW_PATH.read_text(encoding="utf-8"))["jobs"]["plan"]["steps"][1]["run"]
    patterns = dict(re.findall(r"(api_re|scanner_re|posture_re|browser_re|mig_re) = re\.compile\(\s*r\"([^\"]+)\"", plan_run))
    assert set(patterns) == {"api_re", "scanner_re", "posture_re", "browser_re", "mig_re"}

    api_re = re.compile(patterns["api_re"])
    scanner_re = re.compile(patterns["scanner_re"])
    posture_re = re.compile(patterns["posture_re"])
    browser_re = re.compile(patterns["browser_re"])
    mig_re = re.compile(patterns["mig_re"])

    assert api_re.search("backend/app/api/domains.py")
    assert api_re.search("Dockerfile.api")
    assert api_re.search("requirements.txt")
    assert not api_re.search("backend/tests/test_deploy_ssm.py")
    assert not api_re.search("frontend/src/App.tsx")

    assert scanner_re.search("scanner/runner.py")
    assert scanner_re.search("backend/app/scanner/domain_verifier.py")
    assert scanner_re.search("Dockerfile.scanner.dockerignore")
    assert not scanner_re.search("backend/app/api/domains.py")

    assert posture_re.search("posture_worker/runner.py")
    assert posture_re.search("backend/app/posture/crypto.py")
    assert not posture_re.search("backend/app/posture/api.py")

    assert browser_re.search("browser_worker/observer.py")
    assert browser_re.search("backend/app/scanner/ip_guard.py")
    assert not browser_re.search("backend/app/scanner/domain_verifier.py")

    assert mig_re.search("supabase/migrations/20261206100000_domains_unique_verified.sql")
    assert not mig_re.search("backend/app/api/domains.py")
