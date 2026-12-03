"""Internal Read-Only Posture Phase 1 acceptance tests against real migrated PostgreSQL as cyphward_app.

Verifies:
- Migration idempotency, RLS enabled, zero PUBLIC/anon/authenticated grants, and exact
  least-privilege cyphward_app grants (posture_check_results is strictly append-only).
- DB constraints & guard trigger (AWS cannot store secrets; disconnected wipes secrets;
  provider/external_id immutable; disconnected cannot reactivate).
- Full AWS (AssumeRole + ExternalId) & Microsoft 365 (sealed secret) lifecycles through
  customer API and outbound-only worker protocol.
- Plaintext secret and secret_ciphertext NEVER appear in any customer API response or audit_log;
  worker unseals with exact (org_id, connection_id, provider) AAD binding.
- Concurrent worker claims (FOR UPDATE SKIP LOCKED), global concurrency cap, SHA-256 hashed
  claim token fencing, lease expiry, transient retries vs permanent failures.
- Cross-tenant isolation, suspension exclusion, owner org soft-delete secret wiping + run
  cancellation, and org purge cascade.
"""
import concurrent.futures
import json
import os
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

import psycopg
import pytest
from fastapi.testclient import TestClient
from psycopg.rows import dict_row

from backend.app.core import config, sessions
from backend.app.main import app
from backend.app.posture import crypto, store as posture_store
from backend.app.snapshots import builder as snapshot_builder
from backend.tests.test_owner_phase1_postgres import _admin, _customer_token, more  # noqa: F401
from backend.tests.test_owner_views_postgres import ORIGIN, _signed_in, urls, world  # noqa: F401

MIGRATION = Path(__file__).resolve().parents[2] / "supabase" / "migrations" / "20261110100000_internal_posture.sql"
WORKER_KEY = "posture-worker-pg-test-key-distinct"
COLLECTOR_ARN = "arn:aws:iam::313092058955:role/cyphward-posture-collector"
CYPHWARD_AWS_ACCT = "313092058955"


def _worker_headers(worker: str = "pw-1", key: str = WORKER_KEY, **over):
    h = {
        "Authorization": f"Bearer {key}",
        "X-Scanner-Id": worker,
        "X-Timestamp": str(int(time.time())),
        "X-Posture-Protocol": "1",
        "X-Scanner-Capabilities": "internal_posture",
    }
    h.update(over)
    return h


def _claim_headers(job: dict, worker: str = "pw-1", **over):
    h = _worker_headers(worker=worker)
    h["X-Claim-Generation"] = str(job["claim_generation"])
    h["X-Claim-Token"] = job["claim_token"]
    h.update(over)
    return h


def _aws_check(key="aws.iam.root_mfa_enabled", status="pass", **over):
    row = {
        "check_key": key,
        "title": "Root account MFA enabled",
        "severity": "critical",
        "status": status,
        "reason_code": "root_mfa_enabled" if status == "pass" else "root_mfa_disabled",
        "summary": "AWS root account MFA verified." if status == "pass" else "AWS root account has no MFA.",
        "resources_evaluated": 1,
        "resources_failing": 0 if status == "pass" else 1,
        "evidence": {"account_mfa_enabled": status == "pass"},
        "remediation_hint": "Enable MFA on the AWS root user.",
        "observed_at": datetime.now(timezone.utc).isoformat(),
    }
    row.update(over)
    return row


@pytest.fixture
def env(urls, world, monkeypatch):
    pub, priv = crypto.generate_keypair("pgk1")

    @contextmanager
    def _get_db():
        with psycopg.connect(urls[0], row_factory=dict_row) as c:
            yield c

    monkeypatch.setattr(posture_store, "get_db", _get_db)
    monkeypatch.setattr(config, "INTERNAL_POSTURE_ENABLED", True)
    monkeypatch.setattr(config, "POSTURE_WORKER_API_KEY", WORKER_KEY)
    monkeypatch.setattr(config, "POSTURE_WORKER_IDS", [])
    monkeypatch.setattr(config, "POSTURE_COLLECTOR_AWS_PRINCIPAL_ARN", COLLECTOR_ARN)
    monkeypatch.setattr(config, "POSTURE_CYPHWARD_AWS_ACCOUNT_ID", CYPHWARD_AWS_ACCT)
    monkeypatch.setattr(config, "POSTURE_SEAL_PUBLIC_KEY", pub)
    monkeypatch.setattr(config, "POSTURE_CLAIM_MIN_INTERVAL_SECONDS", 0)
    monkeypatch.setattr(config, "POSTURE_TEST_COOLDOWN_SECONDS", 0)
    monkeypatch.setattr(config, "POSTURE_COLLECT_COOLDOWN_SECONDS", 0)
    monkeypatch.setattr(config, "POSTURE_MAX_RUNNING_JOBS", 4)
    monkeypatch.setattr(config, "POSTURE_MAX_CONNECTIONS_PER_ORG", 5)

    # Ensure the test world org is on Scale plan (Cloud Security entitled).
    with _admin(urls) as conn:
        conn.execute("UPDATE organizations SET plan = 'scale' WHERE id = %s", (world["org"],))

    token = _customer_token(world, urls)
    client = TestClient(app)
    hdrs = {"Authorization": f"Bearer {token}", "X-Organization-Id": world["org"]}
    try:
        yield {"client": client, "hdrs": hdrs, "pub": pub, "priv": priv, "urls": urls, "world": world}
    finally:
        with _admin(urls) as conn:
            conn.execute("DELETE FROM posture_connections WHERE org_id = %s", (world["org"],))


def _table_grants(conn, table: str) -> set:
    rows = conn.execute(
        "SELECT privilege_type FROM information_schema.role_table_grants "
        "WHERE table_schema = 'public' AND table_name = %s AND grantee = 'cyphward_app'",
        (table,),
    ).fetchall()
    return {r["privilege_type"] for r in rows}


# ── Migration idempotency, RLS & grants ────────────────────────────────────
def test_migration_is_idempotent_with_rls_and_append_only_grants(urls):
    sql = MIGRATION.read_text(encoding="utf-8")
    with _admin(urls) as conn:
        conn.execute(sql)  # re-apply cleanly on already-migrated DB
        for tbl in ("posture_connections", "posture_runs", "posture_check_results"):
            rls = conn.execute("SELECT relrowsecurity FROM pg_class WHERE relname = %s", (tbl,)).fetchone()
            assert rls and rls["relrowsecurity"] is True, tbl
            # PUBLIC / anon / authenticated must hold zero privileges.
            for role in ("public", "anon", "authenticated"):
                exists = role == "public" or conn.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (role,)).fetchone()
                if exists:
                    for priv in ("SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"):
                        has = conn.execute("SELECT has_table_privilege(%s, %s, %s) AS h", (role, tbl, priv)).fetchone()["h"]
                        assert not has, f"{role} has {priv} on {tbl}"

        assert _table_grants(conn, "posture_connections") == {"SELECT", "INSERT", "UPDATE"}
        assert _table_grants(conn, "posture_runs") == {"SELECT", "INSERT", "UPDATE"}
        assert _table_grants(conn, "posture_check_results") == {"SELECT", "INSERT"}


def test_db_constraints_and_guard_trigger_enforce_invariants(urls, world):
    with _admin(urls) as conn:
        # AWS row cannot store secret_ciphertext.
        with pytest.raises(psycopg.errors.CheckViolation):
            conn.execute(
                """INSERT INTO posture_connections
                (org_id, provider, display_name, external_id, secret_ciphertext, secret_hint, status)
                VALUES (%s, 'aws', 'Bad AWS', %s, %s, '…1234', 'pending')""",
                (world["org"], f"cw-ext-{'a' * 40}", f"cw-seal-v1:k1:{'b' * 60}"),
            )
            conn.rollback()
    with _admin(urls) as conn:
        ext = f"cw-ext-{'c' * 40}"
        cid = conn.execute(
            """INSERT INTO posture_connections
            (org_id, provider, display_name, external_id, status)
            VALUES (%s, 'aws', 'Immutable Test', %s, 'pending') RETURNING id""",
            (world["org"], ext),
        ).fetchone()["id"]
        # external_id is immutable after insert.
        with pytest.raises(psycopg.errors.CheckViolation):
            conn.execute("UPDATE posture_connections SET external_id = %s WHERE id = %s", (f"cw-ext-{'d' * 40}", cid))
        conn.rollback()
        # provider is immutable after insert.
        with pytest.raises(psycopg.errors.CheckViolation):
            conn.execute("UPDATE posture_connections SET provider = 'microsoft_365' WHERE id = %s", (cid,))
        conn.rollback()
        # Disconnected connection cannot reactivate.
        conn.execute("UPDATE posture_connections SET status = 'disconnected', disconnected_at = now() WHERE id = %s", (cid,))
        with pytest.raises(psycopg.errors.CheckViolation):
            conn.execute("UPDATE posture_connections SET status = 'connected', disconnected_at = NULL WHERE id = %s", (cid,))
        conn.rollback()
        conn.execute("DELETE FROM posture_connections WHERE id = %s", (cid,))


# ── End-to-end AWS lifecycle ───────────────────────────────────────────────
def test_aws_prepare_connect_claim_collect_and_cross_tenant_isolation(env, urls, world, more):
    client, hdrs = env["client"], env["hdrs"]

    # 1. Prepare AWS setup token.
    prep = client.post("/api/v1/posture/connections/aws/prepare", headers=hdrs)
    assert prep.status_code == 200, prep.text
    pbody = prep.json()
    assert pbody["external_id"].startswith("cw-ext-")
    assert pbody["collector_principal_arn"] == COLLECTOR_ARN

    # Self-assumption of Cyphward's own AWS account is refused.
    self_resp = client.post("/api/v1/posture/connections", headers=hdrs, json={
        "provider": "aws",
        "display_name": "Self Account",
        "role_arn": f"arn:aws:iam::{CYPHWARD_AWS_ACCT}:role/SelfRole",
        "regions": ["af-south-1"],
        "prepare_token": pbody["prepare_token"],
    })
    assert self_resp.status_code == 400

    # 2. Create AWS connection (queues initial test run).
    created = client.post("/api/v1/posture/connections", headers=hdrs, json={
        "provider": "aws",
        "display_name": "Production AWS",
        "role_arn": "arn:aws:iam::222233334444:role/CyphwardReadOnly",
        "regions": ["af-south-1", "eu-west-1"],
        "prepare_token": pbody["prepare_token"],
    })
    assert created.status_code == 201, created.text
    conn_data = created.json()["connection"]
    test_run = created.json()["run"]
    assert conn_data["provider"] == "aws"
    assert conn_data["external_account_id"] == "222233334444"
    assert conn_data["external_id"] == pbody["external_id"]
    assert "secret_ciphertext" not in conn_data
    assert test_run["kind"] == "test" and test_run["status"] == "queued"

    # Replaying the same prepare_token fails with 409 (unique external_id).
    replay = client.post("/api/v1/posture/connections", headers=hdrs, json={
        "provider": "aws",
        "display_name": "Replay AWS",
        "role_arn": "arn:aws:iam::222233334444:role/CyphwardReadOnly2",
        "regions": ["af-south-1"],
        "prepare_token": pbody["prepare_token"],
    })
    assert replay.status_code == 409

    # 3. Worker claims the test run; claim token is stored hashed only.
    claimed = client.post("/api/v1/posture-worker/claim", headers=_worker_headers())
    assert claimed.status_code == 200, claimed.text
    job = claimed.json()
    assert job["run_id"] == test_run["id"]
    assert job["kind"] == "test"
    assert job["external_id"] == pbody["external_id"]
    assert job["secret_ciphertext"] is None
    with _admin(urls) as conn:
        row = conn.execute("SELECT claim_token_hash FROM posture_runs WHERE id = %s", (job["run_id"],)).fetchone()
        assert row["claim_token_hash"] and row["claim_token_hash"] != job["claim_token"]

    # Heartbeat works with valid claim, fails 409 with wrong token or generation.
    assert client.post(f"/api/v1/posture-worker/runs/{job['run_id']}/heartbeat", headers=_claim_headers(job)).status_code == 200
    assert client.post(
        f"/api/v1/posture-worker/runs/{job['run_id']}/heartbeat",
        headers=_claim_headers(job, **{"X-Claim-Generation": "99"}),
    ).status_code == 409

    # Completing with wrong verified AWS account ID permanently fails run and returns 409.
    bad_acct = client.post(
        f"/api/v1/posture-worker/runs/{job['run_id']}/complete",
        headers=_claim_headers(job),
        json={"verified_account_id": "999988887777", "checks": []},
    )
    assert bad_acct.status_code == 409
    with _admin(urls) as conn:
        m_run = conn.execute("SELECT status, error_code, claim_token_hash FROM posture_runs WHERE id = %s", (job["run_id"],)).fetchone()
        assert m_run["status"] == "failed" and m_run["error_code"] == "account_mismatch" and m_run["claim_token_hash"] is None

    # Queue a fresh test run and complete it cleanly with the matching account ID.
    test2 = client.post(f"/api/v1/posture/connections/{conn_data['id']}/test", headers=hdrs)
    assert test2.status_code == 202
    job = client.post("/api/v1/posture-worker/claim", headers=_worker_headers()).json()
    done_test = client.post(
        f"/api/v1/posture-worker/runs/{job['run_id']}/complete",
        headers=_claim_headers(job),
        json={"verified_account_id": "222233334444", "checks": []},
    )
    assert done_test.status_code == 202, done_test.text

    # 4. Trigger collect run and complete with checks.
    collect = client.post(f"/api/v1/posture/connections/{conn_data['id']}/collect", headers=hdrs)
    assert collect.status_code == 202, collect.text
    collect_run = collect.json()["run"]
    # Second concurrent collect refused (409).
    assert client.post(f"/api/v1/posture/connections/{conn_data['id']}/collect", headers=hdrs).status_code == 409

    cjob = client.post("/api/v1/posture-worker/claim", headers=_worker_headers()).json()
    assert cjob["run_id"] == collect_run["id"] and cjob["kind"] == "collect"

    # Empty checks on collect run refused (422); cross-provider check key refused (422).
    assert client.post(
        f"/api/v1/posture-worker/runs/{cjob['run_id']}/complete",
        headers=_claim_headers(cjob),
        json={"verified_account_id": "222233334444", "checks": []},
    ).status_code == 422
    assert client.post(
        f"/api/v1/posture-worker/runs/{cjob['run_id']}/complete",
        headers=_claim_headers(cjob),
        json={"verified_account_id": "222233334444", "checks": [_aws_check(key="m365.identity.admin_mfa_enforced")]},
    ).status_code == 422

    comp = client.post(
        f"/api/v1/posture-worker/runs/{cjob['run_id']}/complete",
        headers=_claim_headers(cjob),
        json={
            "verified_account_id": "222233334444",
            "checks": [
                _aws_check("aws.iam.root_mfa_enabled", "pass"),
                _aws_check("aws.s3.buckets_no_public_access", "fail", title="Public S3 bucket", summary="1 bucket allows public reads."),
            ],
        },
    )
    assert comp.status_code == 202
    assert comp.json()["summary"] == {"passed": 1, "failed": 1, "not_evaluated": 0, "not_applicable": 0, "total": 2}

    # Verify append-only: cyphward_app cannot UPDATE posture_check_results.
    with psycopg.connect(urls[0], row_factory=dict_row) as app_conn:
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            app_conn.execute("UPDATE posture_check_results SET status = 'pass' WHERE run_id = %s", (collect_run["id"],))
            app_conn.rollback()

    # 5. Overview & run inspection.
    ov = client.get("/api/v1/posture/overview", headers=hdrs)
    assert ov.status_code == 200
    assert ov.json()["summary"] == {"pass": 1, "fail": 1, "not_evaluated": 0, "not_applicable": 0, "total": 2, "active_connections": 1}
    assert len(ov.json()["checks"]) == 2
    run_detail = client.get(f"/api/v1/posture/runs/{collect_run['id']}", headers=hdrs)
    assert run_detail.status_code == 200 and len(run_detail.json()["checks"]) == 2

    # 6. Cross-tenant isolation: another org cannot access or mutate this connection/run.
    other_org = str(uuid4())
    other_user = str(uuid4())
    with _admin(urls) as conn:
        other_profile = conn.execute(
            "INSERT INTO profiles (id, email, full_name, email_verified_at) VALUES (%s, %s, 'Other', now()) RETURNING *",
            (other_user, f"other-{uuid4().hex[:8]}@example.test"),
        ).fetchone()
        conn.execute("INSERT INTO organizations (id, name, slug, plan) VALUES (%s, 'Other Org', %s, 'scale')",
                     (other_org, f"other-{uuid4().hex[:8]}"))
        conn.execute("INSERT INTO organization_members (org_id, user_id, role) VALUES (%s, %s, 'owner')", (other_org, other_user))
    try:
        ohdrs = {"Authorization": f"Bearer {sessions.issue_session(other_profile)['access_token']}", "X-Organization-Id": other_org}
        assert client.get(f"/api/v1/posture/runs/{collect_run['id']}", headers=ohdrs).status_code == 404
        assert client.patch(f"/api/v1/posture/connections/{conn_data['id']}", headers=ohdrs, json={"display_name": "Stolen"}).status_code == 404
        assert client.delete(f"/api/v1/posture/connections/{conn_data['id']}", headers=ohdrs).status_code == 404
        assert client.get("/api/v1/posture/connections", headers=ohdrs).json()["connections"] == []
    finally:
        with _admin(urls) as conn:
            conn.execute("DELETE FROM organizations WHERE id = %s", (other_org,))
            conn.execute("DELETE FROM profiles WHERE id = %s", (other_user,))


# ── Microsoft 365 secret sealing, rotation, and disconnect wiping ──────────
def test_m365_secret_sealing_rotation_and_disconnect_wipe(env, urls, world):
    client, hdrs = env["client"], env["hdrs"]
    tenant_id, client_id = str(uuid4()), str(uuid4())
    secret_v1 = "M365~FirstSuperSecretValue9911"
    secret_v2 = "M365~RotatedSecondSecret8822"

    created = client.post("/api/v1/posture/connections", headers=hdrs, json={
        "provider": "microsoft_365",
        "display_name": "Corporate Entra ID",
        "tenant_id": tenant_id,
        "client_id": client_id,
        "client_secret": secret_v1,
    })
    assert created.status_code == 201, created.text
    raw_json = created.text
    assert secret_v1 not in raw_json
    assert "cw-seal-v1:" not in raw_json
    assert "secret_ciphertext" not in created.json()["connection"]
    assert created.json()["connection"]["secret_hint"] == "…9911"
    cid = created.json()["connection"]["id"]

    # Confirm DB stores only sealed envelope (never plaintext) and audit_log never leaks secret.
    with _admin(urls) as conn:
        db_row = conn.execute("SELECT secret_ciphertext FROM posture_connections WHERE id = %s", (cid,)).fetchone()
        assert db_row["secret_ciphertext"].startswith("cw-seal-v1:pgk1:")
        assert secret_v1 not in db_row["secret_ciphertext"]
        audits = conn.execute("SELECT metadata::text AS m FROM audit_log WHERE org_id = %s", (world["org"],)).fetchall()
        assert all(secret_v1 not in r["m"] and "cw-seal-v1:" not in r["m"] for r in audits)

    # Worker claims job and unseals secret_v1 using private key + exact (org_id, connection_id, provider) AAD.
    job1 = client.post("/api/v1/posture-worker/claim", headers=_worker_headers()).json()
    assert job1["secret_ciphertext"] == db_row["secret_ciphertext"]
    unsealed1 = crypto.unseal_secret(
        job1["secret_ciphertext"],
        org_id=job1["organization_id"],
        connection_id=job1["connection_id"],
        provider=job1["provider"],
        private_keys_spec=env["priv"],
    )
    assert unsealed1 == secret_v1
    assert client.post(
        f"/api/v1/posture-worker/runs/{job1['run_id']}/complete",
        headers=_claim_headers(job1),
        json={"verified_account_id": tenant_id, "checks": []},
    ).status_code == 202

    # Rotate secret via PATCH.
    rot = client.patch(f"/api/v1/posture/connections/{cid}", headers=hdrs, json={"client_secret": secret_v2})
    assert rot.status_code == 200
    assert secret_v2 not in rot.text and "secret_ciphertext" not in rot.json()["connection"]
    assert rot.json()["connection"]["secret_hint"] == "…8822"

    # Enqueue a run, claim it, verify worker unseals secret_v2, then disconnect mid-run!
    assert client.post(f"/api/v1/posture/connections/{cid}/test", headers=hdrs).status_code == 202
    job2 = client.post("/api/v1/posture-worker/claim", headers=_worker_headers()).json()
    assert crypto.unseal_secret(
        job2["secret_ciphertext"],
        org_id=job2["organization_id"],
        connection_id=job2["connection_id"],
        provider="microsoft_365",
        private_keys_spec=env["priv"],
    ) == secret_v2

    # Disconnect wipes secret_ciphertext immediately and fences the running worker.
    disc = client.delete(f"/api/v1/posture/connections/{cid}", headers=hdrs)
    assert disc.status_code == 200
    assert disc.json()["runs_cancelled"] == 1
    with _admin(urls) as conn:
        wiped = conn.execute("SELECT status, secret_ciphertext, secret_hint, disconnected_at FROM posture_connections WHERE id = %s", (cid,)).fetchone()
        assert wiped["status"] == "disconnected"
        assert wiped["secret_ciphertext"] is None and wiped["secret_hint"] is None and wiped["disconnected_at"] is not None

    # In-flight worker trying to complete or heartbeat after disconnect is rejected 409.
    assert client.post(
        f"/api/v1/posture-worker/runs/{job2['run_id']}/complete",
        headers=_claim_headers(job2),
        json={"verified_account_id": tenant_id, "checks": []},
    ).status_code == 409


# ── Concurrency, retries, suspension & org soft-delete/purge ───────────────
def test_concurrent_claims_and_transient_vs_permanent_failures(env, monkeypatch):
    client, hdrs = env["client"], env["hdrs"]
    # Create 2 AWS connections -> 2 queued test runs.
    for i in range(2):
        prep = client.post("/api/v1/posture/connections/aws/prepare", headers=hdrs).json()
        r = client.post("/api/v1/posture/connections", headers=hdrs, json={
            "provider": "aws",
            "display_name": f"AWS Env {i}",
            "role_arn": f"arn:aws:iam::11112222333{i}:role/ReadOnly",
            "regions": ["af-south-1"],
            "prepare_token": prep["prepare_token"],
        })
        assert r.status_code == 201

    # Global cap = 1 must hold even under concurrent claim races (advisory lock).
    monkeypatch.setattr(config, "POSTURE_MAX_RUNNING_JOBS", 1)
    def _race_cap(wid):
        return client.post("/api/v1/posture-worker/claim", headers=_worker_headers(wid))

    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        cap_resps = list(pool.map(_race_cap, ("pw-cap-1", "pw-cap-2", "pw-cap-3")))
    wins = [r for r in cap_resps if r.status_code == 200]
    empties = [r for r in cap_resps if r.status_code == 204]
    assert len(wins) == 1 and len(empties) == 2
    j1 = wins[0]
    j1_worker = j1.request.headers["X-Scanner-Id"]

    # Transient failure requeues (attempts=1 < max_attempts=3).
    fail1 = client.post(
        f"/api/v1/posture-worker/runs/{j1.json()['run_id']}/fail",
        headers=_claim_headers(j1.json(), j1_worker),
        json={"error_code": "aws_throttled", "error_summary": "Rate exceeded; retrying.", "permanent": False},
    )
    assert fail1.status_code == 200 and fail1.json()["status"] == "requeued"

    # Raise cap to 4 and race two concurrent claims: each worker gets a distinct run_id.
    monkeypatch.setattr(config, "POSTURE_MAX_RUNNING_JOBS", 4)
    def _do_claim(wid):
        return client.post("/api/v1/posture-worker/claim", headers=_worker_headers(wid))

    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        r_a, r_b = list(pool.map(_do_claim, ("pw-race-1", "pw-race-2")))
    assert r_a.status_code == 200 and r_b.status_code == 200
    assert r_a.json()["run_id"] != r_b.json()["run_id"]

    # Permanent failure marks run failed and connection status='error'.
    job_a = r_a.json()
    pf = client.post(
        f"/api/v1/posture-worker/runs/{job_a['run_id']}/fail",
        headers=_claim_headers(job_a, "pw-race-1"),
        json={"error_code": "access_denied", "error_summary": "sts:AssumeRole denied.", "permanent": True},
    )
    assert pf.status_code == 200 and pf.json()["status"] == "failed"
    conns = {c["id"]: c for c in client.get("/api/v1/posture/connections", headers=hdrs).json()["connections"]}
    assert conns[job_a["connection_id"]]["status"] == "error"
    assert conns[job_a["connection_id"]]["last_error_code"] == "access_denied"


def test_suspended_org_skipped_and_soft_delete_wipes_secrets_and_cancels_runs(env, urls, world, more):
    client, hdrs = env["client"], env["hdrs"]
    created = client.post("/api/v1/posture/connections", headers=hdrs, json={
        "provider": "microsoft_365",
        "display_name": "Delete Cleanup Entra",
        "tenant_id": str(uuid4()),
        "client_id": str(uuid4()),
        "client_secret": "M365~MustBeWipedOnSoftDelete77",
    })
    assert created.status_code == 201
    cid = created.json()["connection"]["id"]
    rid = created.json()["run"]["id"]

    # Suspending org prevents worker from claiming its queued run.
    with _admin(urls) as conn:
        conn.execute(
            "INSERT INTO organization_suspensions (org_id, status, changed_at) VALUES (%s, 'suspended', now()) "
            "ON CONFLICT (org_id) DO UPDATE SET status = 'suspended', changed_at = now()",
            (world["org"],),
        )
    assert client.post("/api/v1/posture-worker/claim", headers=_worker_headers()).status_code == 204

    # Owner soft-deletes the organization -> posture connection disconnected, secret wiped, queued run cancelled.
    owner = _signed_in(world)
    resp = owner.post(
        f"/api/v1/owner/organizations/{world['org']}/delete",
        json={"confirm_name": world["org_name"], "reason": "Customer offboarding cleanup"},
        headers=ORIGIN,
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["posture_connections_disconnected"] == 1
    assert resp.json()["posture_runs_cancelled"] == 1
    with _admin(urls) as conn:
        c_row = conn.execute("SELECT status, secret_ciphertext, secret_hint FROM posture_connections WHERE id = %s", (cid,)).fetchone()
        r_row = conn.execute("SELECT status FROM posture_runs WHERE id = %s", (rid,)).fetchone()
        assert c_row["status"] == "disconnected" and c_row["secret_ciphertext"] is None and c_row["secret_hint"] is None
        assert r_row["status"] == "cancelled"
        # Restore test world clean state for fixture teardown.
        conn.execute("DELETE FROM organization_suspensions WHERE org_id = %s", (world["org"],))


def test_lease_expiry_housekeeping_protective_disconnect_and_org_purge_cascade(env, urls, world):
    client, hdrs = env["client"], env["hdrs"]
    # 1. Lease expiry on final attempt updates connection status='error' instead of leaving it 'pending'.
    prep = client.post("/api/v1/posture/connections/aws/prepare", headers=hdrs).json()
    c1 = client.post("/api/v1/posture/connections", headers=hdrs, json={
        "provider": "aws",
        "display_name": "Expiring AWS",
        "role_arn": "arn:aws:iam::555566667777:role/ReadOnly",
        "regions": ["af-south-1"],
        "prepare_token": prep["prepare_token"],
    }).json()
    job = client.post("/api/v1/posture-worker/claim", headers=_worker_headers()).json()
    with _admin(urls) as conn:
        conn.execute(
            "UPDATE posture_runs SET attempts = max_attempts, lease_expires_at = now() - interval '10 seconds' WHERE id = %s",
            (job["run_id"],),
        )
    # Next claim triggers housekeeping.
    assert client.post("/api/v1/posture-worker/claim", headers=_worker_headers()).status_code == 204
    with _admin(urls) as conn:
        r_row = conn.execute("SELECT status, error_code FROM posture_runs WHERE id = %s", (job["run_id"],)).fetchone()
        c_row = conn.execute("SELECT status, last_error_code FROM posture_connections WHERE id = %s", (c1["connection"]["id"],)).fetchone()
        assert r_row["status"] == "failed" and r_row["error_code"] == "max_attempts_exceeded"
        assert c_row["status"] == "error" and c_row["last_error_code"] == "max_attempts_exceeded"

    # 2. Downgraded (starter) AND suspended org can still execute protective DELETE to wipe stored M365 secret.
    c2 = client.post("/api/v1/posture/connections", headers=hdrs, json={
        "provider": "microsoft_365",
        "display_name": "Protective Wipe Entra",
        "tenant_id": str(uuid4()),
        "client_id": str(uuid4()),
        "client_secret": "M365~ProtectiveWipeSecret44",
    }).json()
    c2_id = c2["connection"]["id"]
    with _admin(urls) as conn:
        conn.execute("UPDATE organizations SET plan = 'starter' WHERE id = %s", (world["org"],))
        conn.execute(
            "INSERT INTO organization_suspensions (org_id, status, changed_at) VALUES (%s, 'suspended', now()) "
            "ON CONFLICT (org_id) DO UPDATE SET status = 'suspended', changed_at = now()",
            (world["org"],),
        )
    try:
        disc = client.delete(f"/api/v1/posture/connections/{c2_id}", headers=hdrs)
        assert disc.status_code == 200, disc.text
        with _admin(urls) as conn:
            wiped = conn.execute("SELECT status, secret_ciphertext FROM posture_connections WHERE id = %s", (c2_id,)).fetchone()
            assert wiped["status"] == "disconnected" and wiped["secret_ciphertext"] is None
    finally:
        with _admin(urls) as conn:
            conn.execute("DELETE FROM organization_suspensions WHERE org_id = %s", (world["org"],))
            conn.execute("UPDATE organizations SET plan = 'scale' WHERE id = %s", (world["org"],))

    # 3. Org purge (DELETE FROM organizations) cascades connections, runs, and check results cleanly.
    temp_org = str(uuid4())
    temp_user = str(uuid4())
    with _admin(urls) as conn:
        prof = conn.execute(
            "INSERT INTO profiles (id, email, full_name, email_verified_at) VALUES (%s, %s, 'Purge', now()) RETURNING *",
            (temp_user, f"purge-{uuid4().hex[:8]}@example.test"),
        ).fetchone()
        conn.execute("INSERT INTO organizations (id, name, slug, plan) VALUES (%s, 'Purge Org', %s, 'scale')",
                     (temp_org, f"purge-{uuid4().hex[:8]}"))
        conn.execute("INSERT INTO organization_members (org_id, user_id, role) VALUES (%s, %s, 'owner')", (temp_org, temp_user))
    thdrs = {"Authorization": f"Bearer {sessions.issue_session(prof)['access_token']}", "X-Organization-Id": temp_org}
    try:
        tp = client.post("/api/v1/posture/connections/aws/prepare", headers=thdrs).json()
        tc = client.post("/api/v1/posture/connections", headers=thdrs, json={
            "provider": "aws",
            "display_name": "Purge AWS",
            "role_arn": "arn:aws:iam::888877776666:role/ReadOnly",
            "regions": ["af-south-1"],
            "prepare_token": tp["prepare_token"],
        }).json()
        tjob = client.post("/api/v1/posture-worker/claim", headers=_worker_headers()).json()
        assert client.post(
            f"/api/v1/posture-worker/runs/{tjob['run_id']}/complete",
            headers=_claim_headers(tjob),
            json={"verified_account_id": "888877776666", "checks": [_aws_check("aws.iam.root_mfa_enabled", "pass")]},
        ).status_code == 202
        with _admin(urls) as conn:
            conn.execute("DELETE FROM organizations WHERE id = %s", (temp_org,))
            for tbl in ("posture_connections", "posture_runs", "posture_check_results"):
                assert conn.execute(f"SELECT count(*) AS n FROM {tbl} WHERE org_id = %s", (temp_org,)).fetchone()["n"] == 0
    finally:
        with _admin(urls) as conn:
            conn.execute("DELETE FROM organizations WHERE id = %s", (temp_org,))
            conn.execute("DELETE FROM profiles WHERE id = %s", (temp_user,))


def test_compliance_snapshot_pack_and_reviewer_end_to_end(env, urls, world):
    """PR 3 E2E against real Postgres as cyphward_app: posture checks -> NDPA compliance ->
    snapshot fencing + Evidence Pack HTML/PDF -> External Reviewer allow-listed view."""
    client, hdrs = env["client"], env["hdrs"]
    org_id = world["org"]

    # 1. Connect AWS + Microsoft 365 and complete posture collection runs with mixed pass/fail checks.
    prep = client.post("/api/v1/posture/connections/aws/prepare", headers=hdrs).json()
    aws_conn = client.post("/api/v1/posture/connections", headers=hdrs, json={
        "provider": "aws",
        "display_name": "Core Banking AWS Account",
        "role_arn": "arn:aws:iam::777788889999:role/CyphwardPostureRO",
        "regions": ["eu-west-1", "af-south-1"],
        "prepare_token": prep["prepare_token"],
    }).json()["connection"]
    aws_id = aws_conn["id"]
    m365_secret = "M365~UltraSecretEndToEndValue99"
    m365_tenant = str(uuid4())
    m365_conn = client.post("/api/v1/posture/connections", headers=hdrs, json={
        "provider": "microsoft_365",
        "display_name": "Core Banking Entra Tenant",
        "tenant_id": m365_tenant,
        "client_id": str(uuid4()),
        "client_secret": m365_secret,
    }).json()["connection"]
    m365_id = m365_conn["id"]

    # Drain initial test runs and complete collect runs for both connections.
    for _ in range(2):
        j = client.post("/api/v1/posture-worker/claim", headers=_worker_headers()).json()
        acct = "777788889999" if j["provider"] == "aws" else m365_tenant
        assert client.post(
            f"/api/v1/posture-worker/runs/{j['run_id']}/complete",
            headers=_claim_headers(j),
            json={"verified_account_id": acct, "checks": []},
        ).status_code == 202

    assert client.post(f"/api/v1/posture/connections/{aws_id}/collect", headers=hdrs).status_code == 202
    assert client.post(f"/api/v1/posture/connections/{m365_id}/collect", headers=hdrs).status_code == 202

    aws_checks = [
        _aws_check("aws.rds.encrypted_and_backed_up", "pass", severity="high",
                   title="RDS encryption & automated backups",
                   summary="All RDS databases encrypted with 7+ day backups."),
        _aws_check("aws.s3.buckets_encrypted_at_rest", "fail", severity="high",
                   title="S3 default encryption enabled",
                   summary="1 S3 bucket lacks default encryption.",
                   evidence={"unencrypted_buckets": ["core-ledger-temp"]}),
        _aws_check("aws.cloudtrail.multi_region_logging", "pass", severity="high",
                   title="CloudTrail multi-region logging active",
                   summary="Multi-region CloudTrail is logging management events."),
    ]
    m365_checks = [
        _aws_check("m365.audit.signin_logs_accessible", "pass", title="Entra sign-in audit logging active",
                   severity="medium", summary="Entra sign-in audit logs accessible."),
    ]
    for _ in range(2):
        j = client.post("/api/v1/posture-worker/claim", headers=_worker_headers()).json()
        if j["provider"] == "aws":
            res = client.post(
                f"/api/v1/posture-worker/runs/{j['run_id']}/complete",
                headers=_claim_headers(j),
                json={"verified_account_id": "777788889999", "checks": aws_checks},
            )
        else:
            res = client.post(
                f"/api/v1/posture-worker/runs/{j['run_id']}/complete",
                headers=_claim_headers(j),
                json={"verified_account_id": m365_tenant, "checks": m365_checks},
            )
        assert res.status_code == 202, res.text

    # 2. /api/v1/compliance/overview surfaces cloud_observed evidence for internal_security controls.
    ov_res = client.get("/api/v1/compliance/overview", headers=hdrs)
    assert ov_res.status_code == 200, ov_res.text
    ov = ov_res.json()
    assert ov["register"]["version"] == "ndpa-gaid-v1.3"
    internal = next(g for g in ov["groups"] if g["key"] == "internal_security")
    assert internal["locked"] is False
    by_key = {r["key"]: r for r in internal["requirements"]}
    assert by_key["ndpa.s39.backup_recovery"]["status"] == "present"
    assert by_key["ndpa.s39.backup_recovery"]["source"] == "cloud_observed"
    assert by_key["ndpa.s39.encryption_at_rest"]["status"] == "gap"
    assert by_key["ndpa.s39.encryption_at_rest"]["source"] == "cloud_observed"
    assert len(by_key["ndpa.s39.encryption_at_rest"]["cloud_checks"]) == 2
    assert by_key["ndpa.s39.audit_logging"]["status"] == "present"
    assert by_key["ndpa.s39.audit_logging"]["source"] == "cloud_observed"
    assert m365_secret not in ov_res.text

    # 3. Evidence Pack issuance fences on POSTURE_FENCE_SQL and renders Internal Posture in HTML & PDF.
    rev_uid = str(uuid4())
    rev_email = f"rev-posture-{uuid4().hex[:8]}@dpco.test"
    try:
        p1 = client.post("/api/v1/packs", headers=hdrs, json={"kind": "readiness_pack"})
        assert p1.status_code == 201, p1.text
        pack1 = p1.json()["pack"]
        html1 = client.get(f"/api/v1/packs/{pack1['id']}/html", headers=hdrs)
        assert html1.status_code == 200
        assert "Cloud Security checks (read-only)" in html1.text
        assert "Cloud observed" in html1.text
        assert "S3 default encryption enabled" in html1.text
        assert m365_secret not in html1.text
        assert prep["external_id"] not in html1.text
        assert "core-ledger-temp" not in html1.text  # raw evidence never leaked into pack

        pdf1 = client.get(f"/api/v1/packs/{pack1['id']}/pdf", headers=hdrs)
        assert pdf1.status_code == 200 and pdf1.content.startswith(b"%PDF-")

        # Adding a new posture check changes POSTURE_FENCE_SQL -> fence changes and next pack creates a new snapshot!
        fence_before = snapshot_builder.fence(org_id)
        assert client.post(f"/api/v1/posture/connections/{aws_id}/collect", headers=hdrs).status_code == 202
        j2 = client.post("/api/v1/posture-worker/claim", headers=_worker_headers()).json()
        assert client.post(
            f"/api/v1/posture-worker/runs/{j2['run_id']}/complete",
            headers=_claim_headers(j2),
            json={
                "verified_account_id": "777788889999",
                "checks": [
                    _aws_check("aws.s3.buckets_encrypted_at_rest", "pass", severity="high",
                               title="S3 default encryption enabled",
                               summary="All S3 buckets now use default encryption."),
                    _aws_check("aws.rds.encrypted_and_backed_up", "pass", severity="high",
                               title="RDS encryption & automated backups",
                               summary="All RDS databases encrypted with 7+ day backups."),
                    _aws_check("aws.cloudtrail.multi_region_logging", "pass", severity="high",
                               title="CloudTrail multi-region logging active",
                               summary="Multi-region CloudTrail is logging management events."),
                ],
            },
        ).status_code == 202
        fence_after = snapshot_builder.fence(org_id)
        assert fence_after != fence_before
        p2 = client.post("/api/v1/packs", headers=hdrs, json={"kind": "readiness_pack"})
        assert p2.status_code == 201, p2.text
        assert p2.json()["pack"]["snapshot_id"] != pack1["snapshot_id"]

        # 3b. Scale sees internal_posture on snapshot reads; Growth and Starter downgrades NEVER leak
        #     internal_posture OR requirement cloud_checks, and a Growth pack omits Cloud Security cleanly.
        snap_scale = client.get(f"/api/v1/snapshots/{pack1['snapshot_id']}", headers=hdrs)
        assert snap_scale.status_code == 200 and "internal_posture" in snap_scale.json()["snapshot"]["content"]
        try:
            for downgraded in ("growth", "starter"):
                with _admin(urls) as conn:
                    conn.execute("UPDATE organizations SET plan = %s WHERE id = %s", (downgraded, org_id))
                snap_down = client.get(f"/api/v1/snapshots/{pack1['snapshot_id']}", headers=hdrs)
                assert snap_down.status_code == 200, snap_down.text
                down_content = snap_down.json()["snapshot"]["content"]
                assert "internal_posture" not in down_content
                assert all("cloud_checks" not in r for r in down_content["compliance"]["requirements"])
                assert "Core Banking AWS Account" not in snap_down.text
                if downgraded == "growth":
                    p_growth = client.post(
                        "/api/v1/packs",
                        headers=hdrs,
                        json={"kind": "readiness_pack", "snapshot_id": pack1["snapshot_id"]},
                    )
                    assert p_growth.status_code == 201, p_growth.text
                    html_growth = client.get(f"/api/v1/packs/{p_growth.json()['pack']['id']}/html", headers=hdrs)
                    assert html_growth.status_code == 200
                    assert "Cloud Security checks (read-only)" not in html_growth.text
                    assert "Core Banking AWS Account" not in html_growth.text
                    assert "Gap; nothing observed yet" not in html_growth.text
        finally:
            with _admin(urls) as conn:
                conn.execute("UPDATE organizations SET plan = 'scale' WHERE id = %s", (org_id,))

        # 4. External Reviewer receives allow-listed internal_posture summary with ZERO sensitive leakage.
        with _admin(urls) as conn:
            rev_prof = conn.execute(
                "INSERT INTO profiles (id, email, full_name, role, email_verified_at) "
                "VALUES (%s, %s, 'Dr Posture Reviewer', 'Member', now()) RETURNING *",
                (rev_uid, rev_email),
            ).fetchone()
            conn.execute(
                "INSERT INTO compliance_reviewer_grants (org_id, reviewer_email, purpose, granted_by, granted_at, expires_at, reviewer_type) "
                "VALUES (%s, %s, 'Annual readiness review', %s, now(), now() + interval '14 days', 'dpco_practitioner')",
                (org_id, rev_email, world["customer"]),
            )
        rev_tok = sessions.issue_session(rev_prof)["access_token"]
        rev_hdrs = {"Authorization": f"Bearer {rev_tok}", "X-Organization-Id": org_id}
        rev_res = client.get("/api/v1/compliance/reviewer/overview", headers=rev_hdrs)
        assert rev_res.status_code == 200, rev_res.text
        rev_data = rev_res.json()
        assert rev_data["internal_posture"] is not None
        assert rev_data["internal_posture"]["active_connections"] == 2
        assert set(rev_data["internal_posture"]["providers"]) == {"aws", "microsoft_365"}
        assert rev_data["internal_posture"]["counts"]["pass"] >= 3
        for sensitive in (
            aws_id,
            m365_id,
            "Core Banking AWS Account",
            "Core Banking Entra Tenant",
            "777788889999",
            m365_tenant,
            prep["external_id"],
            m365_secret,
            "core-ledger-temp",
        ):
            assert sensitive not in rev_res.text, f"Sensitive data leaked to external reviewer: {sensitive}"
    finally:
        with _admin(urls) as conn:
            conn.execute("DELETE FROM compliance_reviewer_grants WHERE org_id = %s AND reviewer_email = %s", (org_id, rev_email))
            conn.execute("DELETE FROM auth_sessions WHERE user_id = %s", (rev_uid,))
            conn.execute("DELETE FROM profiles WHERE id = %s", (rev_uid,))
            conn.execute("DELETE FROM evidence_packs WHERE org_id = %s", (org_id,))
            conn.execute("DELETE FROM assessment_snapshots WHERE org_id = %s", (org_id,))
