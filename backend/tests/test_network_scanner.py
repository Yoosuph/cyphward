"""Unit and API route tests for Cyphward Network Scanner (no Postgres required)."""
from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pytest
from pydantic import ValidationError

from backend.app.api import network_scanner as ns_api
from backend.app.core import config
from backend.app.network_scanner import contracts, store as ns_store
from conftest import ALICE, BOB, ORG_A


@pytest.fixture(autouse=True)
def _reset_bad_auth_limiter():
    ns_api._bad_auth_limiter.reset()
    yield
    ns_api._bad_auth_limiter.reset()


# ── Contracts & private CIDR safety fence ──────────────────────────────────
def test_validate_private_cidr_accepts_private_and_rejects_public_imds_and_zones():
    assert contracts.validate_private_cidr("192.168.1.50/24") == "192.168.1.0/24"
    assert contracts.validate_private_cidr("10.20.0.0/16") == "10.20.0.0/16"
    assert contracts.validate_private_cidr("172.16.10.5/32") == "172.16.10.5/32"
    assert contracts.validate_private_cidr("fd12:3456::/64") == "fd12:3456::/64"
    assert contracts.validate_private_cidr("::ffff:192.168.1.0/120") == "192.168.1.0/24"

    for bad in (
        "8.8.8.8/32",                  # public IP
        "1.1.1.0/24",                  # public range
        "127.0.0.0/8",                 # loopback
        "169.254.169.254/32",          # AWS/GCP/Azure IMDS
        "100.100.100.200/32",          # Alibaba Cloud IMDS inside CGNAT
        "168.63.129.16/32",            # Azure WireServer
        "0.0.0.0/8",                   # unspecified
        "224.0.0.0/4",                 # multicast
        "fd00:ec2::254/128",           # AWS IPv6 IMDS inside ULA
        "fd00:ec2::/32",               # ULA overlapping AWS IPv6 IMDS
        "fd12::1%eth0/128",            # IPv6 zone ID (rejected by Go netip.ParsePrefix)
        "::1/128",                     # IPv6 loopback
        "fe80::/10",                   # IPv6 link-local
        "::ffff:169.254.169.254/128",  # IPv4-mapped IMDS
        "::ffff:0:0/80",               # overly broad IPv4-mapped prefix
        "2001:4860:4860::8888/128",    # public IPv6
        "not-a-cidr",
    ):
        with pytest.raises(ValueError, match="."):
            contracts.validate_private_cidr(bad)

    with pytest.raises(ValueError):
        contracts.validate_ip_address("fd12::1%eth0")


def test_finding_and_failure_payloads_truncate_oversized_strings_and_reject_bad_inputs():
    # Pre-validator truncation ensures >1000-char target banners/errors never fail 422.
    long_err = ("x" * 1000) + "...[truncated]"  # 1014 chars (legacy Go snippet)
    fail = contracts.RunFailurePayload.model_validate({"error_message": long_err})
    assert len(fail.error_message) == 1000

    finding = contracts.FindingPayload.model_validate(
        {
            "check_id": "int-ad-001",
            "category": "exposed_services",  # spoofed; forced to canonical active_directory
            "title": "SMBv1 Enabled\r\nOn DC01\t\x00" + ("A" * 300),
            "severity": "critical",
            "host_ip": "::ffff:192.168.1.10",
            "hostname": "dc01.corp.local\n",
            "port": 445,
            "protocol": "tcp",
            "description": "Docker v" + ("9" * 1500) + "\r\n",
            "remediation": "Disable SMBv1\r\nimmediately.",
            "evidence": {"dialect": "NT LM 0.12\x00", "nested": ["ok\nline"], "many": list(range(500))},
            "fingerprint": None,
        }
    )
    assert finding.check_id == "INT-AD-001"
    assert finding.category == "active_directory"
    assert finding.host_ip == "192.168.1.10"
    assert len(finding.title) <= 200 and len(finding.description) <= 1000
    assert "\n" not in finding.title and "\x00" not in finding.title
    assert "\n" not in finding.description and "\r" not in finding.remediation
    assert finding.evidence["dialect"] == "NT LM 0.12"
    assert finding.evidence["nested"] == ["ok line"]
    assert len(finding.evidence["many"]) <= 100  # bounded against jsonb binary expansion
    assert finding.fingerprint and len(finding.fingerprint) == 32

    # Boolean port must be rejected (StrictInt; not coerced to port 1).
    with pytest.raises(ValidationError):
        contracts.QueueRunBody.model_validate({"ports": [True]})

    with pytest.raises(ValidationError):
        contracts.FindingPayload.model_validate(
            {
                "check_id": "INT-FAKE-999",
                "category": "active_directory",
                "title": "Unknown",
                "severity": "high",
                "host_ip": "10.0.0.1",
                "port": 445,
                "protocol": "tcp",
                "description": "Bad check id",
                "remediation": "Fix",
            }
        )

    with pytest.raises(ValidationError):
        contracts.FindingPayload.model_validate(
            {
                "check_id": "INT-SVC-001",
                "category": "exposed_services",
                "title": "Redis",
                "severity": "critical",
                "host_ip": "10.0.0.1",
                "port": 6379,
                "protocol": "tcp",
                "description": "Redis open",
                "remediation": "Add auth",
                "evidence": {"score": float("nan")},
            }
        )


def test_scan_report_coerces_nulls_clamps_timestamps_and_caps_over_1000_findings():
    now = datetime.now(timezone.utc)
    earlier = now - timedelta(seconds=5)
    # Build 1,150 distinct findings (over MAX_FINDINGS_STORED=1000) to verify graceful cap + truncation.
    many_findings = [
        {
            "check_id": "INT-AD-002",
            "category": "active_directory",
            "title": f"SMB Signing Optional #{i}",
            "severity": "critical" if i < 5 else "high",
            "host_ip": f"10.0.{i // 250}.{(i % 250) + 1}",
            "port": 445,
            "protocol": "tcp",
            "description": "Signing not required.",
            "remediation": "Require SMB signing.",
            "evidence": None,
            "fingerprint": f"{i:032x}",
        }
        for i in range(1150)
    ]
    report = contracts.ScanReportPayload.model_validate(
        {
            "client_run_id": "run-12345678",
            "sensor_version": "0.1.0",
            "trigger_mode": "cli_oneshot",
            "requested_cidrs": ["10.0.0.0/16"],
            "effective_cidrs": ["10.0.0.0/16"],
            "excluded_cidrs": None,
            "effective_ports": [445, 6379, 445],
            "started_at": now.isoformat(),
            "completed_at": earlier.isoformat(),  # backwards NTP jump -> clamped to started_at
            "hosts_targeted": 1200,
            "hosts_discovered": 1150,
            "open_ports_count": 500000,  # > 262144, <= 1,048,576
            "hosts": None,
            "findings": many_findings,
        }
    )
    assert report.hosts == []
    assert report.excluded_cidrs == []
    assert report.effective_ports == [445, 6379]
    assert report.completed_at == report.started_at
    deduped, truncated, total_before = contracts.deduplicate_and_cap_findings(report.findings)
    assert len(deduped) == contracts.MAX_FINDINGS_STORED
    assert truncated is True
    assert total_before == 1150
    summary = contracts.compute_findings_summary(deduped)
    assert summary["critical"] == 5 and summary["total"] == 1000


def test_ip_in_cidrs_handles_ipv4_and_mapped_ipv6():
    assert contracts.ip_in_cidrs("192.168.1.44", ["192.168.1.0/24"]) is True
    assert contracts.ip_in_cidrs("::ffff:192.168.1.44", ["192.168.1.0/24"]) is True
    assert contracts.ip_in_cidrs("192.168.2.44", ["192.168.1.0/24"]) is False
    assert contracts.ip_in_cidrs("fd12::1", ["fd12::/64"]) is True


# ── API route plan gating, RBAC, no-store, kill-switch & payload limits ───
def test_dashboard_routes_enforce_plan_gating_rbac_no_store_and_kill_switch(client, store, auth_headers, monkeypatch):
    # Growth plan (default in ORG_A) is refused 403 on overview, but admins can still list sensors for revocation.
    store.organizations[ORG_A]["plan"] = "growth"
    hdrs = auth_headers(ALICE, org=ORG_A)
    resp = client.get("/api/v1/network-scanner/overview", headers=hdrs)
    assert resp.status_code == 403
    assert "Scale and Enterprise" in resp.json()["detail"]
    inv_gated = client.get("/api/v1/network-scanner/inventory", headers=hdrs)
    assert inv_gated.status_code == 403
    assert "Scale and Enterprise" in inv_gated.json()["detail"]

    monkeypatch.setattr(ns_store, "list_sensors_for_admin", lambda org_id, include_revoked=False: [{"id": "s1", "status": "active"}])
    inv = client.get("/api/v1/network-scanner/sensors", headers=hdrs)
    assert inv.status_code == 200 and inv.json()["entitled"] is False and len(inv.json()["sensors"]) == 1

    # Upgrade to Scale -> overview succeeds and POST /sensors sets Cache-Control: no-store.
    store.organizations[ORG_A]["plan"] = "scale"
    monkeypatch.setattr(ns_api, "check_rate_limit", lambda *a, **k: 1)
    monkeypatch.setattr(
        ns_store,
        "get_overview",
        lambda org_id, max_sensors, include_revoked=False: {
            "entitled": True,
            "max_sensors": max_sensors,
            "active_sensor_count": 0,
            "summary": {"sensors_total": 0},
            "sensors": [],
            "recent_runs": [],
            "checks_catalog": list(contracts.CHECK_CATALOG.values()),
        },
    )
    monkeypatch.setattr(
        ns_store,
        "get_inventory",
        lambda org_id: {"sensors": [{"sensor_id": "s1", "sensor_name": "HQ", "latest_finished_run": None, "latest_completed_run": None}]},
    )
    inv_ok = client.get("/api/v1/network-scanner/inventory", headers=hdrs)
    assert inv_ok.status_code == 200, inv_ok.text
    assert inv_ok.json()["sensors"][0]["sensor_id"] == "s1"
    assert inv_ok.headers["cache-control"] == "private, no-store"
    assert client.get("/api/v1/network-scanner/inventory").status_code == 401
    ok = client.get("/api/v1/network-scanner/overview", headers=hdrs)
    assert ok.status_code == 200, ok.text
    body = ok.json()
    assert body["max_sensors"] == 2
    assert len(body["checks_catalog"]) == 12
    assert body["downloads"]["tag"] == "sensor-v0.3.1"
    assert len(body["downloads"]["binaries"]) == 5
    assert body["downloads"]["installers"]["unix_cmd"] == "curl -fsSL https://cyphward.com/install-sensor.sh | sh"
    assert body["downloads"]["installers"]["windows_cmd"] == "irm https://cyphward.com/install-sensor.ps1 | iex"
    assert "brew install" in body["downloads"]["installers"]["homebrew_cmd"]

    # Overriding NETWORK_SENSOR_RELEASE_VERSION propagates explicit version pinning to installer commands.
    monkeypatch.setattr(config, "NETWORK_SENSOR_RELEASE_VERSION", "v0.3.2")
    overridden = ns_api._downloads_info()
    assert overridden["tag"] == "sensor-v0.3.2"
    assert "CYPHWARD_SENSOR_VERSION='v0.3.2'" in overridden["installers"]["unix_cmd"]
    assert "CYPHWARD_SENSOR_VERSION='v0.3.2'" in overridden["installers"]["windows_cmd"]
    monkeypatch.setattr(config, "NETWORK_SENSOR_RELEASE_VERSION", "v0.3.1")

    # CLI one-shot heartbeat mode and live progress payload validate cleanly.
    hb_cli = contracts.HeartbeatPayload.model_validate(
        {
            "hostname": "archlinux",
            "os": "linux",
            "arch": "amd64",
            "sensor_version": "0.3.0",
            "allowed_cidrs": ["192.168.1.0/24"],
            "mode": "cli_oneshot",
        }
    )
    assert hb_cli.mode == "cli_oneshot"

    prog = contracts.RunProgressPayload.model_validate(
        {
            "phase": "probing_ports",
            "percent": 55,
            "probes_completed": 140,
            "probes_total": 280,
            "hosts_targeted": 254,
            "live_hosts": 4,
            "open_ports": 9,
            "findings_so_far": 1,
            "current_target": "192.168.1.10\n",
            "recent_events": ["[+] 192.168.1.10:445/tcp (smb) open\r\n"],
            "hosts": [{"ip": "192.168.1.10", "open_ports": [{"port": 445, "protocol": "tcp", "service": "smb"}]}],
        }
    )
    assert prog.current_target == "192.168.1.10"
    assert prog.recent_events == ["[+] 192.168.1.10:445/tcp (smb) open"]
    with pytest.raises(ValidationError):
        contracts.RunProgressPayload.model_validate({"phase": "probing_ports", "percent": True})

    monkeypatch.setattr(
        ns_store,
        "create_sensor",
        lambda org_id, uid, name: {
            "sensor": {"id": str(uuid4()), "name": name, "status": "pending_enrollment"},
            "enrollment_token": "cws_enroll_" + ("a" * 32),
            "enrollment_expires_at": datetime.now(timezone.utc).isoformat(),
            "api_url": "https://api.cyphward.com",
        },
    )
    created = client.post("/api/v1/network-scanner/sensors", headers=hdrs, json={"name": "HQ Sensor"})
    assert created.status_code == 201
    assert created.headers.get("cache-control") == "no-store"
    assert created.headers.get("pragma") == "no-cache"

    # Plain member (BOB) can read overview, but cannot list admin inventory, create, cancel, or revoke sensors.
    member_hdrs = auth_headers(BOB, org=ORG_A)
    assert client.get("/api/v1/network-scanner/overview", headers=member_hdrs).status_code == 200
    assert client.get("/api/v1/network-scanner/sensors", headers=member_hdrs).status_code == 403
    assert client.post("/api/v1/network-scanner/sensors", headers=member_hdrs, json={"name": "Office"}).status_code == 403
    assert client.post(f"/api/v1/network-scanner/runs/{uuid4()}/cancel", headers=member_hdrs).status_code == 403
    assert client.delete(f"/api/v1/network-scanner/sensors/{uuid4()}", headers=member_hdrs).status_code == 403

    # Protective revoke remains open even on downgraded Growth plan and while suspended.
    store.organizations[ORG_A]["plan"] = "growth"
    store.suspensions[ORG_A] = "suspended"
    monkeypatch.setattr(
        ns_store,
        "revoke_sensor",
        lambda org_id, sid, uid: {"sensor": {"id": sid, "status": "revoked"}, "runs_cancelled": 1},
    )
    rev = client.delete(f"/api/v1/network-scanner/sensors/{uuid4()}", headers=hdrs)
    assert rev.status_code == 200 and rev.json()["runs_cancelled"] == 1

    # Feature kill-switch returns 404 on dashboard routes and 503 on sensor routes.
    monkeypatch.setattr(config, "NETWORK_SCANNER_ENABLED", False)
    assert client.get("/api/v1/network-scanner/overview", headers=hdrs).status_code == 404
    assert client.get("/api/v1/network-scanner/inventory", headers=hdrs).status_code == 404
    assert client.post("/api/v1/network-scanner/sensor/claim").status_code == 503


def test_sensor_endpoints_throttle_bad_auth_without_hitting_db_and_enforce_body_caps(client, monkeypatch):
    db_calls = {"n": 0}

    def _fake_auth(token: str):
        db_calls["n"] += 1
        from fastapi import HTTPException
        raise HTTPException(401, "Sensor credentials rejected or revoked.")

    monkeypatch.setattr(ns_store, "authenticate_sensor_key", _fake_auth)

    # Malformed keys must NEVER hit DB.
    assert client.post("/api/v1/network-scanner/sensor/claim", headers={"Authorization": "Bearer bad"}).status_code == 401
    assert db_calls["n"] == 0

    # Repeated bad well-formed keys trip the in-memory fast blocker at 30 failures (stopping DB pool drain).
    # Even rotating spoofed X-Forwarded-For headers from a non-loopback test client cannot bypass it!
    ns_api._bad_auth_limiter.reset()
    bad_key = "cws_live_" + ("z" * 32)
    statuses = []
    for i in range(35):
        r = client.post(
            "/api/v1/network-scanner/sensor/claim",
            headers={"Authorization": f"Bearer {bad_key}", "X-Forwarded-For": f"203.0.113.{i + 1}"},
        )
        statuses.append(r.status_code)
    assert statuses[:30] == [401] * 30
    assert statuses[30:] == [429] * 5
    assert db_calls["n"] == 30  # the 5 throttled calls never touched Postgres

    # Streaming 413 body caps.
    ns_api._bad_auth_limiter.reset()
    monkeypatch.setattr(ns_api, "check_rate_limit", lambda *a, **k: 1)
    monkeypatch.setattr(
        ns_store,
        "authenticate_sensor_key",
        lambda key: {"id": str(uuid4()), "org_id": ORG_A, "name": "Lab", "status": "active", "allowed_cidrs": []},
    )
    sensor_hdrs = {"Authorization": "Bearer cws_live_" + ("a" * 32), "Content-Type": "application/json"}

    big_control = b'{"hostname":"' + (b"x" * (contracts.MAX_CONTROL_BODY_BYTES + 100)) + b'"}'
    assert client.post("/api/v1/network-scanner/sensor/heartbeat", headers=sensor_hdrs, content=big_control).status_code == 413

    big_report = b'{"client_run_id":"' + (b"x" * (contracts.MAX_REPORT_BODY_BYTES + 100)) + b'"}'
    assert client.post("/api/v1/network-scanner/sensor/runs/ingest", headers=sensor_hdrs, content=big_report).status_code == 413


def test_queue_run_rejects_public_cidr_and_bool_port_at_validation_layer(client, store, auth_headers):
    store.organizations[ORG_A]["plan"] = "scale"
    hdrs = auth_headers(ALICE, org=ORG_A)
    resp = client.post(
        f"/api/v1/network-scanner/sensors/{uuid4()}/runs",
        headers=hdrs,
        json={"requested_cidrs": ["169.254.169.254/32"]},
    )
    assert resp.status_code == 422
    resp_bool = client.post(
        f"/api/v1/network-scanner/sensors/{uuid4()}/runs",
        headers=hdrs,
        json={"requested_cidrs": ["192.168.1.0/24"], "ports": [True]},
    )
    assert resp_bool.status_code == 422
