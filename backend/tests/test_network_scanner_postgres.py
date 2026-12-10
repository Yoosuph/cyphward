"""Cyphward Network Scanner acceptance tests against real migrated PostgreSQL as cyphward_app.

Verifies:
- Migration idempotency, RLS enabled, zero PUBLIC/anon/authenticated privileges, and exact
  least-privilege cyphward_app grants (SELECT/INSERT/UPDATE only; no DELETE).
- DB CHECK constraints and guard trigger (pending requires enroll token, active requires API key
  with wiped enroll token, revoked wipes both hashes and cannot reactivate).
- Full sensor lifecycle: create -> single-use enrollment (+ concurrent double-enroll race) ->
  heartbeat -> dashboard queue -> concurrent claim (`FOR UPDATE SKIP LOCKED`) -> deadlock-free
  complete/fail/ingest races -> findings deduplication, accept-risk preservation, safe
  effective_ports auto-resolution, truncation protection, and reopening on regression.
- Zombie-run cleanup via `active_run_id=""` idle heartbeat + admin `POST /runs/{id}/cancel`.
- Concurrent quota enforcement (Scale cap 2) & Enterprise->Scale downgrade cap during enroll.
- Idempotent CLI one-shot ingest (`client_run_id`), pause/resume, protective revocation &
  admin sensor listing on downgraded/suspended orgs, cross-tenant isolation, and owner org soft-delete.
"""
import concurrent.futures
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

import psycopg
import pytest
from fastapi.testclient import TestClient
from psycopg.rows import dict_row

from backend.app.api import network_scanner as ns_api
from backend.app.core import config, sessions
from backend.app.main import app
from backend.app.network_scanner import store as ns_store
from backend.tests.test_owner_phase1_postgres import _admin, _customer_token, more  # noqa: F401
from backend.tests.test_owner_views_postgres import ORIGIN, _signed_in, urls, world  # noqa: F401

MIGRATION = Path(__file__).resolve().parents[2] / "supabase" / "migrations" / "20261206180000_network_scanner_v1.sql"


def _sample_report(
    *,
    client_run_id: str | None = None,
    trigger_mode: str = "cli_oneshot",
    effective_cidrs: list[str] | None = None,
    excluded_cidrs: list[str] | None = None,
    effective_ports: list[int] | None = None,
    truncated: bool = False,
    findings: list[dict] | None = None,
) -> dict:
    now = datetime.now(timezone.utc).isoformat()
    cidrs = ["192.168.10.0/24"] if effective_cidrs is None else effective_cidrs
    ports = [23, 445, 6379] if effective_ports is None else effective_ports
    items = [] if findings is None else findings
    return {
        "client_run_id": client_run_id or f"run-{uuid4().hex}",
        "sensor_version": "0.1.0",
        "trigger_mode": trigger_mode,
        "requested_cidrs": cidrs,
        "effective_cidrs": cidrs,
        "excluded_cidrs": excluded_cidrs or [],
        "effective_ports": ports,
        "started_at": now,
        "completed_at": now,
        "hosts_targeted": 16,
        "hosts_discovered": 2,
        "open_ports_count": 3,
        "truncated": truncated,
        "total_findings_before_truncation": len(items) + (50 if truncated else 0),
        "findings_summary": {
            "critical": sum(1 for f in items if f["severity"] == "critical"),
            "high": sum(1 for f in items if f["severity"] == "high"),
            "medium": sum(1 for f in items if f["severity"] == "medium"),
            "low": sum(1 for f in items if f["severity"] == "low"),
            "info": sum(1 for f in items if f["severity"] == "info"),
            "total": len(items),
        },
        "hosts": [
            {
                "ip": "192.168.10.5",
                "hostname": "dc01.corp.local",
                "open_ports": [
                    {"port": 445, "protocol": "tcp", "service": "smb"},
                    {"port": 6379, "protocol": "tcp", "service": "redis"},
                ],
            }
        ],
        "findings": items,
    }


def _finding(check_id: str, host_ip: str, port: int, *, severity: str = "critical", title: str = "Exposure", fp: str) -> dict:
    return {
        "check_id": check_id,
        "category": "active_directory",
        "title": title,
        "severity": severity,
        "host_ip": host_ip,
        "hostname": "dc01.corp.local",
        "port": port,
        "protocol": "tcp",
        "description": f"{title} detected on {host_ip}:{port}.",
        "remediation": f"Restrict and harden service on port {port}.",
        "evidence": {"host": host_ip, "port": port},
        "fingerprint": fp,
    }


@pytest.fixture
def env(urls, world, monkeypatch):
    @contextmanager
    def _get_db():
        with psycopg.connect(urls[0], row_factory=dict_row) as c:
            yield c

    ns_api._bad_auth_limiter.reset()
    monkeypatch.setattr(ns_store, "get_db", _get_db)
    monkeypatch.setattr(config, "NETWORK_SCANNER_ENABLED", True)
    monkeypatch.setattr(config, "NETWORK_SCANNER_ENROLL_TTL_SECONDS", 900)
    monkeypatch.setattr(config, "NETWORK_SCANNER_RUN_LEASE_SECONDS", 900)

    with _admin(urls) as conn:
        conn.execute("UPDATE organizations SET plan = 'scale' WHERE id = %s", (world["org"],))
        conn.execute("DELETE FROM rate_limits WHERE bucket_key LIKE 'netscan-%'")
        conn.commit()

    token = _customer_token(world, urls)
    client = TestClient(app)
    hdrs = {"Authorization": f"Bearer {token}", "X-Organization-Id": world["org"]}
    try:
        yield {"client": client, "hdrs": hdrs, "urls": urls, "world": world}
    finally:
        ns_api._bad_auth_limiter.reset()
        with _admin(urls) as conn:
            conn.execute("DELETE FROM network_sensors WHERE org_id = %s", (world["org"],))
            conn.execute("DELETE FROM organization_suspensions WHERE org_id = %s", (world["org"],))
            conn.execute("DELETE FROM rate_limits WHERE bucket_key LIKE 'netscan-%'")
            conn.commit()


def _table_grants(conn, table: str) -> set:
    rows = conn.execute(
        "SELECT privilege_type FROM information_schema.role_table_grants "
        "WHERE table_schema = 'public' AND table_name = %s AND grantee = 'cyphward_app'",
        (table,),
    ).fetchall()
    return {r["privilege_type"] for r in rows}


def _create_and_enroll(client: TestClient, hdrs: dict, name: str = "HQ LAN Sensor") -> tuple[str, str]:
    created = client.post("/api/v1/network-scanner/sensors", headers=hdrs, json={"name": name})
    assert created.status_code == 201, created.text
    assert created.headers.get("cache-control") == "no-store"
    cbody = created.json()
    enroll = client.post(
        "/api/v1/network-scanner/sensors/enroll",
        json={
            "token": cbody["enrollment_token"],
            "hostname": "sensor-hq-01",
            "os": "linux",
            "arch": "amd64",
            "sensor_version": "0.1.0",
            "allowed_cidrs": ["192.168.10.0/24", "192.168.20.0/24"],
        },
    )
    assert enroll.status_code == 200, enroll.text
    assert enroll.headers.get("cache-control") == "no-store"
    ebody = enroll.json()
    return ebody["sensor_id"], ebody["api_key"]


# ── 1. Migration idempotency, RLS, least-privilege grants & constraints ───
def test_migration_is_idempotent_with_rls_and_least_privilege_grants(urls):
    sql = MIGRATION.read_text(encoding="utf-8")
    with _admin(urls) as conn:
        conn.execute(sql)  # re-apply cleanly on already-migrated DB
        for tbl in ("network_sensors", "network_scan_runs", "network_findings"):
            rls = conn.execute("SELECT relrowsecurity FROM pg_class WHERE relname = %s", (tbl,)).fetchone()
            assert rls and rls["relrowsecurity"] is True, tbl
            for role in ("public", "anon", "authenticated"):
                exists = role == "public" or conn.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (role,)).fetchone()
                if exists:
                    for priv in ("SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"):
                        has = conn.execute("SELECT has_table_privilege(%s, %s, %s) AS h", (role, tbl, priv)).fetchone()["h"]
                        assert not has, f"{role} has {priv} on {tbl}"
            assert _table_grants(conn, tbl) == {"SELECT", "INSERT", "UPDATE"}


def test_db_constraints_and_guard_trigger_enforce_sensor_invariants(urls, world):
    with _admin(urls) as conn:
        with pytest.raises(psycopg.errors.CheckViolation):
            conn.execute(
                "INSERT INTO network_sensors (org_id, name, status) VALUES (%s, 'Broken', 'pending_enrollment')",
                (world["org"],),
            )
            conn.rollback()

    with _admin(urls) as conn:
        row = conn.execute(
            """
            INSERT INTO network_sensors (org_id, name, status, enrollment_token_hash, enrollment_expires_at)
            VALUES (%s, 'Guard Test', 'pending_enrollment', %s, now() + interval '15 minutes')
            RETURNING id
            """,
            (world["org"], "a" * 64),
        ).fetchone()
        sid = row["id"]
        conn.commit()
        try:
            conn.execute(
                """
                UPDATE network_sensors
                SET status = 'revoked', enrollment_token_hash = NULL, revoked_at = now()
                WHERE id = %s
                """,
                (sid,),
            )
            conn.commit()
            with pytest.raises(psycopg.errors.CheckViolation):
                conn.execute(
                    """
                    UPDATE network_sensors
                    SET status = 'active', api_key_hash = %s, api_key_prefix = 'cws_live_abcd1234',
                        enrolled_at = now(), revoked_at = NULL
                    WHERE id = %s
                    """,
                    ("b" * 64, sid),
                )
                conn.rollback()
        finally:
            conn.execute("DELETE FROM network_sensors WHERE id = %s", (sid,))
            conn.commit()


# ── 2. Enrollment race, Scale quota race & Enterprise->Scale downgrade ────
def test_concurrent_enrollment_race_issues_exactly_one_sensor_key(env):
    client, hdrs = env["client"], env["hdrs"]
    created = client.post("/api/v1/network-scanner/sensors", headers=hdrs, json={"name": "Race Sensor"})
    assert created.status_code == 201, created.text
    token = created.json()["enrollment_token"]

    def _try_enroll(idx: int) -> int:
        c = TestClient(app)
        resp = c.post(
            "/api/v1/network-scanner/sensors/enroll",
            json={
                "token": token,
                "hostname": f"host-{idx}",
                "os": "linux",
                "arch": "amd64",
                "sensor_version": "0.1.0",
                "allowed_cidrs": ["10.0.0.0/24"],
            },
        )
        return resp.status_code

    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        codes = list(pool.map(_try_enroll, range(4)))
    assert sorted(codes) == [200, 401, 401, 401], codes


def test_scale_quota_race_and_enterprise_downgrade_cap_enforced_at_enroll(env):
    client, hdrs, urls, world = env["client"], env["hdrs"], env["urls"], env["world"]

    def _create(idx: int) -> int:
        c = TestClient(app)
        resp = c.post("/api/v1/network-scanner/sensors", headers=hdrs, json={"name": f"Sensor {idx}"})
        return resp.status_code

    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
        codes = list(pool.map(_create, range(5)))
    assert codes.count(201) == 2 and codes.count(402) == 3, codes

    # Clean up and test Enterprise -> Scale downgrade while a 3rd sensor token is pending.
    with _admin(urls) as conn:
        conn.execute("DELETE FROM network_sensors WHERE org_id = %s", (world["org"],))
        conn.execute("UPDATE organizations SET plan = 'enterprise' WHERE id = %s", (world["org"],))
        conn.commit()
    _create_and_enroll(client, hdrs, "Ent Sensor 1")
    _create_and_enroll(client, hdrs, "Ent Sensor 2")
    pending3 = client.post("/api/v1/network-scanner/sensors", headers=hdrs, json={"name": "Ent Sensor 3"})
    assert pending3.status_code == 201
    token3 = pending3.json()["enrollment_token"]

    # Downgrade to Scale (cap 2) -> 3rd pending sensor must be refused 402 at enroll time!
    with _admin(urls) as conn:
        conn.execute("UPDATE organizations SET plan = 'scale' WHERE id = %s", (world["org"],))
        conn.commit()
    refused = client.post(
        "/api/v1/network-scanner/sensors/enroll",
        json={
            "token": token3,
            "hostname": "host-3",
            "os": "linux",
            "arch": "amd64",
            "sensor_version": "0.1.0",
            "allowed_cidrs": ["10.0.0.0/24"],
        },
    )
    assert refused.status_code == 402, refused.text


# ── 3. Daemon flow, concurrent claim, deadlock-free complete/fail & zombie recovery ─
def test_daemon_claim_deadlock_free_complete_fail_cancel_and_zombie_cleanup(env):
    client, hdrs, urls = env["client"], env["hdrs"], env["urls"]
    sid, api_key = _create_and_enroll(client, hdrs, "Office Daemon")
    s_hdrs = {"Authorization": f"Bearer {api_key}"}

    # Heartbeat marks sensor online and refreshes CIDRs.
    hb = client.post(
        "/api/v1/network-scanner/sensor/heartbeat",
        headers=s_hdrs,
        json={
            "hostname": "sensor-hq-01",
            "os": "linux",
            "arch": "amd64",
            "sensor_version": "0.1.0",
            "allowed_cidrs": ["192.168.10.0/24"],
            "active_run_id": "",
        },
    )
    assert hb.status_code == 200 and hb.json() == {"status": "active"}

    queued = client.post(f"/api/v1/network-scanner/sensors/{sid}/runs", headers=hdrs, json={"ports": [445, 6379]})
    assert queued.status_code == 202, queued.text
    run_id = queued.json()["run"]["id"]
    assert queued.json()["run"]["requested_cidrs"] == ["192.168.10.0/24"]

    # Second concurrent queue on same sensor is refused with 409.
    assert client.post(f"/api/v1/network-scanner/sensors/{sid}/runs", headers=hdrs, json={}).status_code == 409

    # 4 concurrent claim calls -> exactly ONE claims the run (`FOR UPDATE SKIP LOCKED`).
    def _claim(_: int):
        c = TestClient(app)
        resp = c.post("/api/v1/network-scanner/sensor/claim", headers=s_hdrs)
        assert resp.status_code == 200, resp.text
        return resp.json()["job"]

    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        jobs = list(pool.map(_claim, range(4)))
    claimed = [j for j in jobs if j is not None]
    assert len(claimed) == 1 and claimed[0]["run_id"] == run_id and claimed[0]["ports"] == [445, 6379]

    # Race complete + fail + CLI ingest concurrently on the SAME sensor: must NEVER hit HTTP 500 / deadlock!
    fp_smb = "1" * 32
    fp_redis = "2" * 32
    report = _sample_report(
        trigger_mode="dashboard_queued",
        effective_cidrs=["192.168.10.0/24"],
        effective_ports=[445, 6379],
        findings=[
            _finding("INT-AD-001", "192.168.10.5", 445, severity="critical", title="SMBv1 Enabled", fp=fp_smb),
            _finding("INT-SVC-001", "192.168.10.5", 6379, severity="critical", title="Unauthenticated Redis", fp=fp_redis),
        ],
    )

    def _do_complete():
        return TestClient(app).post(
            f"/api/v1/network-scanner/sensor/runs/{run_id}/complete", headers=s_hdrs, json=report
        ).status_code

    def _do_fail():
        return TestClient(app).post(
            f"/api/v1/network-scanner/sensor/runs/{run_id}/fail",
            headers=s_hdrs,
            json={"error_message": "client timeout race"},
        ).status_code

    def _do_ingest():
        return TestClient(app).post(
            "/api/v1/network-scanner/sensor/runs/ingest",
            headers=s_hdrs,
            json=_sample_report(effective_ports=[445], findings=[]),
        ).status_code

    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        f_comp = pool.submit(_do_complete)
        f_fail = pool.submit(_do_fail)
        f_ing = pool.submit(_do_ingest)
        rc_comp, rc_fail, rc_ing = f_comp.result(), f_fail.result(), f_ing.result()
    assert 500 not in (rc_comp, rc_fail, rc_ing), (rc_comp, rc_fail, rc_ing)
    assert sorted([rc_comp, rc_fail]) == [200, 409]
    assert rc_ing == 200

    # Zombie-run recovery: queue & claim a run, then restarted daemon sends idle heartbeat (`active_run_id=""`).
    q2 = client.post(f"/api/v1/network-scanner/sensors/{sid}/runs", headers=hdrs, json={})
    assert q2.status_code == 202
    zombie_id = q2.json()["run"]["id"]
    assert client.post("/api/v1/network-scanner/sensor/claim", headers=s_hdrs).json()["job"]["run_id"] == zombie_id

    # Restarted idle daemon heartbeat immediately cleans up the orphaned running run!
    hb_idle = client.post(
        "/api/v1/network-scanner/sensor/heartbeat",
        headers=s_hdrs,
        json={
            "hostname": "sensor-hq-01",
            "os": "linux",
            "arch": "amd64",
            "sensor_version": "0.1.0",
            "allowed_cidrs": ["192.168.10.0/24"],
            "active_run_id": "",
        },
    )
    assert hb_idle.status_code == 200
    assert client.get(f"/api/v1/network-scanner/runs/{zombie_id}", headers=hdrs).json()["run"]["status"] == "failed"

    # Admin manual run cancel (`POST /runs/{id}/cancel`) unsticks a queued or running run without revoking sensor.
    q3 = client.post(f"/api/v1/network-scanner/sensors/{sid}/runs", headers=hdrs, json={})
    assert q3.status_code == 202
    cancel_id = q3.json()["run"]["id"]
    assert client.post("/api/v1/network-scanner/sensor/claim", headers=s_hdrs).json()["job"]["run_id"] == cancel_id
    cancelled = client.post(f"/api/v1/network-scanner/runs/{cancel_id}/cancel", headers=hdrs)
    assert cancelled.status_code == 200 and cancelled.json()["run"]["status"] == "cancelled"

    # Overview never leaks secret hashes.
    ov = client.get("/api/v1/network-scanner/overview", headers=hdrs)
    assert ov.status_code == 200
    assert "api_key_hash" not in ov.text and "enrollment_token_hash" not in ov.text


# ── 4. Idempotent CLI ingest & safe effective_ports finding lifecycle ─────
def test_cli_idempotent_ingest_and_safe_finding_lifecycle(env):
    client, hdrs = env["client"], env["hdrs"]
    sid, api_key = _create_and_enroll(client, hdrs, "CLI Sensor")
    s_hdrs = {"Authorization": f"Bearer {api_key}"}

    fp_smb = "a" * 32
    fp_redis = "b" * 32
    fp_telnet = "c" * 32

    # Run 1: discovers SMBv1 (445) & Redis (6379) on 192.168.10.5 plus Telnet (23) on 192.168.20.9.
    r1 = _sample_report(
        client_run_id="cli-run-fixed-0001",
        effective_cidrs=["192.168.10.0/24", "192.168.20.0/24"],
        effective_ports=[23, 445, 6379],
        findings=[
            _finding("INT-AD-001", "192.168.10.5", 445, severity="critical", title="SMBv1 Enabled", fp=fp_smb),
            _finding("INT-SVC-001", "192.168.10.5", 6379, severity="critical", title="Unauth Redis", fp=fp_redis),
            _finding("INT-AD-004", "192.168.20.9", 23, severity="high", title="Cleartext Telnet", fp=fp_telnet),
        ],
    )
    ing1 = client.post("/api/v1/network-scanner/sensor/runs/ingest", headers=s_hdrs, json=r1)
    assert ing1.status_code == 200 and ing1.json()["deduplicated"] is False
    first_run_id = ing1.json()["run_id"]

    # Duplicate CLI upload with identical client_run_id is idempotent.
    ing1_dup = client.post("/api/v1/network-scanner/sensor/runs/ingest", headers=s_hdrs, json=r1)
    assert ing1_dup.status_code == 200 and ing1_dup.json()["run_id"] == first_run_id and ing1_dup.json()["deduplicated"] is True

    # Partial-port run (`effective_ports=[445]` ONLY) with 0 findings on 192.168.10.0/24:
    # SMBv1 (port 445) auto-resolves, while Redis (port 6379, NOT probed!) MUST remain OPEN!
    r_port_subset = _sample_report(
        effective_cidrs=["192.168.10.0/24"],
        effective_ports=[445],
        findings=[],
    )
    assert client.post("/api/v1/network-scanner/sensor/runs/ingest", headers=s_hdrs, json=r_port_subset).status_code == 200
    by_fp = {
        f["fingerprint"]: f
        for f in client.get("/api/v1/network-scanner/findings?status=all", headers=hdrs).json()["findings"]
    }
    assert by_fp[fp_smb]["status"] == "resolved" and by_fp[fp_smb]["resolved_at"] is not None
    assert by_fp[fp_redis]["status"] == "open"    # port 6379 was NOT in effective_ports -> untouched!
    assert by_fp[fp_telnet]["status"] == "open"   # 192.168.20.9 was NOT in effective_cidrs -> untouched!

    # Admin accepts risk on Redis (verifies sensor_name is returned too).
    acc = client.patch(
        f"/api/v1/network-scanner/findings/{by_fp[fp_redis]['id']}",
        headers=hdrs,
        json={"status": "accepted", "accepted_note": "Isolated lab cache."},
    )
    assert acc.status_code == 200
    assert acc.json()["finding"]["status"] == "accepted"
    assert acc.json()["finding"]["sensor_name"] == "CLI Sensor"

    # Full-port run on 192.168.10.0/24 where Redis is still seen & SMBv1 regresses ->
    # Redis stays `accepted`, SMBv1 reopens to `open`!
    r_reopen = _sample_report(
        effective_cidrs=["192.168.10.0/24"],
        effective_ports=[445, 6379],
        findings=[
            _finding("INT-AD-001", "192.168.10.5", 445, severity="critical", title="SMBv1 Enabled", fp=fp_smb),
            _finding("INT-SVC-001", "192.168.10.5", 6379, severity="critical", title="Unauth Redis", fp=fp_redis),
        ],
    )
    assert client.post("/api/v1/network-scanner/sensor/runs/ingest", headers=s_hdrs, json=r_reopen).status_code == 200
    by_fp = {
        f["fingerprint"]: f
        for f in client.get("/api/v1/network-scanner/findings?status=all", headers=hdrs).json()["findings"]
    }
    assert by_fp[fp_smb]["status"] == "open" and by_fp[fp_smb]["resolved_at"] is None
    assert by_fp[fp_redis]["status"] == "accepted"

    # Truncated run covering 192.168.20.0/24 & port 23 with empty findings must NEVER auto-resolve Telnet!
    r_trunc = _sample_report(effective_cidrs=["192.168.20.0/24"], effective_ports=[23], truncated=True, findings=[])
    assert client.post("/api/v1/network-scanner/sensor/runs/ingest", headers=s_hdrs, json=r_trunc).status_code == 200
    by_fp = {
        f["fingerprint"]: f
        for f in client.get("/api/v1/network-scanner/findings?status=all", headers=hdrs).json()["findings"]
    }
    assert by_fp[fp_telnet]["status"] == "open"


# ── 5. Pause, revoke, cross-tenant isolation & org soft-delete ────────────
def test_pause_revoke_isolation_and_owner_org_delete(env, more):
    client, hdrs, urls, world = env["client"], env["hdrs"], env["urls"], env["world"]
    sid, api_key = _create_and_enroll(client, hdrs, "Branch Sensor")
    s_hdrs = {"Authorization": f"Bearer {api_key}"}

    # Pause sensor -> heartbeat reports paused, claim returns null, CLI ingest refused 409.
    paused = client.patch(f"/api/v1/network-scanner/sensors/{sid}", headers=hdrs, json={"status": "paused"})
    assert paused.status_code == 200 and paused.json()["sensor"]["status"] == "paused"
    hb = client.post(
        "/api/v1/network-scanner/sensor/heartbeat",
        headers=s_hdrs,
        json={"hostname": "h1", "os": "linux", "arch": "amd64", "sensor_version": "0.1.0", "allowed_cidrs": ["10.0.0.0/24"]},
    )
    assert hb.status_code == 200 and hb.json() == {"status": "paused"}
    assert client.post("/api/v1/network-scanner/sensor/claim", headers=s_hdrs).json() == {"job": None}
    assert client.post("/api/v1/network-scanner/sensor/runs/ingest", headers=s_hdrs, json=_sample_report()).status_code == 409

    # Cross-tenant isolation: second org cannot view, modify, queue, or revoke Org A's sensor.
    other_org = str(uuid4())
    other_user = str(uuid4())
    with _admin(urls) as conn:
        other_profile = conn.execute(
            "INSERT INTO profiles (id, email, full_name, email_verified_at) VALUES (%s, %s, 'Other Net', now()) RETURNING *",
            (other_user, f"other-net-{uuid4().hex[:8]}@example.test"),
        ).fetchone()
        conn.execute(
            "INSERT INTO organizations (id, name, slug, plan) VALUES (%s, 'Other Net Org', %s, 'scale')",
            (other_org, f"other-net-{uuid4().hex[:8]}"),
        )
        conn.execute(
            "INSERT INTO organization_members (org_id, user_id, role) VALUES (%s, %s, 'owner')",
            (other_org, other_user),
        )
        conn.commit()
    try:
        other_tok = sessions.issue_session(other_profile)["access_token"]
        other_hdrs = {"Authorization": f"Bearer {other_tok}", "X-Organization-Id": other_org}
        assert client.patch(f"/api/v1/network-scanner/sensors/{sid}", headers=other_hdrs, json={"name": "Hijack"}).status_code == 404
        assert client.delete(f"/api/v1/network-scanner/sensors/{sid}", headers=other_hdrs).status_code == 404
        assert client.post(f"/api/v1/network-scanner/sensors/{sid}/runs", headers=other_hdrs, json={}).status_code == 404
        assert client.get("/api/v1/network-scanner/overview", headers=other_hdrs).json()["sensors"] == []
    finally:
        with _admin(urls) as conn:
            conn.execute("DELETE FROM auth_sessions WHERE user_id = %s", (other_user,))
            conn.execute("DELETE FROM organizations WHERE id = %s", (other_org,))
            conn.execute("DELETE FROM profiles WHERE id = %s", (other_user,))
            conn.commit()

    # Resume, queue a run, then revoke -> run cancelled and sensor key immediately returns 401.
    assert client.patch(f"/api/v1/network-scanner/sensors/{sid}", headers=hdrs, json={"status": "active"}).status_code == 200
    q = client.post(f"/api/v1/network-scanner/sensors/{sid}/runs", headers=hdrs, json={})
    assert q.status_code == 202
    rid = q.json()["run"]["id"]

    rev = client.delete(f"/api/v1/network-scanner/sensors/{sid}", headers=hdrs)
    assert rev.status_code == 200 and rev.json()["runs_cancelled"] == 1
    assert client.get(f"/api/v1/network-scanner/runs/{rid}", headers=hdrs).json()["run"]["status"] == "cancelled"
    assert client.post("/api/v1/network-scanner/sensor/claim", headers=s_hdrs).status_code == 401

    # Owner soft-delete of org revokes active sensors & cancels queued/running runs.
    sid2, api_key2 = _create_and_enroll(client, hdrs, "Delete-Test Sensor")
    q2 = client.post(f"/api/v1/network-scanner/sensors/{sid2}/runs", headers=hdrs, json={})
    assert q2.status_code == 202
    owner_client = _signed_in(world)
    del_resp = owner_client.post(
        f"/api/v1/owner/organizations/{world['org']}/delete",
        headers=ORIGIN,
        json={"confirm_name": world["org_name"], "reason": "Acceptance test soft delete"},
    )
    assert del_resp.status_code == 200, del_resp.text
    assert del_resp.json()["network_sensors_revoked"] == 1
    assert del_resp.json()["network_runs_cancelled"] == 1
    assert client.post(
        "/api/v1/network-scanner/sensor/claim",
        headers={"Authorization": f"Bearer {api_key2}"},
    ).status_code == 401


def test_live_run_progress_streaming_and_cancel_signaling(env):
    client, hdrs = env["client"], env["hdrs"]
    sid, api_key = _create_and_enroll(client, hdrs, "Live Progress Sensor")
    s_hdrs = {"Authorization": f"Bearer {api_key}"}

    # Queue and claim a dashboard run.
    q = client.post(f"/api/v1/network-scanner/sensors/{sid}/runs", headers=hdrs, json={"requested_cidrs": ["192.168.10.0/24"]})
    assert q.status_code == 202, q.text
    rid = q.json()["run"]["id"]
    claimed = client.post("/api/v1/network-scanner/sensor/claim", headers=s_hdrs)
    assert claimed.status_code == 200 and claimed.json()["job"]["run_id"] == rid

    # Stream live mid-scan progress snapshot -> persisted and visible in both /overview and /runs/{id}.
    p1 = client.post(
        f"/api/v1/network-scanner/sensor/runs/{rid}/progress",
        headers=s_hdrs,
        json={
            "phase": "probing_ports",
            "percent": 62,
            "probes_completed": 175,
            "probes_total": 280,
            "hosts_targeted": 254,
            "live_hosts": 3,
            "open_ports": 7,
            "findings_so_far": 1,
            "current_target": "192.168.10.5",
            "recent_events": ["[+] 192.168.10.5:445/tcp (smb) open"],
            "hosts": [
                {
                    "ip": "192.168.10.5",
                    "open_ports": [{"port": 445, "protocol": "tcp", "service": "smb"}],
                }
            ],
        },
    )
    assert p1.status_code == 200 and p1.json() == {"ok": True, "status": "running"}

    detail = client.get(f"/api/v1/network-scanner/runs/{rid}", headers=hdrs)
    assert detail.status_code == 200
    run_doc = detail.json()["run"]
    assert run_doc["hosts_targeted"] == 254
    assert run_doc["hosts_discovered"] == 3
    assert run_doc["open_ports_count"] == 7
    assert run_doc["progress"]["phase"] == "probing_ports"
    assert run_doc["progress"]["percent"] == 62
    assert run_doc["progress"]["recent_events"] == ["[+] 192.168.10.5:445/tcp (smb) open"]
    assert len(run_doc["hosts"]) == 1 and run_doc["hosts"][0]["ip"] == "192.168.10.5"

    # Admin cancels run -> next progress report immediately tells daemon status="cancelled".
    cancelled = client.post(f"/api/v1/network-scanner/runs/{rid}/cancel", headers=hdrs)
    assert cancelled.status_code == 200 and cancelled.json()["run"]["status"] == "cancelled"
    p2 = client.post(
        f"/api/v1/network-scanner/sensor/runs/{rid}/progress",
        headers=s_hdrs,
        json={"phase": "running_checks", "percent": 90},
    )
    assert p2.status_code == 200 and p2.json() == {"ok": False, "status": "cancelled"}


def test_two_stage_run_only_auto_resolves_fully_probed_hosts(env):
    client, hdrs = env["client"], env["hdrs"]
    _sid, api_key = _create_and_enroll(client, hdrs, "Two-stage Sensor")
    s_hdrs = {"Authorization": f"Bearer {api_key}"}
    fp_probed = "d" * 32
    fp_skipped = "e" * 32
    cidrs = ["192.168.30.0/24"]

    seed = _sample_report(
        effective_cidrs=cidrs,
        effective_ports=[445],
        findings=[
            _finding("INT-AD-001", "192.168.30.5", 445, severity="critical", title="SMBv1 Enabled", fp=fp_probed),
            _finding("INT-AD-001", "192.168.30.9", 445, severity="critical", title="SMBv1 Enabled", fp=fp_skipped),
        ],
    )
    assert client.post("/api/v1/network-scanner/sensor/runs/ingest", headers=s_hdrs, json=seed).status_code == 200

    def statuses() -> dict:
        rows = client.get("/api/v1/network-scanner/findings?status=all", headers=hdrs).json()["findings"]
        return {f["fingerprint"]: f["status"] for f in rows}

    # A two-stage run that probed no host on the full port set must not resolve anything.
    none_probed = _sample_report(effective_cidrs=cidrs, effective_ports=[445], findings=[])
    none_probed.update({"discovery_mode": "two_stage", "probed_hosts": []})
    assert client.post("/api/v1/network-scanner/sensor/runs/ingest", headers=s_hdrs, json=none_probed).status_code == 200
    assert statuses()[fp_probed] == "open" and statuses()[fp_skipped] == "open"

    # Only the host that was fully probed (and no longer shows the finding) is resolved; the host the
    # two-stage discovery skipped keeps its finding open.
    one_probed = _sample_report(effective_cidrs=cidrs, effective_ports=[445], findings=[])
    one_probed.update({"discovery_mode": "two_stage", "probed_hosts": ["192.168.30.5"]})
    assert client.post("/api/v1/network-scanner/sensor/runs/ingest", headers=s_hdrs, json=one_probed).status_code == 200
    current = statuses()
    assert current[fp_probed] == "resolved"
    assert current[fp_skipped] == "open"

    # A full sweep (field absent, as every pre-v0.3.0 sensor sends) still resolves as before.
    full = _sample_report(effective_cidrs=cidrs, effective_ports=[445], findings=[])
    assert client.post("/api/v1/network-scanner/sensor/runs/ingest", headers=s_hdrs, json=full).status_code == 200
    assert statuses()[fp_skipped] == "resolved"

    # Malformed discovery fields are rejected before anything is written.
    bad_ip = _sample_report(effective_cidrs=cidrs, effective_ports=[445], findings=[])
    bad_ip.update({"discovery_mode": "two_stage", "probed_hosts": ["not-an-ip"]})
    assert client.post("/api/v1/network-scanner/sensor/runs/ingest", headers=s_hdrs, json=bad_ip).status_code == 422
    bad_mode = _sample_report(effective_cidrs=cidrs, effective_ports=[445], findings=[])
    bad_mode.update({"discovery_mode": "partial"})
    assert client.post("/api/v1/network-scanner/sensor/runs/ingest", headers=s_hdrs, json=bad_mode).status_code == 422


def test_sensor_can_retire_only_itself_when_setup_replaces_it(env):
    client, hdrs = env["client"], env["hdrs"]
    old_sid, old_key = _create_and_enroll(client, hdrs, "Old Enrollment")
    new_sid, new_key = _create_and_enroll(client, hdrs, "New Enrollment")
    old_hdrs = {"Authorization": f"Bearer {old_key}"}
    new_hdrs = {"Authorization": f"Bearer {new_key}"}

    q = client.post(f"/api/v1/network-scanner/sensors/{old_sid}/runs", headers=hdrs, json={})
    assert q.status_code == 202
    rid = q.json()["run"]["id"]

    retired = client.post("/api/v1/network-scanner/sensor/retire", headers=old_hdrs)
    assert retired.status_code == 200, retired.text
    assert retired.json() == {"retired": True, "sensor_id": old_sid, "runs_cancelled": 1}
    assert client.get(f"/api/v1/network-scanner/runs/{rid}", headers=hdrs).json()["run"]["status"] == "cancelled"

    # The retired key is dead; the replacement sensor is untouched.
    assert client.post("/api/v1/network-scanner/sensor/claim", headers=old_hdrs).status_code == 401
    assert client.post("/api/v1/network-scanner/sensor/retire", headers=old_hdrs).status_code == 401
    assert client.post("/api/v1/network-scanner/sensor/claim", headers=new_hdrs).status_code == 200
    statuses = {
        s["id"]: s["status"]
        for s in client.get("/api/v1/network-scanner/overview?include_revoked=true", headers=hdrs).json()["sensors"]
    }
    assert statuses[old_sid] == "revoked"
    assert statuses[new_sid] == "active"

    assert client.post("/api/v1/network-scanner/sensor/retire").status_code == 401


# ── Inventory: latest finished vs latest completed run per sensor ─────────
def test_inventory_reports_latest_finished_and_completed_runs_per_sensor(env, more):
    client, hdrs, urls, world = env["client"], env["hdrs"], env["urls"], env["world"]
    sid_a, key_a = _create_and_enroll(client, hdrs, "A Sensor")
    a_hdrs = {"Authorization": f"Bearer {key_a}"}
    sid_b, key_b = _create_and_enroll(client, hdrs, "B Revoked Sensor")

    # Clean completed run with fewer stored hosts than discovered -> truncated host list.
    report = _sample_report(effective_ports=[445], findings=[])
    report["hosts_discovered"] = 2
    assert len(report["hosts"]) == 1
    assert client.post("/api/v1/network-scanner/sensor/runs/ingest", headers=a_hdrs, json=report).status_code == 200

    # Newer dashboard run that fails.
    queued = client.post(f"/api/v1/network-scanner/sensors/{sid_a}/runs", headers=hdrs, json={})
    assert queued.status_code == 202, queued.text
    failed_id = queued.json()["run"]["id"]
    job = client.post("/api/v1/network-scanner/sensor/claim", headers=a_hdrs).json()["job"]
    assert job["run_id"] == failed_id
    assert client.post(
        f"/api/v1/network-scanner/sensor/runs/{failed_id}/fail",
        headers=a_hdrs,
        json={"error_message": "scan aborted"},
    ).status_code == 200

    # Revoked sensor must not be listed, even though it has a completed run.
    assert client.post(
        "/api/v1/network-scanner/sensor/runs/ingest",
        headers={"Authorization": f"Bearer {key_b}"},
        json=_sample_report(),
    ).status_code == 200
    assert client.delete(f"/api/v1/network-scanner/sensors/{sid_b}", headers=hdrs).status_code == 200

    # Another org with its own sensor and run must never leak.
    other_org, other_user = str(uuid4()), str(uuid4())
    with _admin(urls) as conn:
        other_profile = conn.execute(
            "INSERT INTO profiles (id, email, full_name, email_verified_at) VALUES (%s, %s, 'Other Inv', now()) RETURNING *",
            (other_user, f"other-inv-{uuid4().hex[:8]}@example.test"),
        ).fetchone()
        conn.execute(
            "INSERT INTO organizations (id, name, slug, plan) VALUES (%s, 'Other Inv Org', %s, 'scale')",
            (other_org, f"other-inv-{uuid4().hex[:8]}"),
        )
        conn.execute(
            "INSERT INTO organization_members (org_id, user_id, role) VALUES (%s, %s, 'owner')",
            (other_org, other_user),
        )
        conn.commit()
    try:
        other_tok = sessions.issue_session(other_profile)["access_token"]
        other_hdrs = {"Authorization": f"Bearer {other_tok}", "X-Organization-Id": other_org}
        other_sid, other_key = _create_and_enroll(client, other_hdrs, "Other Org Sensor")
        # Every discovered host is stored -> the host list is not truncated.
        complete = _sample_report()
        complete["hosts_discovered"] = len(complete["hosts"])
        assert client.post(
            "/api/v1/network-scanner/sensor/runs/ingest",
            headers={"Authorization": f"Bearer {other_key}"},
            json=complete,
        ).status_code == 200

        resp = client.get("/api/v1/network-scanner/inventory", headers=hdrs)
        assert resp.status_code == 200, resp.text
        sensors = resp.json()["sensors"]
        assert [s["sensor_id"] for s in sensors] == [sid_a]
        assert sid_b not in resp.text
        assert other_sid not in resp.text
        entry = sensors[0]
        assert entry["sensor_name"] == "A Sensor"
        assert entry["latest_finished_run"]["id"] == failed_id
        assert entry["latest_finished_run"]["status"] == "failed"
        assert entry["latest_finished_run"]["error_message"] == "scan aborted"
        done = entry["latest_completed_run"]
        assert done["status"] == "completed" and done["id"] != failed_id
        assert len(done["hosts"]) == 1 and done["hosts"][0]["ip"] == "192.168.10.5"
        assert done["hosts_discovered"] == 2 and done["hosts_truncated"] is True

        other_inv = client.get("/api/v1/network-scanner/inventory", headers=other_hdrs).json()["sensors"]
        assert [s["sensor_id"] for s in other_inv] == [other_sid]
        assert other_inv[0]["latest_finished_run"]["status"] == "completed"
        other_done = other_inv[0]["latest_completed_run"]
        assert len(other_done["hosts"]) == other_done["hosts_discovered"] == 1
        assert other_done["hosts_truncated"] is False
    finally:
        with _admin(urls) as conn:
            conn.execute("DELETE FROM network_sensors WHERE org_id = %s", (other_org,))
            conn.execute("DELETE FROM auth_sessions WHERE user_id = %s", (other_user,))
            conn.execute("DELETE FROM organizations WHERE id = %s", (other_org,))
            conn.execute("DELETE FROM profiles WHERE id = %s", (other_user,))
            conn.commit()
