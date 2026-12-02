"""Unit tests for Internal Read-Only Posture Phase 1 (no PostgreSQL required).

Covers:
- Asymmetric X25519 + HKDF-SHA256 + AES-256-GCM secret sealing, key rotation,
  tamper refusal, and cryptographic tenant/connection AAD binding.
- Strict Pydantic contracts (ARN/region allowlists, forbidden secret keys in
  evidence trees, count invariants, duplicate check key rejection).
- AWS ExternalId prepare_token scoping, expiry, and refusal as API access JWT.
- Feature flag (404 / 503), Growth plan gating (403 on Starter), and worker
  authentication/capability/timestamp guards.
"""
import time
from datetime import datetime, timezone
from uuid import uuid4

import jwt
import pytest
from pydantic import ValidationError

from backend.app.core import auth as core_auth
from backend.app.core import config
from backend.app.posture import contracts, crypto, store
from conftest import ALICE, BOB, ORG_A, ORG_B


# ── Asymmetric sealed-envelope encryption ──────────────────────────────────
def test_seal_and_unseal_roundtrip_and_non_determinism():
    pub, priv = crypto.generate_keypair("k1")
    org_id, conn_id = str(uuid4()), str(uuid4())
    secret = "m365-client-secret-super-sensitive-value"

    env1 = crypto.seal_secret(secret, org_id=org_id, connection_id=conn_id, provider="microsoft_365", public_key_spec=pub)
    env2 = crypto.seal_secret(secret, org_id=org_id, connection_id=conn_id, provider="microsoft_365", public_key_spec=pub)

    assert env1.startswith("cw-seal-v1:k1:")
    assert env1 != env2  # ephemeral key + random nonce
    assert secret not in env1
    assert crypto.unseal_secret(env1, org_id=org_id, connection_id=conn_id, provider="microsoft_365", private_keys_spec=priv) == secret
    assert crypto.unseal_secret(env2, org_id=org_id, connection_id=conn_id, provider="microsoft_365", private_keys_spec=priv) == secret


def test_unseal_enforces_aad_tenant_and_connection_binding():
    pub, priv = crypto.generate_keypair("k1")
    org_a, org_b = str(uuid4()), str(uuid4())
    conn_a, conn_b = str(uuid4()), str(uuid4())
    env = crypto.seal_secret("top-secret-1234", org_id=org_a, connection_id=conn_a, provider="microsoft_365", public_key_spec=pub)

    # Transplanting ciphertext to another org, connection, or provider fails AEAD authentication.
    with pytest.raises(crypto.PostureSealError):
        crypto.unseal_secret(env, org_id=org_b, connection_id=conn_a, provider="microsoft_365", private_keys_spec=priv)
    with pytest.raises(crypto.PostureSealError):
        crypto.unseal_secret(env, org_id=org_a, connection_id=conn_b, provider="microsoft_365", private_keys_spec=priv)
    with pytest.raises(crypto.PostureSealError):
        crypto.unseal_secret(env, org_id=org_a, connection_id=conn_a, provider="aws", private_keys_spec=priv)

    # Corrupting payload fails AEAD authentication.
    prefix, kid, payload = env.split(":")
    tampered = f"{prefix}:{kid}:{('A' if payload[0] != 'A' else 'B') + payload[1:]}"
    with pytest.raises(crypto.PostureSealError):
        crypto.unseal_secret(tampered, org_id=org_a, connection_id=conn_a, provider="microsoft_365", private_keys_spec=priv)


def test_key_rotation_and_fail_closed_configuration(monkeypatch):
    pub1, priv1 = crypto.generate_keypair("k2026a")
    pub2, priv2 = crypto.generate_keypair("k2026b")
    org_id, conn_id = str(uuid4()), str(uuid4())

    env1 = crypto.seal_secret("secret-under-k1", org_id=org_id, connection_id=conn_id, provider="microsoft_365", public_key_spec=pub1)
    env2 = crypto.seal_secret("secret-under-k2", org_id=org_id, connection_id=conn_id, provider="microsoft_365", public_key_spec=pub2)
    combined = f"{priv1},{priv2}"
    assert crypto.unseal_secret(env1, org_id=org_id, connection_id=conn_id, provider="microsoft_365", private_keys_spec=combined) == "secret-under-k1"
    assert crypto.unseal_secret(env2, org_id=org_id, connection_id=conn_id, provider="microsoft_365", private_keys_spec=combined) == "secret-under-k2"

    # Unknown kid fails closed.
    with pytest.raises(crypto.PostureSealError):
        crypto.unseal_secret(env2, org_id=org_id, connection_id=conn_id, provider="microsoft_365", private_keys_spec=priv1)

    # Missing public key fails closed.
    monkeypatch.delenv("POSTURE_SEAL_PUBLIC_KEY", raising=False)
    with pytest.raises(crypto.PostureCryptoNotConfigured):
        crypto.seal_secret("secret-value", org_id=org_id, connection_id=conn_id, provider="microsoft_365")


def test_secret_hint_masks_short_secrets():
    assert crypto.secret_hint("short") == "****"
    assert crypto.secret_hint("1234567") == "****"
    assert crypto.secret_hint("12345678") == "…5678"
    assert crypto.secret_hint("very-long-client-secret-ab99") == "…ab99"


# ── Contracts & validation ─────────────────────────────────────────────────
def test_aws_role_arn_and_region_validation():
    acct, arn = contracts.parse_aws_role_arn(" arn:aws:iam::123456789012:role/CyphwardReadOnly ")
    assert acct == "123456789012"
    assert arn == "arn:aws:iam::123456789012:role/CyphwardReadOnly"

    for bad in (
        "arn:aws:iam::12345:role/ShortAcct",
        "arn:aws:iam::123456789012:user/NotARole",
        "arn:aws:iam::123456789012:root",
        "arn:aws:iam::123456789012:role/bad role",
        "",
    ):
        with pytest.raises(ValueError):
            contracts.parse_aws_role_arn(bad)

    assert contracts.validate_aws_regions(["af-south-1", "EU-WEST-1", "af-south-1"]) == ["af-south-1", "eu-west-1"]
    with pytest.raises(ValueError):
        contracts.validate_aws_regions([])
    with pytest.raises(ValueError):
        contracts.validate_aws_regions(["mars-north-1"])
    with pytest.raises(ValueError):
        contracts.validate_aws_regions(["af-south-1", "eu-west-1", "eu-west-2", "us-east-1", "us-west-2", "eu-central-1"])


def test_worker_result_contracts_reject_unknown_keys_bad_counts_and_secret_fields():
    base = {
        "check_key": "aws.iam.root_mfa_enabled",
        "title": "Root account MFA enabled",
        "severity": "critical",
        "status": "pass",
        "reason_code": "root_mfa_enabled",
        "summary": "AWS root account has MFA enabled.",
        "resources_evaluated": 1,
        "resources_failing": 0,
        "evidence": {"account_mfa_enabled": True},
        "remediation_hint": "Enable hardware or virtual MFA on the AWS root account.",
        "observed_at": datetime.now(timezone.utc).isoformat(),
    }
    ok = contracts.CheckResultInput.model_validate(base)
    assert ok.check_key == "aws.iam.root_mfa_enabled"

    # Unknown check key rejected.
    with pytest.raises(ValidationError):
        contracts.CheckResultInput.model_validate({**base, "check_key": "aws.iam.invented_check"})

    # resources_failing > resources_evaluated rejected.
    with pytest.raises(ValidationError):
        contracts.CheckResultInput.model_validate({**base, "resources_evaluated": 1, "resources_failing": 2})

    # Extra field rejected.
    with pytest.raises(ValidationError):
        contracts.CheckResultInput.model_validate({**base, "extra_field": "nope"})

    # Forbidden secret-like keys rejected even when nested.
    for bad_ev in (
        {"client_secret": "leak"},
        {"nested": [{"access_token": "leak"}]},
        {"deep": {"private_key": "leak"}},
    ):
        with pytest.raises(ValidationError):
            contracts.CheckResultInput.model_validate({**base, "evidence": bad_ev})

    # Duplicate check keys in a single run rejected.
    with pytest.raises(ValidationError):
        contracts.RunCompletionPayload.model_validate({
            "verified_account_id": "123456789012",
            "checks": [base, base],
        })


# ── AWS prepare_token security ─────────────────────────────────────────────
def test_aws_prepare_token_scoping_and_cannot_authenticate_api(monkeypatch):
    monkeypatch.setattr(config, "POSTURE_COLLECTOR_AWS_PRINCIPAL_ARN", "")
    with pytest.raises(Exception) as exc:
        store.prepare_aws_connection(ORG_A)
    assert exc.value.status_code == 503

    collector = "arn:aws:iam::313092058955:role/cyphward-posture-collector"
    monkeypatch.setattr(config, "POSTURE_COLLECTOR_AWS_PRINCIPAL_ARN", collector)
    prep = store.prepare_aws_connection(ORG_A)
    assert prep["external_id"].startswith("cw-ext-")
    assert prep["trust_policy"]["Statement"][0]["Principal"]["AWS"] == collector
    assert prep["trust_policy"]["Statement"][0]["Condition"]["StringEquals"]["sts:ExternalId"] == prep["external_id"]

    # Verifies for ORG_A, rejected for ORG_B.
    assert store.verify_aws_prepare_token(prep["prepare_token"], ORG_A) == prep["external_id"]
    with pytest.raises(Exception) as wrong_org:
        store.verify_aws_prepare_token(prep["prepare_token"], ORG_B)
    assert wrong_org.value.status_code == 400

    # Expired token rejected.
    expired = jwt.encode(
        {"purpose": store.PREPARE_TOKEN_PURPOSE, "org_id": ORG_A, "external_id": prep["external_id"], "exp": int(time.time()) - 10},
        config.AUTH_JWT_SECRET,
        algorithm="HS256",
    )
    with pytest.raises(Exception) as exp_exc:
        store.verify_aws_prepare_token(expired, ORG_A)
    assert exp_exc.value.status_code == 400

    # prepare_token carries `purpose`, so it can NEVER authenticate as a bearer access token.
    with pytest.raises(Exception) as auth_exc:
        core_auth._verify_token(prep["prepare_token"])
    assert auth_exc.value.status_code == 401


# ── Feature flag, plan gate & worker auth guards ───────────────────────────
def test_feature_flag_off_returns_404_for_customer_and_503_for_worker(client, auth_headers, monkeypatch):
    monkeypatch.setattr(config, "INTERNAL_POSTURE_ENABLED", False)
    hdrs = auth_headers(ALICE, org=ORG_A)
    assert client.get("/api/v1/posture/providers", headers=hdrs).status_code == 404
    assert client.get("/api/v1/posture/connections", headers=hdrs).status_code == 404
    assert client.get("/api/v1/posture/overview", headers=hdrs).status_code == 404
    assert client.post("/api/v1/posture/connections/aws/prepare", headers=hdrs).status_code == 404

    worker_hdrs = {
        "Authorization": "Bearer some-key",
        "X-Scanner-Id": "posture-worker-1",
        "X-Timestamp": str(int(time.time())),
        "X-Posture-Protocol": "1",
        "X-Scanner-Capabilities": "internal_posture",
    }
    assert client.post("/api/v1/posture-worker/claim", headers=worker_hdrs).status_code == 503


def test_starter_plan_is_refused_and_member_cannot_prepare(client, store, auth_headers, monkeypatch):
    monkeypatch.setattr(config, "INTERNAL_POSTURE_ENABLED", True)
    monkeypatch.setattr(config, "POSTURE_COLLECTOR_AWS_PRINCIPAL_ARN", "arn:aws:iam::313092058955:role/collector")

    # Member (BOB) can read providers on growth plan, cannot write (prepare).
    store.organizations[ORG_A]["plan"] = "growth"
    assert client.get("/api/v1/posture/providers", headers=auth_headers(BOB, org=ORG_A)).status_code == 200
    assert client.post("/api/v1/posture/connections/aws/prepare", headers=auth_headers(BOB, org=ORG_A)).status_code == 403

    # Starter plan is refused on both reads and writes with 403.
    store.organizations[ORG_A]["plan"] = "starter"
    assert client.get("/api/v1/posture/providers", headers=auth_headers(ALICE, org=ORG_A)).status_code == 403
    assert client.post("/api/v1/posture/connections/aws/prepare", headers=auth_headers(ALICE, org=ORG_A)).status_code == 403


def test_worker_auth_guards(client, monkeypatch):
    key = "posture-worker-secret-test-key"
    monkeypatch.setattr(config, "INTERNAL_POSTURE_ENABLED", True)
    monkeypatch.setattr(config, "POSTURE_WORKER_API_KEY", key)
    monkeypatch.setattr(config, "POSTURE_WORKER_IDS", ["pw-1"])

    def _hdrs(**over):
        h = {
            "Authorization": f"Bearer {key}",
            "X-Scanner-Id": "pw-1",
            "X-Timestamp": str(int(time.time())),
            "X-Posture-Protocol": "1",
            "X-Scanner-Capabilities": "internal_posture",
        }
        h.update(over)
        return h

    assert client.get("/api/v1/posture-worker/protocol", headers=_hdrs()).status_code == 200
    assert client.get("/api/v1/posture-worker/protocol", headers=_hdrs(Authorization="Bearer wrong")).status_code == 401
    assert client.get("/api/v1/posture-worker/protocol", headers=_hdrs(**{"X-Timestamp": str(int(time.time()) - 999)})).status_code == 401
    assert client.get("/api/v1/posture-worker/protocol", headers=_hdrs(**{"X-Posture-Protocol": "2"})).status_code == 426
    assert client.get("/api/v1/posture-worker/protocol", headers=_hdrs(**{"X-Scanner-Capabilities": "privacy_browser"})).status_code == 403
    assert client.get("/api/v1/posture-worker/protocol", headers=_hdrs(**{"X-Scanner-Id": "pw-other"})).status_code == 403
    assert client.get("/api/v1/posture-worker/protocol", headers=_hdrs(**{"X-Scanner-Id": "local:dev"})).status_code == 400
