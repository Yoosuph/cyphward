"""Comprehensive tests for the isolated Internal Posture worker and AWS / Microsoft 365 collectors."""
import asyncio
from datetime import datetime, timedelta, timezone
import json
import logging
import threading
from typing import Any, Callable, Dict, List, Optional
from urllib.parse import urlsplit
import uuid

import httpx
import pytest

from backend.app.posture import contracts, crypto
from posture_worker import __main__ as cli
from posture_worker import aws_collector, m365_collector
from posture_worker.client import CoreClient, CoreError, JobLost
from posture_worker.config import PostureWorkerConfig, load_config
from posture_worker.errors import CollectorError, sanitize_error_summary
from posture_worker.runner import InvalidJob, main_loop, run_job, validate_job


# ── Shared test builders ───────────────────────────────────────────────────
class FakeAwsError(Exception):
    def __init__(self, code: str, message: str = "aws error"):
        self.response = {"Error": {"Code": code, "Message": message}}
        super().__init__(f"{code}: {message}")


def _aws_job(
    *,
    kind: str = "collect",
    account_id: str = "123456789012",
    regions: Optional[List[str]] = None,
    external_id: str = "cw-ext-0123456789abcdef0123456789abcdef",
    secret_ciphertext: Optional[str] = None,
    run_timeout_seconds: int = 30,
) -> contracts.PostureJob:
    return contracts.PostureJob(
        run_id=str(uuid.uuid4()),
        organization_id=str(uuid.uuid4()),
        connection_id=str(uuid.uuid4()),
        provider="aws",
        kind=kind,
        external_id=external_id,
        config={
            "role_arn": f"arn:aws:iam::{account_id}:role/CyphwardReadOnly",
            "account_id": account_id,
            "regions": regions if regions is not None else ["af-south-1", "eu-west-1"],
        },
        secret_ciphertext=secret_ciphertext,
        limits=contracts.PostureLimits(run_timeout_seconds=run_timeout_seconds, api_timeout_seconds=5),
        lease_expires_at="2030-01-01T00:00:00+00:00",
        claim_generation=1,
        claim_token="c" * 40,
    )


def _m365_job(
    pub_key: str,
    *,
    kind: str = "collect",
    tenant_id: str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    client_id: str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    secret_plain: str = "super-secret-m365-client-secret-value-99",
    secret_ciphertext: Optional[str] = None,
    org_id: Optional[str] = None,
    connection_id: Optional[str] = None,
    run_timeout_seconds: int = 30,
) -> contracts.PostureJob:
    oid = org_id or str(uuid.uuid4())
    cid = connection_id or str(uuid.uuid4())
    ct = (
        secret_ciphertext
        if secret_ciphertext is not None
        else crypto.seal_secret(
            secret_plain,
            org_id=oid,
            connection_id=cid,
            provider="microsoft_365",
            public_key_spec=pub_key,
        )
    )
    return contracts.PostureJob(
        run_id=str(uuid.uuid4()),
        organization_id=oid,
        connection_id=cid,
        provider="microsoft_365",
        kind=kind,
        external_id=None,
        config={"tenant_id": tenant_id, "client_id": client_id},
        secret_ciphertext=ct,
        limits=contracts.PostureLimits(run_timeout_seconds=run_timeout_seconds, api_timeout_seconds=5),
        lease_expires_at="2030-01-01T00:00:00+00:00",
        claim_generation=1,
        claim_token="t" * 40,
    )


class _FakeServiceClient:
    def __init__(self, handlers: Dict[str, Callable[..., Any]]):
        self._handlers = handlers

    def __getattr__(self, name: str):
        if name not in self._handlers:
            raise AssertionError(f"Unexpected AWS client method called: {name}")
        return self._handlers[name]


class FakeAwsClients:
    def __init__(self, services: Dict[str, Any]):
        self._services = services

    def client(self, service_name: str, *, region_name: Optional[str] = None) -> Any:
        entry = self._services[service_name]
        if callable(entry):
            return entry(region_name or "us-east-1")
        return entry


class FakeAwsSessionFactory:
    def __init__(self, clients: Optional[FakeAwsClients] = None, *, assume_error: Optional[Exception] = None):
        self._clients = clients
        self._assume_error = assume_error
        self.assume_calls: List[Dict[str, Any]] = []

    def assume_role(self, **kwargs) -> FakeAwsClients:
        self.assume_calls.append(kwargs)
        if self._assume_error is not None:
            raise self._assume_error
        assert self._clients is not None
        return self._clients


def _healthy_aws_services(account_id: str = "123456789012") -> Dict[str, Any]:
    cred_csv = (
        "user,password_enabled,mfa_active\n"
        "<root_account>,not_supported,true\n"
        "ops-admin,true,true\n"
        "ci-bot,false,false\n"
    ).encode("utf-8")

    return {
        "sts": _FakeServiceClient({"get_caller_identity": lambda: {"Account": account_id}}),
        "iam": _FakeServiceClient({
            "get_account_summary": lambda: {
                "SummaryMap": {"AccountMFAEnabled": 1, "AccountAccessKeysPresent": 0}
            },
            "generate_credential_report": lambda: {"State": "COMPLETE"},
            "get_credential_report": lambda: {"Content": cred_csv},
            "get_account_password_policy": lambda: {
                "PasswordPolicy": {
                    "MinimumPasswordLength": 14,
                    "RequireUppercaseCharacters": True,
                    "RequireLowercaseCharacters": True,
                    "RequireNumbers": True,
                    "RequireSymbols": True,
                    "PasswordReusePrevention": 12,
                }
            },
        }),
        "s3control": _FakeServiceClient({
            "get_public_access_block": lambda AccountId: {
                "PublicAccessBlockConfiguration": {
                    "BlockPublicAcls": True,
                    "IgnorePublicAcls": True,
                    "BlockPublicPolicy": True,
                    "RestrictPublicBuckets": True,
                }
            }
        }),
        "s3": _FakeServiceClient({
            "list_buckets": lambda: {"Buckets": [{"Name": "bank-audit-logs"}, {"Name": "bank-backups"}]},
            "get_public_access_block": lambda Bucket: {
                "PublicAccessBlockConfiguration": {
                    "BlockPublicAcls": True,
                    "IgnorePublicAcls": True,
                    "BlockPublicPolicy": True,
                    "RestrictPublicBuckets": True,
                }
            },
            "get_bucket_policy_status": lambda Bucket: {"PolicyStatus": {"IsPublic": False}},
            "get_bucket_encryption": lambda Bucket: {
                "ServerSideEncryptionConfiguration": {
                    "Rules": [{"ApplyServerSideEncryptionByDefault": {"SSEAlgorithm": "aws:kms"}}]
                }
            },
        }),
        "rds": lambda region: _FakeServiceClient({
            "describe_db_instances": lambda **kw: {
                "DBInstances": (
                    [{"DBInstanceIdentifier": "core-ledger", "PubliclyAccessible": False,
                      "StorageEncrypted": True, "BackupRetentionPeriod": 14}]
                    if region == "af-south-1" else []
                )
            },
            "describe_db_clusters": lambda **kw: {"DBClusters": []},
        }),
        "ec2": lambda region: _FakeServiceClient({
            "describe_security_groups": lambda **kw: {
                "SecurityGroups": [
                    {
                        "GroupId": f"sg-{region}-web",
                        "IpPermissions": [
                            {"IpProtocol": "tcp", "FromPort": 443, "ToPort": 443,
                             "IpRanges": [{"CidrIp": "0.0.0.0/0"}]},
                            {"IpProtocol": "tcp", "FromPort": 22, "ToPort": 22,
                             "IpRanges": [{"CidrIp": "10.0.0.0/8"}]},
                        ],
                    }
                ]
            }
        }),
        "cloudtrail": lambda region: _FakeServiceClient({
            "describe_trails": lambda includeShadowTrails=True: {
                "trailList": [
                    {
                        "Name": "org-trail",
                        "TrailARN": f"arn:aws:cloudtrail:af-south-1:{account_id}:trail/org-trail",
                        "IsMultiRegionTrail": True,
                        "HomeRegion": "af-south-1",
                    }
                ]
            },
            "get_trail_status": lambda Name: {"IsLogging": True},
        }),
    }


def _check_map(payload: contracts.RunCompletionPayload) -> Dict[str, contracts.CheckResultInput]:
    return {c.check_key: c for c in payload.checks}


# ── AWS Collector Tests ────────────────────────────────────────────────────
def test_aws_all_11_checks_pass_baseline():
    job = _aws_job()
    factory = FakeAwsSessionFactory(FakeAwsClients(_healthy_aws_services()))
    payload = aws_collector.collect_aws(job, session_factory=factory, sleep_fn=lambda _: None)

    assert payload.verified_account_id == "123456789012"
    expected_keys = {k for k, v in contracts.CHECK_CATALOG.items() if v["provider"] == "aws"}
    by_key = _check_map(payload)
    assert set(by_key.keys()) == expected_keys
    assert all(c.status == "pass" for c in payload.checks), [(c.check_key, c.status, c.reason_code) for c in payload.checks]

    # Verify AssumeRole enforced ExternalId and 15-minute duration.
    assert len(factory.assume_calls) == 1
    assert factory.assume_calls[0]["external_id"] == job.external_id
    assert factory.assume_calls[0]["duration_seconds"] == 900


def test_aws_all_11_checks_fail_conditions_and_masks_email_pii():
    services = _healthy_aws_services()
    cred_csv = (
        "user,password_enabled,mfa_active\n"
        "<root_account>,not_supported,false\n"
        "alice.cfo@bank.example.com,true,false\n"
        "ops-no-mfa,true,false\n"
        "good-admin,true,true\n"
    ).encode("utf-8")
    services["iam"] = _FakeServiceClient({
        "get_account_summary": lambda: {"SummaryMap": {"AccountMFAEnabled": 0, "AccountAccessKeysPresent": 2}},
        "generate_credential_report": lambda: {"State": "COMPLETE"},
        "get_credential_report": lambda: {"Content": cred_csv},
        "get_account_password_policy": lambda: (_ for _ in ()).throw(FakeAwsError("NoSuchEntity")),
    })
    services["s3control"] = _FakeServiceClient({
        "get_public_access_block": lambda AccountId: {
            "PublicAccessBlockConfiguration": {
                "BlockPublicAcls": True, "IgnorePublicAcls": False,
                "BlockPublicPolicy": True, "RestrictPublicBuckets": True,
            }
        }
    })
    services["s3"] = _FakeServiceClient({
        "list_buckets": lambda: {"Buckets": [{"Name": "public-bucket\x00bad"}, {"Name": "unenc-bucket"}]},
        "get_public_access_block": lambda Bucket: (
            (_ for _ in ()).throw(FakeAwsError("NoSuchPublicAccessBlockConfiguration"))
            if "public-bucket" in Bucket
            else {"PublicAccessBlockConfiguration": {
                "BlockPublicAcls": True, "IgnorePublicAcls": True,
                "BlockPublicPolicy": True, "RestrictPublicBuckets": True,
            }}
        ),
        "get_bucket_policy_status": lambda Bucket: {"PolicyStatus": {"IsPublic": "public-bucket" in Bucket}},
        "get_bucket_encryption": lambda Bucket: (
            (_ for _ in ()).throw(FakeAwsError("ServerSideEncryptionConfigurationNotFoundError"))
            if Bucket == "unenc-bucket"
            else {"ServerSideEncryptionConfiguration": {"Rules": [{"ApplyServerSideEncryptionByDefault": {"SSEAlgorithm": "AES256"}}]}}
        ),
    })
    services["rds"] = lambda region: _FakeServiceClient({
        "describe_db_instances": lambda **kw: {
            "DBInstances": (
                [
                    {"DBInstanceIdentifier": "db-public", "PubliclyAccessible": True, "StorageEncrypted": False, "BackupRetentionPeriod": 1},
                    {"DBInstanceIdentifier": "db-low-bak", "PubliclyAccessible": False, "StorageEncrypted": True, "BackupRetentionPeriod": 3},
                ]
                if region == "af-south-1" else []
            )
        },
        "describe_db_clusters": lambda **kw: {"DBClusters": []},
    })
    services["ec2"] = lambda region: _FakeServiceClient({
        "describe_security_groups": lambda **kw: {
            "SecurityGroups": [
                {
                    "GroupId": f"sg-{region}-ssh",
                    "IpPermissions": [{"IpProtocol": "tcp", "FromPort": 22, "ToPort": 22, "IpRanges": [{"CidrIp": "0.0.0.0/0"}]}],
                },
                {
                    "GroupId": f"sg-{region}-rdp6",
                    "IpPermissions": [{"IpProtocol": "tcp", "FromPort": 3389, "ToPort": 3389, "Ipv6Ranges": [{"CidrIpv6": "::/0"}]}],
                },
                {
                    "GroupId": f"sg-{region}-range-pg",
                    "IpPermissions": [{"IpProtocol": "tcp", "FromPort": 5000, "ToPort": 6000, "IpRanges": [{"CidrIp": "0.0.0.0/0"}]}],
                },
                {
                    "GroupId": f"sg-{region}-all",
                    "IpPermissions": [{"IpProtocol": "-1", "IpRanges": [{"CidrIp": "0.0.0.0/0"}]}],
                },
            ]
        }
    })
    services["cloudtrail"] = lambda region: _FakeServiceClient({
        "describe_trails": lambda includeShadowTrails=True: {
            "trailList": [
                {"Name": "stopped-trail", "TrailARN": "arn:aws:cloudtrail:af-south-1:123456789012:trail/stopped",
                 "IsMultiRegionTrail": True, "HomeRegion": "af-south-1"}
            ]
        },
        "get_trail_status": lambda Name: {"IsLogging": False},
    })

    payload = aws_collector.collect_aws(_aws_job(), session_factory=FakeAwsSessionFactory(FakeAwsClients(services)), sleep_fn=lambda _: None)
    by_key = _check_map(payload)
    assert all(c.status == "fail" for c in payload.checks), [(c.check_key, c.status) for c in payload.checks]

    # All IAM console usernames (email OR plain name) must be hashed unconditionally (zero PII).
    serialized = payload.model_dump_json()
    assert "alice.cfo@bank.example.com" not in serialized
    assert "ops-no-mfa" not in serialized
    assert "iam-user-" in serialized
    # Control character in bucket name was stripped cleanly.
    assert "public-bucketbad" in serialized
    assert by_key["aws.rds.not_publicly_accessible"].resources_failing == 1
    assert by_key["aws.rds.encrypted_and_backed_up"].resources_failing == 2
    assert by_key["aws.ec2.sg_no_open_admin_ports"].resources_failing == 8  # 4 per region x 2 regions


def test_aws_weak_password_policy_fails():
    services = _healthy_aws_services()
    services["iam"] = _FakeServiceClient({
        "get_account_summary": lambda: {"SummaryMap": {"AccountMFAEnabled": 1, "AccountAccessKeysPresent": 0}},
        "generate_credential_report": lambda: {"State": "COMPLETE"},
        "get_credential_report": lambda: {"Content": b"user,password_enabled,mfa_active\n<root_account>,not_supported,true\n"},
        "get_account_password_policy": lambda: {
            "PasswordPolicy": {
                "MinimumPasswordLength": 8,
                "RequireUppercaseCharacters": True,
                "RequireLowercaseCharacters": True,
                "RequireNumbers": False,
                "RequireSymbols": False,
                "PasswordReusePrevention": 2,
            }
        },
    })
    payload = aws_collector.collect_aws(_aws_job(), session_factory=FakeAwsSessionFactory(FakeAwsClients(services)), sleep_fn=lambda _: None)
    by_key = _check_map(payload)
    assert by_key["aws.iam.password_policy"].status == "fail"
    assert by_key["aws.iam.password_policy"].reason_code == "password_policy_weak"
    assert by_key["aws.iam.console_users_mfa"].status == "not_applicable"


def test_aws_empty_resources_return_not_applicable():
    services = _healthy_aws_services()
    services["iam"] = _FakeServiceClient({
        "get_account_summary": lambda: {"SummaryMap": {"AccountMFAEnabled": 1, "AccountAccessKeysPresent": 0}},
        "generate_credential_report": lambda: {"State": "COMPLETE"},
        "get_credential_report": lambda: {"Content": b"user,password_enabled,mfa_active\n<root_account>,not_supported,true\n"},
        "get_account_password_policy": lambda: {
            "PasswordPolicy": {
                "MinimumPasswordLength": 14, "RequireUppercaseCharacters": True,
                "RequireLowercaseCharacters": True, "RequireNumbers": True,
                "RequireSymbols": False, "PasswordReusePrevention": 5,
            }
        },
    })
    services["s3"] = _FakeServiceClient({"list_buckets": lambda: {"Buckets": []}})
    services["rds"] = lambda region: _FakeServiceClient({
        "describe_db_instances": lambda **kw: {"DBInstances": []},
        "describe_db_clusters": lambda **kw: {"DBClusters": []},
    })
    services["ec2"] = lambda region: _FakeServiceClient({"describe_security_groups": lambda **kw: {"SecurityGroups": []}})

    payload = aws_collector.collect_aws(_aws_job(), session_factory=FakeAwsSessionFactory(FakeAwsClients(services)), sleep_fn=lambda _: None)
    by_key = _check_map(payload)
    for k in (
        "aws.iam.console_users_mfa",
        "aws.s3.buckets_no_public_access",
        "aws.s3.buckets_encrypted_at_rest",
        "aws.rds.not_publicly_accessible",
        "aws.rds.encrypted_and_backed_up",
        "aws.ec2.sg_no_open_admin_ports",
    ):
        assert by_key[k].status == "not_applicable", (k, by_key[k].status)


def test_aws_access_denied_throttled_and_caps_return_not_evaluated(monkeypatch):
    services = _healthy_aws_services()
    services["iam"] = _FakeServiceClient({
        "get_account_summary": lambda: (_ for _ in ()).throw(FakeAwsError("AccessDenied")),
        "generate_credential_report": lambda: (_ for _ in ()).throw(FakeAwsError("ThrottlingException")),
        "get_account_password_policy": lambda: (_ for _ in ()).throw(FakeAwsError("AccessDenied")),
    })
    services["s3control"] = _FakeServiceClient({
        "get_public_access_block": lambda AccountId: (_ for _ in ()).throw(FakeAwsError("AccessDenied"))
    })
    # Force S3 bucket cap truncation with all checked buckets passing -> must be not_evaluated, never false pass!
    monkeypatch.setattr(aws_collector, "MAX_BUCKETS", 1)
    services["rds"] = lambda region: _FakeServiceClient({
        "describe_db_instances": lambda **kw: (_ for _ in ()).throw(FakeAwsError("AccessDenied")),
        "describe_db_clusters": lambda **kw: (_ for _ in ()).throw(FakeAwsError("AccessDenied")),
    })
    services["ec2"] = lambda region: _FakeServiceClient({
        "describe_security_groups": lambda **kw: (_ for _ in ()).throw(FakeAwsError("UnauthorizedOperation"))
    })
    services["cloudtrail"] = lambda region: _FakeServiceClient({
        "describe_trails": lambda includeShadowTrails=True: (_ for _ in ()).throw(FakeAwsError("AccessDeniedException"))
    })

    payload = aws_collector.collect_aws(_aws_job(), session_factory=FakeAwsSessionFactory(FakeAwsClients(services)), sleep_fn=lambda _: None)
    by_key = _check_map(payload)
    assert all(c.status == "not_evaluated" for c in payload.checks), [(c.check_key, c.status) for c in payload.checks]
    assert by_key["aws.iam.console_users_mfa"].reason_code == "api_throttled"
    assert by_key["aws.s3.buckets_no_public_access"].reason_code == "resource_cap_reached"
    assert by_key["aws.s3.buckets_encrypted_at_rest"].reason_code == "resource_cap_reached"


def test_aws_cloudtrail_untrusted_home_region_falls_back_safely():
    seen_regions: List[str] = []
    services = _healthy_aws_services()
    services["cloudtrail"] = lambda region: (
        seen_regions.append(region) or _FakeServiceClient({
            "describe_trails": lambda includeShadowTrails=True: {
                "trailList": [{
                    "Name": "weird-trail",
                    "TrailARN": "arn:aws:cloudtrail:us-gov-west-1:123456789012:trail/weird",
                    "IsMultiRegionTrail": True,
                    "HomeRegion": "evil.attacker.internal",
                }]
            },
            "get_trail_status": lambda Name: {"IsLogging": True},
        })
    )
    payload = aws_collector.collect_aws(
        _aws_job(regions=["af-south-1"]),
        session_factory=FakeAwsSessionFactory(FakeAwsClients(services)),
        sleep_fn=lambda _: None,
    )
    assert "evil.attacker.internal" not in seen_regions
    assert _check_map(payload)["aws.cloudtrail.multi_region_logging"].status == "pass"


def test_aws_test_probe_and_auth_failures():
    # Test probe pass
    factory = FakeAwsSessionFactory(FakeAwsClients(_healthy_aws_services()))
    res = aws_collector.collect_aws(_aws_job(kind="test"), session_factory=factory)
    assert res.verified_account_id == "123456789012"
    assert res.checks == []

    # Test probe denied IAM read
    services = _healthy_aws_services()
    services["iam"] = _FakeServiceClient({
        "get_account_summary": lambda: (_ for _ in ()).throw(FakeAwsError("AccessDenied"))
    })
    with pytest.raises(CollectorError) as exc:
        aws_collector.collect_aws(_aws_job(kind="test"), session_factory=FakeAwsSessionFactory(FakeAwsClients(services)))
    assert exc.value.error_code == "missing_read_permissions"
    assert exc.value.permanent is True

    # AssumeRole access denied (permanent) vs throttled (transient)
    with pytest.raises(CollectorError) as exc:
        aws_collector.collect_aws(_aws_job(), session_factory=FakeAwsSessionFactory(assume_error=FakeAwsError("AccessDenied")))
    assert exc.value.error_code == "assume_role_denied"
    assert exc.value.permanent is True

    with pytest.raises(CollectorError) as exc:
        aws_collector.collect_aws(_aws_job(), session_factory=FakeAwsSessionFactory(assume_error=FakeAwsError("Throttling")))
    assert exc.value.error_code == "aws_throttled"
    assert exc.value.permanent is False

    # Account mismatch (permanent)
    wrong_acct = _healthy_aws_services(account_id="999999999999")
    with pytest.raises(CollectorError) as exc:
        aws_collector.collect_aws(_aws_job(account_id="123456789012"), session_factory=FakeAwsSessionFactory(FakeAwsClients(wrong_acct)))
    assert exc.value.error_code == "account_mismatch"
    assert exc.value.permanent is True

    # Missing ExternalId (permanent)
    with pytest.raises(CollectorError) as exc:
        aws_collector.collect_aws(_aws_job(external_id="bad-ext"), session_factory=factory)
    assert exc.value.error_code == "missing_external_id"
    assert exc.value.permanent is True


# ── Microsoft 365 / Entra ID Collector Tests ───────────────────────────────
def _m365_transport(
    routes: Dict[str, Callable[[httpx.Request], httpx.Response]],
    *,
    tenant_id: str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    token_status: int = 200,
    token_body: Optional[Dict[str, Any]] = None,
    requested_urls: Optional[List[str]] = None,
) -> httpx.MockTransport:
    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if requested_urls is not None:
            requested_urls.append(url)
        parts = urlsplit(url)
        if parts.hostname == "login.microsoftonline.com":
            assert parts.path == f"/{tenant_id}/oauth2/v2.0/token"
            body = token_body if token_body is not None else {"access_token": "tok_" + "x" * 40, "token_type": "Bearer"}
            return httpx.Response(token_status, json=body)
        assert parts.hostname == "graph.microsoft.com", f"Unexpected outbound host: {parts.hostname}"
        path_key = parts.path + (f"?{parts.query}" if parts.query else "")
        for prefix, fn in routes.items():
            if path_key == prefix or parts.path == prefix:
                return fn(request)
        raise AssertionError(f"Unhandled Graph request: {path_key}")

    return httpx.MockTransport(handler)


_GA_ROLE_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"


def _healthy_m365_routes(
    tenant_id: str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    *,
    security_defaults: bool = True,
) -> Dict[str, Callable[[httpx.Request], httpx.Response]]:
    ca_policies = []
    if not security_defaults:
        ca_policies = [
            {
                "id": "ca-mfa-all",
                "state": "enabled",
                "conditions": {"users": {"includeUsers": ["All"]}, "applications": {"includeApplications": ["All"]}},
                "grantControls": {"builtInControls": ["mfa"]},
            },
            {
                "id": "ca-block-legacy",
                "state": "enabled",
                "conditions": {
                    "users": {"includeUsers": ["All"]},
                    "applications": {"includeApplications": ["All"]},
                    "clientAppTypes": ["exchangeActiveSync", "other"],
                },
                "grantControls": {"builtInControls": ["block"]},
            },
        ]
    recent_iso = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    return {
        "/v1.0/organization": lambda r: httpx.Response(200, json={"value": [{"id": tenant_id}]}),
        "/v1.0/reports/authenticationMethods/userRegistrationDetails": lambda r: (
            (_ for _ in ()).throw(AssertionError("Invalid Graph filter/top on userRegistrationDetails"))
            if ("$filter=" in str(r.url.query) or "$top=" in str(r.url.query))
            else httpx.Response(
                200,
                json={
                    "value": [
                        {
                            "id": "u1",
                            "userPrincipalName": "ada.lovelace@bank.example.com",
                            "userDisplayName": "Ada Lovelace",
                            "isAdmin": True,
                            "isMfaRegistered": True,
                            "userType": "member",
                        },
                        {
                            "id": "u2",
                            "userPrincipalName": "chidi.okafor@bank.example.com",
                            "userDisplayName": "Chidi Okafor",
                            "isAdmin": False,
                            "isMfaRegistered": True,
                            "userType": "member",
                        },
                    ]
                },
            )
        ),
        "/v1.0/policies/identitySecurityDefaultsEnforcementPolicy": lambda r: httpx.Response(
            200, json={"isEnabled": security_defaults}
        ),
        "/v1.0/identity/conditionalAccess/policies": lambda r: httpx.Response(200, json={"value": ca_policies}),
        "/v1.0/directoryRoles": lambda r: httpx.Response(
            200,
            json={"value": [{"id": _GA_ROLE_ID, "roleTemplateId": m365_collector.GLOBAL_ADMIN_TEMPLATE_ID}]},
        ),
        f"/v1.0/directoryRoles/{_GA_ROLE_ID}/members": lambda r: httpx.Response(
            200,
            json={
                "value": [
                    {"@odata.type": "#microsoft.graph.user", "id": "ga1", "accountEnabled": True},
                    {"@odata.type": "#microsoft.graph.user", "id": "ga2", "accountEnabled": True},
                    {"@odata.type": "#microsoft.graph.user", "id": "ga3", "accountEnabled": True},
                ]
            },
        ),
        "/v1.0/policies/authorizationPolicy": lambda r: httpx.Response(
            200, json={"allowInvitesFrom": "adminsAndGuestInviters"}
        ),
        "/v1.0/auditLogs/directoryAudits": lambda r: httpx.Response(
            200, json={"value": [{"id": "evt-1", "activityDateTime": recent_iso}]}
        ),
        "/v1.0/auditLogs/signIns": lambda r: httpx.Response(200, json={"value": [{"id": "si-1"}]}),
    }


def test_m365_all_7_checks_pass_security_defaults_and_zero_pii():
    pub, priv = crypto.generate_keypair("k1")
    job = _m365_job(pub)
    transport = _m365_transport(_healthy_m365_routes(security_defaults=True))

    payload = asyncio.run(m365_collector.collect_m365(job, private_keys_spec=priv, transport=transport))
    assert payload.verified_account_id == "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"

    expected_keys = {k for k, v in contracts.CHECK_CATALOG.items() if v["provider"] == "microsoft_365"}
    by_key = _check_map(payload)
    assert set(by_key.keys()) == expected_keys
    assert all(c.status == "pass" for c in payload.checks), [(c.check_key, c.status, c.reason_code) for c in payload.checks]

    # Zero employee PII and zero secrets in serialized evidence!
    serialized = payload.model_dump_json()
    for forbidden in ("ada.lovelace@bank.example.com", "Ada Lovelace", "chidi.okafor@bank.example.com", "Chidi Okafor", "super-secret-m365", "tok_xxx"):
        assert forbidden not in serialized


def test_m365_passes_via_conditional_access_with_key_rotation():
    pub1, priv1 = crypto.generate_keypair("k1")
    _, priv2 = crypto.generate_keypair("k2")
    job = _m365_job(pub1)
    transport = _m365_transport(_healthy_m365_routes(security_defaults=False))

    payload = asyncio.run(m365_collector.collect_m365(job, private_keys_spec=f"{priv2},{priv1}", transport=transport))
    by_key = _check_map(payload)
    assert by_key["m365.identity.security_defaults_or_ca"].status == "pass"
    assert by_key["m365.identity.security_defaults_or_ca"].reason_code == "conditional_access_mfa_enabled"
    assert by_key["m365.identity.legacy_auth_blocked"].status == "pass"
    assert by_key["m365.identity.legacy_auth_blocked"].reason_code == "conditional_access_blocks_legacy_auth"


def test_m365_all_7_checks_fail_conditions():
    pub, priv = crypto.generate_keypair("k1")
    routes = _healthy_m365_routes(security_defaults=False)
    routes["/v1.0/reports/authenticationMethods/userRegistrationDetails"] = lambda r: httpx.Response(
        200,
        json={
            "value": [
                {"id": "u1", "isAdmin": True, "isMfaRegistered": False, "userType": "member"},
                {"id": "u2", "isAdmin": False, "isMfaRegistered": False, "userType": "member"},
                {"id": "u3", "isAdmin": False, "isMfaRegistered": True, "userType": "member"},
            ]
        },
    )
    routes["/v1.0/identity/conditionalAccess/policies"] = lambda r: httpx.Response(
        200,
        json={
            "value": [
                # Narrow single-app MFA policy must NOT count as tenant-wide MFA enforcement
                {
                    "id": "ca-narrow-app",
                    "state": "enabled",
                    "conditions": {
                        "users": {"includeUsers": ["All"]},
                        "applications": {"includeApplications": ["00000003-0000-0000-c000-000000000000"]},
                    },
                    "grantControls": {"builtInControls": ["mfa"]},
                },
                # Policy excluding All users must NOT count
                {
                    "id": "ca-excludes-all",
                    "state": "enabled",
                    "conditions": {
                        "users": {"includeUsers": ["All"], "excludeUsers": ["All"]},
                        "applications": {"includeApplications": ["All"]},
                        "clientAppTypes": ["exchangeActiveSync", "other"],
                    },
                    "grantControls": {"builtInControls": ["block"]},
                },
            ]
        },
    )
    routes[f"/v1.0/directoryRoles/{_GA_ROLE_ID}/members"] = lambda r: httpx.Response(
        200, json={"value": [{"@odata.type": "#microsoft.graph.user", "id": f"ga{i}", "accountEnabled": True} for i in range(6)]}
    )
    routes["/v1.0/policies/authorizationPolicy"] = lambda r: httpx.Response(200, json={"allowInvitesFrom": "everyone"})
    routes["/v1.0/auditLogs/directoryAudits"] = lambda r: httpx.Response(200, json={"value": []})
    routes["/v1.0/auditLogs/signIns"] = lambda r: httpx.Response(200, json={"value": []})

    payload = asyncio.run(m365_collector.collect_m365(_m365_job(pub), private_keys_spec=priv, transport=_m365_transport(routes)))
    assert all(c.status == "fail" for c in payload.checks), [(c.check_key, c.status, c.reason_code) for c in payload.checks]
    by_key = _check_map(payload)
    assert by_key["m365.identity.global_admin_count"].reason_code == "too_many_global_admins"

    # Also test < 2 Global Admins (single break-glass failure)
    routes[f"/v1.0/directoryRoles/{_GA_ROLE_ID}/members"] = lambda r: httpx.Response(
        200, json={"value": [{"@odata.type": "#microsoft.graph.user", "id": "ga1", "accountEnabled": True}]}
    )
    payload2 = asyncio.run(m365_collector.collect_m365(_m365_job(pub), private_keys_spec=priv, transport=_m365_transport(routes)))
    assert _check_map(payload2)["m365.identity.global_admin_count"].reason_code == "too_few_global_admins"


def test_m365_403_and_pagination_cap_return_not_evaluated(monkeypatch):
    pub, priv = crypto.generate_keypair("k1")
    routes = _healthy_m365_routes()
    for path in (
        "/v1.0/reports/authenticationMethods/userRegistrationDetails",
        "/v1.0/policies/identitySecurityDefaultsEnforcementPolicy",
        "/v1.0/identity/conditionalAccess/policies",
        "/v1.0/directoryRoles",
        f"/v1.0/directoryRoles/{_GA_ROLE_ID}/members",
        "/v1.0/policies/authorizationPolicy",
        "/v1.0/auditLogs/directoryAudits",
        "/v1.0/auditLogs/signIns",
    ):
        routes[path] = lambda r: httpx.Response(403, json={"error": {"code": "Authorization_RequestDenied"}})

    payload = asyncio.run(m365_collector.collect_m365(_m365_job(pub), private_keys_spec=priv, transport=_m365_transport(routes)))
    assert all(c.status == "not_evaluated" and c.reason_code == "permission_or_license_required" for c in payload.checks)

    # Pagination cap with passing rows -> must return not_evaluated, never false pass
    monkeypatch.setattr(m365_collector, "MAX_MFA_REPORT_PAGES", 1)
    routes2 = _healthy_m365_routes()
    routes2["/v1.0/reports/authenticationMethods/userRegistrationDetails"] = lambda r: httpx.Response(
        200,
        json={
            "value": [{"id": "u1", "isAdmin": True, "isMfaRegistered": True, "userType": "member"}],
            "@odata.nextLink": "https://graph.microsoft.com/v1.0/reports/authenticationMethods/userRegistrationDetails?$skiptoken=p2",
        },
    )
    payload2 = asyncio.run(m365_collector.collect_m365(_m365_job(pub), private_keys_spec=priv, transport=_m365_transport(routes2)))
    by_key = _check_map(payload2)
    assert by_key["m365.identity.admin_mfa_enforced"].status == "not_evaluated"
    assert by_key["m365.identity.admin_mfa_enforced"].reason_code == "pagination_cap_reached"
    assert by_key["m365.identity.user_mfa_coverage"].status == "not_evaluated"
    assert by_key["m365.identity.user_mfa_coverage"].reason_code == "pagination_cap_reached"


@pytest.mark.parametrize(
    "bad_next_link",
    [
        "https://evil.attacker.test/v1.0/users",
        "http://graph.microsoft.com/v1.0/users",
        "https://graph.microsoft.com/beta/users",
        "https://graph.microsoft.com/v1.0/../beta/users",
        "https://user:pass@graph.microsoft.com/v1.0/users",
        "https://graph.microsoft.com:8443/v1.0/users",
        "https://graph.microsoft.com/v1.0/users\r\nX-Injected: 1",
    ],
)
def test_m365_refuses_spoofed_odata_next_link_ssrf(bad_next_link):
    pub, priv = crypto.generate_keypair("k1")
    requested: List[str] = []
    routes = _healthy_m365_routes()
    routes["/v1.0/reports/authenticationMethods/userRegistrationDetails"] = lambda r: httpx.Response(
        200,
        json={
            "value": [{"id": "u1", "isAdmin": True, "isMfaRegistered": True, "userType": "member"}],
            "@odata.nextLink": bad_next_link,
        },
    )
    payload = asyncio.run(
        m365_collector.collect_m365(_m365_job(pub), private_keys_spec=priv, transport=_m365_transport(routes, requested_urls=requested))
    )
    by_key = _check_map(payload)
    assert by_key["m365.identity.admin_mfa_enforced"].status == "not_evaluated"
    assert by_key["m365.identity.admin_mfa_enforced"].evidence.get("error_code") == "invalid_next_link"
    assert all("evil.attacker.test" not in u and "/beta/" not in u for u in requested)


def test_m365_refuses_redirects_and_oversized_responses(monkeypatch):
    pub, priv = crypto.generate_keypair("k1")
    routes = _healthy_m365_routes()
    routes["/v1.0/policies/authorizationPolicy"] = lambda r: httpx.Response(
        302, headers={"Location": "https://evil.example/steal-token"}
    )
    payload = asyncio.run(m365_collector.collect_m365(_m365_job(pub), private_keys_spec=priv, transport=_m365_transport(routes)))
    by_key = _check_map(payload)
    assert by_key["m365.identity.guest_invite_restricted"].status == "not_evaluated"
    assert by_key["m365.identity.guest_invite_restricted"].evidence["status_code"] == 302

    # Oversized body ceiling (large enough for normal Graph payloads, exceeded by padded policy response)
    monkeypatch.setattr(m365_collector, "MAX_RESPONSE_BYTES", 512)
    routes2 = _healthy_m365_routes()
    routes2["/v1.0/policies/authorizationPolicy"] = lambda r: httpx.Response(
        200, content=b'{"allowInvitesFrom":"none","pad":"' + b"A" * 1024 + b'"}'
    )
    payload2 = asyncio.run(m365_collector.collect_m365(_m365_job(pub), private_keys_spec=priv, transport=_m365_transport(routes2)))
    assert _check_map(payload2)["m365.identity.guest_invite_restricted"].status == "not_evaluated"
    assert _check_map(payload2)["m365.identity.guest_invite_restricted"].evidence["status_code"] == 413


def test_m365_test_probe_auth_and_unseal_failures():
    pub, priv = crypto.generate_keypair("k1")
    # Test probe success
    res = asyncio.run(
        m365_collector.collect_m365(
            _m365_job(pub, kind="test"), private_keys_spec=priv, transport=_m365_transport(_healthy_m365_routes())
        )
    )
    assert res.verified_account_id == "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    assert res.checks == []

    # Organization.Read.All denied (403 -> permanent)
    routes_403 = _healthy_m365_routes()
    routes_403["/v1.0/organization"] = lambda r: httpx.Response(403, json={"error": {"code": "Authorization_RequestDenied"}})
    with pytest.raises(CollectorError) as exc:
        asyncio.run(m365_collector.collect_m365(_m365_job(pub, kind="test"), private_keys_spec=priv, transport=_m365_transport(routes_403)))
    assert exc.value.error_code == "missing_read_permissions"
    assert exc.value.permanent is True

    # Tenant mismatch (permanent)
    routes_wrong = _healthy_m365_routes(tenant_id="ffffffff-ffff-4fff-8fff-ffffffffffff")
    with pytest.raises(CollectorError) as exc:
        asyncio.run(m365_collector.collect_m365(_m365_job(pub), private_keys_spec=priv, transport=_m365_transport(routes_wrong)))
    assert exc.value.error_code == "account_mismatch"
    assert exc.value.permanent is True

    # Entra OAuth 401 (permanent) vs 503 (transient)
    with pytest.raises(CollectorError) as exc:
        asyncio.run(
            m365_collector.collect_m365(
                _m365_job(pub),
                private_keys_spec=priv,
                transport=_m365_transport({}, token_status=401, token_body={"error": "invalid_client"}),
            )
        )
    assert exc.value.error_code == "entra_auth_failed"
    assert exc.value.permanent is True

    with pytest.raises(CollectorError) as exc:
        asyncio.run(
            m365_collector.collect_m365(
                _m365_job(pub),
                private_keys_spec=priv,
                transport=_m365_transport({}, token_status=503, token_body={"error": "temporarily_unavailable"}),
            )
        )
    assert exc.value.error_code == "entra_unavailable"
    assert exc.value.permanent is False

    # Wrong AAD / wrong unsealing key -> permanent secret_unseal_failed
    _, other_priv = crypto.generate_keypair("k1")
    with pytest.raises(CollectorError) as exc:
        asyncio.run(m365_collector.collect_m365(_m365_job(pub), private_keys_spec=other_priv, transport=_m365_transport({})))
    assert exc.value.error_code == "secret_unseal_failed"
    assert exc.value.permanent is True


# ── Worker Config, Client, Runner, CLI & End-to-End API Tests ──────────────
def test_config_pops_env_enforces_https_and_hides_secrets(monkeypatch, tmp_path):
    _, priv = crypto.generate_keypair("k1")
    monkeypatch.setenv("POSTURE_CORE_URL", "https://api.cyphward.example")
    monkeypatch.setenv("POSTURE_WORKER_API_KEY", "wk-secret-1234567890")
    monkeypatch.setenv("POSTURE_SEAL_PRIVATE_KEYS", priv)
    monkeypatch.setenv("POSTURE_WORKER_ID", "posture-worker-af1")

    cfg = load_config(require=True)
    assert cfg.core_url == "https://api.cyphward.example"
    assert cfg.api_key == "wk-secret-1234567890"
    assert cfg.private_keys_spec == priv
    # Secrets removed from os.environ!
    import os
    assert "POSTURE_WORKER_API_KEY" not in os.environ
    assert "POSTURE_SEAL_PRIVATE_KEYS" not in os.environ
    # repr() must never expose secret material
    assert "wk-secret-1234567890" not in repr(cfg)
    assert priv not in repr(cfg)

    # File-based secret loading
    key_file = tmp_path / "api.key"
    priv_file = tmp_path / "seal.priv"
    key_file.write_text("file-api-key-999\n", encoding="utf-8")
    priv_file.write_text(f"{priv}\n", encoding="utf-8")
    monkeypatch.setenv("POSTURE_WORKER_API_KEY_FILE", str(key_file))
    monkeypatch.setenv("POSTURE_SEAL_PRIVATE_KEYS_FILE", str(priv_file))
    cfg2 = load_config(require=True)
    assert cfg2.api_key == "file-api-key-999"
    assert cfg2.private_keys_spec == priv

    # Non-localhost HTTP must fail closed
    monkeypatch.setenv("POSTURE_CORE_URL", "http://api.cyphward.example")
    with pytest.raises(SystemExit):
        load_config(require=True)

    # Embedded credentials in URL must fail closed
    monkeypatch.setenv("POSTURE_CORE_URL", "https://user:pass@api.cyphward.example")
    with pytest.raises(SystemExit):
        load_config(require=True)

    # Reserved worker_id must fail closed
    monkeypatch.setenv("POSTURE_CORE_URL", "https://api.cyphward.example")
    monkeypatch.setenv("POSTURE_WORKER_ID", "local:sneaky")
    with pytest.raises(SystemExit):
        load_config(require=True)

    # Duplicate kid in private keys must fail closed
    monkeypatch.setenv("POSTURE_WORKER_ID", "posture-worker-af1")
    priv_file.write_text(f"{priv},{priv}\n", encoding="utf-8")
    with pytest.raises(SystemExit):
        load_config(require=True)

    # Missing private keys fails closed unless explicit AWS-only flag is set
    monkeypatch.delenv("POSTURE_SEAL_PRIVATE_KEYS_FILE")
    with pytest.raises(SystemExit):
        load_config(require=True)
    monkeypatch.setenv("POSTURE_ALLOW_NO_UNSEAL_KEYS", "1")
    cfg_aws_only = load_config(require=True)
    assert cfg_aws_only.private_keys_spec == ""


def test_core_client_headers_204_and_409():
    _, priv = crypto.generate_keypair("k1")
    cfg = PostureWorkerConfig(
        core_url="https://core.cyphward.test",
        api_key="posture-worker-secret",
        private_keys_spec=priv,
        worker_id="posture-worker-1",
    )
    job = _aws_job()
    seen_headers: List[Dict[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_headers.append(dict(request.headers))
        if request.url.path.endswith("/protocol"):
            return httpx.Response(200, json={"version": 1, "capabilities": ["internal_posture"]})
        if request.url.path.endswith("/claim"):
            return httpx.Response(204)
        if request.url.path.endswith("/heartbeat"):
            return httpx.Response(409, json={"detail": "revoked"})
        if request.url.path.endswith("/fail"):
            return httpx.Response(200, json={"ok": True, "status": "failed"})
        return httpx.Response(302, headers={"Location": "https://evil.example"})

    async def _run():
        client = CoreClient(cfg, transport=httpx.MockTransport(handler))
        try:
            proto = await client.protocol()
            assert proto["version"] == 1
            assert await client.claim() is None
            with pytest.raises(JobLost):
                await client.heartbeat(job)
            res = await client.fail(job, "assume_role_denied", "Denied\x00with\nnewlines", permanent=True)
            assert res["ok"] is True
            with pytest.raises(CoreError):
                await client.complete(job, contracts.RunCompletionPayload(verified_account_id="123456789012", checks=[]))
        finally:
            await client.aclose()

    asyncio.run(_run())
    h0 = {k.lower(): v for k, v in seen_headers[0].items()}
    assert h0["authorization"] == "Bearer posture-worker-secret"
    assert h0["x-scanner-id"] == "posture-worker-1"
    assert h0["x-posture-protocol"] == "1"
    assert h0["x-scanner-capabilities"] == "internal_posture"
    h_hb = {k.lower(): v for k, v in seen_headers[2].items()}
    assert h_hb["x-claim-generation"] == "1"
    assert h_hb["x-claim-token"] == job.claim_token


def test_validate_job_and_runner_heartbeat_loss_and_timeout():
    pub, priv = crypto.generate_keypair("k1")
    cfg = PostureWorkerConfig(
        core_url="https://core.cyphward.test",
        api_key="posture-worker-secret",
        private_keys_spec=priv,
        worker_id="posture-worker-1",
        heartbeat_seconds=1,
    )

    # AWS job with secret_ciphertext must be refused by validate_job
    with pytest.raises(InvalidJob):
        validate_job(_aws_job(secret_ciphertext="cw-seal-v1:k1:abc"))
    # M365 job missing cw-seal-v1 prefix must be refused
    with pytest.raises(InvalidJob):
        validate_job(_m365_job(pub, secret_ciphertext="plaintext-not-sealed"))

    # Heartbeat returning 409 immediately aborts run and returns "lost"
    calls: List[str] = []

    def core_handler_lost(request: httpx.Request) -> httpx.Response:
        calls.append(request.url.path)
        if request.url.path.endswith("/heartbeat"):
            return httpx.Response(409)
        return httpx.Response(200, json={"ok": True})

    async def slow_m365_handler(request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(5)
        return httpx.Response(200, json={})

    async def _run_lost():
        fast_cfg = PostureWorkerConfig(
            core_url="https://core.cyphward.test",
            api_key="posture-worker-secret",
            private_keys_spec=priv,
            worker_id="posture-worker-1",
            heartbeat_seconds=0.05,  # type: ignore[arg-type]
        )
        client = CoreClient(fast_cfg, transport=httpx.MockTransport(core_handler_lost))
        try:
            return await run_job(client, _m365_job(pub), fast_cfg, m365_transport=httpx.MockTransport(slow_m365_handler))
        finally:
            await client.aclose()

    assert asyncio.run(_run_lost()) == "lost"
    assert any(p.endswith("/heartbeat") for p in calls)
    assert not any(p.endswith("/complete") or p.endswith("/fail") for p in calls)

    # Run timeout reports transient run_timeout via /fail
    failed_payloads: List[Dict[str, Any]] = []

    def core_handler_timeout(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/fail"):
            failed_payloads.append(json.loads(request.content.decode("utf-8")))
            return httpx.Response(200, json={"ok": True, "status": "queued"})
        return httpx.Response(200, json={"ok": True})

    async def _run_timeout():
        job = _m365_job(pub, run_timeout_seconds=15)
        # Override limits timeout to tiny value via model_construct for fast deterministic test
        job.limits = contracts.PostureLimits.model_construct(run_timeout_seconds=0.05, api_timeout_seconds=5, max_evidence_items=50)  # type: ignore[arg-type]
        client = CoreClient(cfg, transport=httpx.MockTransport(core_handler_timeout))
        try:
            return await run_job(client, job, cfg, m365_transport=httpx.MockTransport(slow_m365_handler))
        finally:
            await client.aclose()

    assert asyncio.run(_run_timeout()) == "failed"
    assert failed_payloads[0]["error_code"] == "run_timeout"
    assert failed_payloads[0]["permanent"] is False


def test_runner_sanitizes_unexpected_exceptions_and_main_loop_once():
    _, priv = crypto.generate_keypair("k1")
    cfg = PostureWorkerConfig(
        core_url="https://core.cyphward.test",
        api_key="posture-worker-secret",
        private_keys_spec=priv,
        worker_id="posture-worker-1",
    )
    reported_fail: List[Dict[str, Any]] = []

    class ExplodingFactory:
        def assume_role(self, **kwargs):
            raise RuntimeError("SECRET_LEAK_XYZ_SHOULD_NOT_BE_SENT")

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/fail"):
            reported_fail.append(json.loads(request.content.decode("utf-8")))
            return httpx.Response(200, json={"ok": True})
        if request.url.path.endswith("/claim"):
            return httpx.Response(204)
        return httpx.Response(200, json={"ok": True})

    # Note: collect_aws wraps assume_role errors into CollectorError("assume_role_failed", ...),
    # which itself strips raw messages and includes only the error code.
    async def _run():
        client = CoreClient(cfg, transport=httpx.MockTransport(handler))
        try:
            outcome = await run_job(client, _aws_job(), cfg, aws_session_factory=ExplodingFactory())
            await main_loop(cfg, once=True, client=client)
            return outcome
        finally:
            await client.aclose()

    assert asyncio.run(_run()) == "failed"
    assert len(reported_fail) == 1
    assert "SECRET_LEAK_XYZ_SHOULD_NOT_BE_SENT" not in reported_fail[0]["error_summary"]
    cleaned = sanitize_error_summary("abc\x00\x1fdef\n  ghi")
    assert not contracts.contains_control_chars(cleaned)
    assert cleaned == "abc def ghi"


def test_cli_smoke_and_generate_keypair(capsys):
    assert cli._run_smoke(strict_isolation=False) == 0
    out = capsys.readouterr().out
    assert "posture-worker smoke OK" in out

    assert cli._generate_keypair("prod-2026q4") == 0
    out2 = capsys.readouterr().out
    assert "POSTURE_SEAL_PUBLIC_KEY=prod-2026q4:" in out2
    assert "POSTURE_SEAL_PRIVATE_KEYS=prod-2026q4:" in out2


def test_end_to_end_worker_against_fastapi_posture_endpoints(monkeypatch):
    """End-to-end protocol round-trip: real FastAPI /claim -> worker unseal & collect -> real FastAPI /complete."""
    from backend.app.core import config as api_config
    from backend.app.main import app
    from backend.app.posture import store as posture_store

    pub, priv = crypto.generate_keypair("e2e-k1")
    job = _m365_job(pub)
    completed_captures: List[Dict[str, Any]] = []

    monkeypatch.setattr(api_config, "INTERNAL_POSTURE_ENABLED", True)
    monkeypatch.setattr(api_config, "POSTURE_WORKER_API_KEY", "e2e-worker-key")
    monkeypatch.setattr(api_config, "POSTURE_WORKER_IDS", frozenset({"e2e-worker-1"}))
    monkeypatch.setattr(api_config, "POSTURE_CLAIM_MIN_INTERVAL_SECONDS", 0)
    monkeypatch.setattr(posture_store, "claim_next_run", lambda worker_id: job)

    def _fake_complete(run_id, claim, payload: contracts.RunCompletionPayload):
        completed_captures.append({
            "run_id": run_id,
            "worker_id": claim.owner,
            "verified_account_id": payload.verified_account_id,
            "check_count": len(payload.checks),
        })
        return {"passed": len(payload.checks), "failed": 0, "not_evaluated": 0, "not_applicable": 0}

    monkeypatch.setattr(posture_store, "complete_run", _fake_complete)

    cfg = PostureWorkerConfig(
        core_url="https://core.local.test",
        api_key="e2e-worker-key",
        private_keys_spec=priv,
        worker_id="e2e-worker-1",
    )

    async def _run_e2e():
        client = CoreClient(cfg, transport=httpx.ASGITransport(app=app))
        try:
            proto = await client.protocol()
            assert proto["version"] == 1
            claimed = await client.claim()
            assert claimed is not None and claimed.run_id == job.run_id
            outcome = await run_job(
                client,
                claimed,
                cfg,
                m365_transport=_m365_transport(_healthy_m365_routes()),
            )
            return outcome
        finally:
            await client.aclose()

    assert asyncio.run(_run_e2e()) == "completed"
    assert completed_captures == [{
        "run_id": job.run_id,
        "worker_id": "e2e-worker-1",
        "verified_account_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "check_count": 7,
    }]


# ── Adversarial Security Review Regression Tests (H-1..H-3, M-1..M-7, L-1..L-4) ──
def test_h1_conditional_access_rejects_narrow_and_bypass_policies():
    """H-1: Narrow, OR-bypass, weak authenticationStrength, single-role, and empty-app CA policies must fail."""
    pub, priv = crypto.generate_keypair("k1")
    bypass_policies = [
        # High-risk sign-in MFA only
        {
            "id": "ca-high-risk",
            "state": "enabled",
            "conditions": {
                "users": {"includeUsers": ["All"]},
                "applications": {"includeApplications": ["All"]},
                "signInRiskLevels": ["high"],
            },
            "grantControls": {"operator": "OR", "builtInControls": ["mfa"]},
        },
        # Trusted locations excluded
        {
            "id": "ca-exclude-trusted",
            "state": "enabled",
            "conditions": {
                "users": {"includeUsers": ["All"]},
                "applications": {"includeApplications": ["All"]},
                "locations": {"includeLocations": ["All"], "excludeLocations": ["AllTrusted"]},
            },
            "grantControls": {"operator": "OR", "builtInControls": ["mfa"]},
        },
        # Single-platform policy
        {
            "id": "ca-ios-only",
            "state": "enabled",
            "conditions": {
                "users": {"includeUsers": ["All"]},
                "applications": {"includeApplications": ["All"]},
                "platforms": {"includePlatforms": ["iOS"]},
            },
            "grantControls": {"operator": "OR", "builtInControls": ["mfa"]},
        },
        # OR grant control with approvedApplication bypass
        {
            "id": "ca-or-bypass",
            "state": "enabled",
            "conditions": {
                "users": {"includeUsers": ["All"]},
                "applications": {"includeApplications": ["All"]},
            },
            "grantControls": {"operator": "OR", "builtInControls": ["mfa", "approvedApplication"]},
        },
        # Weak single-factor authenticationStrength
        {
            "id": "ca-weak-strength",
            "state": "enabled",
            "conditions": {
                "users": {"includeUsers": ["All"]},
                "applications": {"includeApplications": ["All"]},
            },
            "grantControls": {"operator": "OR", "authenticationStrength": {"requirementsSatisfied": "none"}},
        },
        # Minor role only (not All users)
        {
            "id": "ca-minor-role",
            "state": "enabled",
            "conditions": {
                "users": {"includeUsers": [], "includeRoles": ["644ef478-e28f-4e28-b9dc-3fdde9aa0b1f"]},
                "applications": {"includeApplications": ["All"]},
            },
            "grantControls": {"operator": "OR", "builtInControls": ["mfa"]},
        },
        # Excludes Global Administrator role
        {
            "id": "ca-excludes-ga",
            "state": "enabled",
            "conditions": {
                "users": {"includeUsers": ["All"], "excludeRoles": [m365_collector.GLOBAL_ADMIN_TEMPLATE_ID]},
                "applications": {"includeApplications": ["All"]},
            },
            "grantControls": {"operator": "OR", "builtInControls": ["mfa"]},
        },
        # Legacy block targeting empty includeApplications (userActions) -> must NOT pass!
        {
            "id": "ca-legacy-empty-apps",
            "state": "enabled",
            "conditions": {
                "users": {"includeUsers": ["All"]},
                "applications": {"includeApplications": [], "includeUserActions": ["urn:user:registersecurityinfo"]},
                "clientAppTypes": ["exchangeActiveSync", "other"],
            },
            "grantControls": {"operator": "OR", "builtInControls": ["block"]},
        },
        # Legacy block narrowed by deviceFilter
        {
            "id": "ca-legacy-device-filter",
            "state": "enabled",
            "conditions": {
                "users": {"includeUsers": ["All"]},
                "applications": {"includeApplications": ["All"]},
                "clientAppTypes": ["exchangeActiveSync", "other"],
                "devices": {"deviceFilter": {"mode": "include", "rule": "device.isCompliant -eq False"}},
            },
            "grantControls": {"operator": "OR", "builtInControls": ["block"]},
        },
    ]

    routes = _healthy_m365_routes(security_defaults=False)
    routes["/v1.0/identity/conditionalAccess/policies"] = lambda r: httpx.Response(200, json={"value": bypass_policies})
    payload = asyncio.run(m365_collector.collect_m365(_m365_job(pub), private_keys_spec=priv, transport=_m365_transport(routes)))
    by_key = _check_map(payload)
    assert by_key["m365.identity.security_defaults_or_ca"].status == "fail"
    assert by_key["m365.identity.legacy_auth_blocked"].status == "fail"

    # Legitimate AND-combined MFA + MFA authenticationStrength must pass.
    valid_policies = [
        {
            "id": "ca-strength-mfa",
            "state": "enabled",
            "conditions": {
                "users": {"includeUsers": ["All"]},
                "applications": {"includeApplications": ["All"]},
            },
            "grantControls": {
                "operator": "AND",
                "builtInControls": ["compliantDevice"],
                "authenticationStrength": {"requirementsSatisfied": "mfa"},
            },
        }
    ]
    routes["/v1.0/identity/conditionalAccess/policies"] = lambda r: httpx.Response(200, json={"value": valid_policies})
    payload2 = asyncio.run(m365_collector.collect_m365(_m365_job(pub), private_keys_spec=priv, transport=_m365_transport(routes)))
    assert _check_map(payload2)["m365.identity.security_defaults_or_ca"].status == "pass"


def test_h2_configure_logging_clamps_third_party_debug_loggers():
    """H-2: POSTURE_LOG_LEVEL=DEBUG must never enable botocore/httpx wire credential dumps."""
    cli.configure_logging("DEBUG")
    assert logging.getLogger("cyphward.posture").level == logging.DEBUG
    for third_party in ("botocore", "boto3", "s3transfer", "urllib3", "httpx", "httpcore"):
        assert logging.getLogger(third_party).level == logging.WARNING


def test_h3_aws_cooperative_cancellation_stops_querying_on_lease_loss():
    """H-3: Lease loss cancels an AWS thread cooperatively via cancel_event without hammering remaining buckets."""
    bucket_calls: List[str] = []
    services = _healthy_aws_services()
    entered_bucket_loop = threading.Event()

    def _list_buckets():
        return {"Buckets": [{"Name": f"b-{i}"} for i in range(20)]}

    def _get_pab(Bucket):
        bucket_calls.append(Bucket)
        entered_bucket_loop.set()
        import time
        time.sleep(0.05)
        return {"PublicAccessBlockConfiguration": {
            "BlockPublicAcls": True, "IgnorePublicAcls": True,
            "BlockPublicPolicy": True, "RestrictPublicBuckets": True,
        }}

    services["s3"] = _FakeServiceClient({
        "list_buckets": _list_buckets,
        "get_public_access_block": _get_pab,
        "get_bucket_policy_status": lambda Bucket: {"PolicyStatus": {"IsPublic": False}},
        "get_bucket_encryption": lambda Bucket: {
            "ServerSideEncryptionConfiguration": {"Rules": [{"ApplyServerSideEncryptionByDefault": {"SSEAlgorithm": "AES256"}}]}
        },
    })

    _, priv = crypto.generate_keypair("k1")
    cfg = PostureWorkerConfig(
        core_url="https://core.cyphward.test",
        api_key="wk",
        private_keys_spec=priv,
        worker_id="posture-worker-1",
        heartbeat_seconds=0.05,  # type: ignore[arg-type]
    )

    def core_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/heartbeat"):
            return httpx.Response(409)
        return httpx.Response(200, json={"ok": True})

    async def _run():
        client = CoreClient(cfg, transport=httpx.MockTransport(core_handler))
        try:
            return await run_job(
                client,
                _aws_job(),
                cfg,
                aws_session_factory=FakeAwsSessionFactory(FakeAwsClients(services)),
                sleep_fn=lambda _: None,
            )
        finally:
            await client.aclose()

    assert asyncio.run(_run()) == "lost"
    # Stopped well before iterating through all 20 buckets.
    assert len(bucket_calls) < 10


def test_m1_global_admin_transitive_groups_dedup_and_truncation(monkeypatch):
    """M-1 + R-1: Uses /directoryRoles/{id}/members + /groups/{gid}/transitiveMembers, dedups, fails closed on unexpanded groups & truncation."""
    pub, priv = crypto.generate_keypair("k1")
    grp_id = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
    routes = _healthy_m365_routes()
    # Direct members: 1 user + 1 role-assignable group; group expands via /groups/{gid}/transitiveMembers to 5 more users + 1 duplicate = 6 active -> fail
    routes[f"/v1.0/directoryRoles/{_GA_ROLE_ID}/members"] = lambda r: httpx.Response(
        200,
        json={
            "value": [
                {"@odata.type": "#microsoft.graph.user", "id": "u1", "accountEnabled": True},
                {"@odata.type": "#microsoft.graph.group", "id": grp_id},
            ]
        },
    )
    routes[f"/v1.0/groups/{grp_id}/transitiveMembers"] = lambda r: httpx.Response(
        200,
        json={
            "value": [
                {"@odata.type": "#microsoft.graph.user", "id": "u1", "accountEnabled": True},
                {"@odata.type": "#microsoft.graph.user", "id": "u2", "accountEnabled": True},
                {"@odata.type": "#microsoft.graph.user", "id": "u3", "accountEnabled": True},
                {"@odata.type": "#microsoft.graph.user", "id": "u4", "accountEnabled": True},
                {"@odata.type": "#microsoft.graph.user", "id": "u5", "accountEnabled": True},
                {"@odata.type": "#microsoft.graph.user", "id": "u6", "accountEnabled": True},
            ]
        },
    )
    payload = asyncio.run(m365_collector.collect_m365(_m365_job(pub), private_keys_spec=priv, transport=_m365_transport(routes)))
    ga = _check_map(payload)["m365.identity.global_admin_count"]
    assert ga.status == "fail" and ga.reason_code == "too_many_global_admins"
    assert ga.evidence["active_global_admins"] == 6

    # Unexpandable group (403 on /groups/{gid}/transitiveMembers) with <=5 direct admins -> MUST be not_evaluated, never false pass!
    routes[f"/v1.0/groups/{grp_id}/transitiveMembers"] = lambda r: httpx.Response(
        403, json={"error": {"code": "Authorization_RequestDenied"}}
    )
    payload_unexp = asyncio.run(m365_collector.collect_m365(_m365_job(pub), private_keys_spec=priv, transport=_m365_transport(routes)))
    ga_unexp = _check_map(payload_unexp)["m365.identity.global_admin_count"]
    assert ga_unexp.status == "not_evaluated" and ga_unexp.reason_code == "role_assignable_group_unexpanded"

    # Truncated with only 3 active admins seen -> MUST be not_evaluated (not false fail or false pass)
    routes[f"/v1.0/directoryRoles/{_GA_ROLE_ID}/members"] = lambda r: httpx.Response(
        200,
        json={
            "value": [
                {"@odata.type": "#microsoft.graph.user", "id": "u1", "accountEnabled": True},
                {"@odata.type": "#microsoft.graph.user", "id": "u2", "accountEnabled": True},
                {"@odata.type": "#microsoft.graph.user", "id": "u3", "accountEnabled": True},
            ],
            "@odata.nextLink": f"https://graph.microsoft.com/v1.0/directoryRoles/{_GA_ROLE_ID}/members?$skiptoken=p2",
        },
    )
    payload2 = asyncio.run(m365_collector.collect_m365(_m365_job(pub), private_keys_spec=priv, transport=_m365_transport(routes)))
    ga2 = _check_map(payload2)["m365.identity.global_admin_count"]
    assert ga2.status == "not_evaluated" and ga2.reason_code == "pagination_cap_reached"


def test_m2_aurora_db_clusters_checked_even_with_zero_instances():
    """M-2: Aurora Serverless / 0-instance clusters are evaluated for encryption and >=7 day backups."""
    services = _healthy_aws_services()
    services["rds"] = lambda region: _FakeServiceClient({
        "describe_db_instances": lambda **kw: {"DBInstances": []},
        "describe_db_clusters": lambda **kw: {
            "DBClusters": (
                [{"DBClusterIdentifier": "aurora-serverless-1", "StorageEncrypted": False, "BackupRetentionPeriod": 1}]
                if region == "af-south-1" else []
            )
        },
    })
    payload = aws_collector.collect_aws(_aws_job(), session_factory=FakeAwsSessionFactory(FakeAwsClients(services)), sleep_fn=lambda _: None)
    by_key = _check_map(payload)
    assert by_key["aws.rds.not_publicly_accessible"].status == "not_applicable"
    assert by_key["aws.rds.encrypted_and_backed_up"].status == "fail"
    assert "af-south-1/cluster:aurora-serverless-1" in by_key["aws.rds.encrypted_and_backed_up"].evidence["failing_resources"]


def test_m3_ec2_sg_negative_ports_inverted_range_and_non_canonical_ipv6():
    """M-3: FromPort=-1, inverted ranges, and non-canonical IPv6 /0 CIDRs must fail."""
    services = _healthy_aws_services()
    services["ec2"] = lambda region: _FakeServiceClient({
        "describe_security_groups": lambda **kw: {
            "SecurityGroups": [
                {"GroupId": f"sg-{region}-neg", "IpPermissions": [{"IpProtocol": "tcp", "FromPort": -1, "ToPort": -1, "IpRanges": [{"CidrIp": "0.0.0.0/0"}]}]},
                {"GroupId": f"sg-{region}-inv", "IpPermissions": [{"IpProtocol": "tcp", "FromPort": 8000, "ToPort": 100, "IpRanges": [{"CidrIp": "0.0.0.0/0"}]}]},
                {"GroupId": f"sg-{region}-v6", "IpPermissions": [{"IpProtocol": "tcp", "FromPort": 22, "ToPort": 22, "Ipv6Ranges": [{"CidrIpv6": "::0/0"}]}]},
            ]
        }
    })
    payload = aws_collector.collect_aws(_aws_job(regions=["af-south-1"]), session_factory=FakeAwsSessionFactory(FakeAwsClients(services)), sleep_fn=lambda _: None)
    sg = _check_map(payload)["aws.ec2.sg_no_open_admin_ports"]
    assert sg.status == "fail" and sg.resources_failing == 3


def test_m5_next_link_encoded_traversal_cross_endpoint_pivot_and_valid_skiptoken():
    """M-5: Reject %2e%2e, cross-endpoint pivot, malformed port, and fragments; allow %2F inside $skiptoken query."""
    for bad in (
        "https://graph.microsoft.com/v1.0/%2e%2e/beta/users",
        "https://graph.microsoft.com/v1.0/users",
        "https://graph.microsoft.com:abc/v1.0/reports/authenticationMethods/userRegistrationDetails",
        "https://graph.microsoft.com/v1.0/reports/authenticationMethods/userRegistrationDetails#frag",
    ):
        with pytest.raises(m365_collector._GraphHttpError):
            m365_collector._validate_next_link(
                bad,
                expected_path="/v1.0/reports/authenticationMethods/userRegistrationDetails",
            )

    # Legitimate Graph $skiptoken with percent-encoded base64 slash/dot + normalized path casing MUST pass!
    valid = "https://graph.microsoft.com/v1.0/Reports/AuthenticationMethods/UserRegistrationDetails?$skiptoken=abc%2Fdef%2E123"
    assert m365_collector._validate_next_link(
        valid,
        expected_path="/v1.0/reports/authenticationMethods/userRegistrationDetails",
    ) == valid


def test_m6_unconfigured_or_unknown_kid_worker_is_transient_not_permanent():
    """M-6: AWS-only worker or key-rotation skew must fail transiently so another worker can run the job."""
    pub1, _ = crypto.generate_keypair("k1")
    _, priv2 = crypto.generate_keypair("k2")
    job = _m365_job(pub1)

    with pytest.raises(CollectorError) as exc1:
        asyncio.run(m365_collector.collect_m365(job, private_keys_spec="", transport=_m365_transport({})))
    assert exc1.value.error_code == "worker_unseal_not_configured"
    assert exc1.value.permanent is False

    with pytest.raises(CollectorError) as exc2:
        asyncio.run(m365_collector.collect_m365(job, private_keys_spec=priv2, transport=_m365_transport({})))
    assert exc2.value.error_code == "unknown_seal_kid"
    assert exc2.value.permanent is False


def test_m7_sts_us_east_1_caller_identity_s3_continuation_and_bucket_region():
    """M-7: GetCallerIdentity uses us-east-1; S3 paginates ContinuationToken and routes by BucketRegion."""
    sts_regions: List[str] = []
    s3_regions: List[str] = []
    services = _healthy_aws_services()
    services["sts"] = lambda region: (
        sts_regions.append(region) or _FakeServiceClient({"get_caller_identity": lambda: {"Account": "123456789012"}})
    )

    def _s3_for_region(region: str):
        s3_regions.append(region)
        return _FakeServiceClient({
            "list_buckets": lambda **kw: (
                {"Buckets": [{"Name": "b-cape", "BucketRegion": "af-south-1"}], "ContinuationToken": "tok-2"}
                if not kw.get("ContinuationToken")
                else {"Buckets": [{"Name": "b-dublin", "BucketRegion": "eu-west-1"}]}
            ),
            "get_public_access_block": lambda Bucket: {
                "PublicAccessBlockConfiguration": {
                    "BlockPublicAcls": True, "IgnorePublicAcls": True,
                    "BlockPublicPolicy": True, "RestrictPublicBuckets": True,
                }
            },
            "get_bucket_policy_status": lambda Bucket: {"PolicyStatus": {"IsPublic": False}},
            "get_bucket_encryption": lambda Bucket: {
                "ServerSideEncryptionConfiguration": {"Rules": [{"ApplyServerSideEncryptionByDefault": {"SSEAlgorithm": "aws:kms"}}]}
            },
        })

    services["s3"] = _s3_for_region
    payload = aws_collector.collect_aws(_aws_job(regions=["af-south-1"]), session_factory=FakeAwsSessionFactory(FakeAwsClients(services)), sleep_fn=lambda _: None)
    assert sts_regions == ["us-east-1"]
    assert "af-south-1" in s3_regions and "eu-west-1" in s3_regions
    assert _check_map(payload)["aws.s3.buckets_no_public_access"].resources_evaluated == 2


def test_l1_l2_l3_l4_malformed_inputs_stale_audit_retry_after_and_self_assumption(monkeypatch):
    """L-1..L-4: Malformed CSV, stale audits, 1-char error summary, 429 Retry-After, worker self-assumption, URL query reject."""
    # L-1: 1-char summary falls back so min_length=2 always holds
    assert sanitize_error_summary("x") == "Collection failed."
    # L-1: non-string region in job config rejected by validate_job cleanly
    bad_job = _aws_job()
    bad_job.config["regions"] = [123]
    with pytest.raises(InvalidJob):
        validate_job(bad_job)
    # L-4: worker-side self-assumption rejection
    with pytest.raises(InvalidJob):
        validate_job(_aws_job(account_id="123456789012"), collector_account_id="123456789012")
    with pytest.raises(CollectorError) as exc_self:
        aws_collector.collect_aws(
            _aws_job(account_id="123456789012"),
            session_factory=FakeAwsSessionFactory(FakeAwsClients(_healthy_aws_services())),
            collector_account_id="123456789012",
        )
    assert exc_self.value.error_code == "self_assumption_forbidden" and exc_self.value.permanent is True

    # L-1: malformed IAM credential report CSV returns not_evaluated (never not_applicable)
    services = _healthy_aws_services()
    services["iam"] = _FakeServiceClient({
        "get_account_summary": lambda: {"SummaryMap": {"AccountMFAEnabled": 1, "AccountAccessKeysPresent": 0}},
        "generate_credential_report": lambda: {"State": "COMPLETE"},
        "get_credential_report": lambda: {"Content": b"wrong_col1,wrong_col2\n1,2\n"},
        "get_account_password_policy": lambda: {"PasswordPolicy": {
            "MinimumPasswordLength": 14, "RequireUppercaseCharacters": True,
            "RequireLowercaseCharacters": True, "RequireNumbers": True, "PasswordReusePrevention": 6,
        }},
    })
    payload_csv = aws_collector.collect_aws(_aws_job(), session_factory=FakeAwsSessionFactory(FakeAwsClients(services)), sleep_fn=lambda _: None)
    assert _check_map(payload_csv)["aws.iam.console_users_mfa"].status == "not_evaluated"
    assert _check_map(payload_csv)["aws.iam.console_users_mfa"].reason_code == "malformed_credential_report"

    # L-3: stale audit log (>30 days) fails with stale_audit_events
    pub, priv = crypto.generate_keypair("k1")
    old_iso = (datetime.now(timezone.utc) - timedelta(days=45)).isoformat().replace("+00:00", "Z")
    routes = _healthy_m365_routes()
    routes["/v1.0/auditLogs/directoryAudits"] = lambda r: httpx.Response(200, json={"value": [{"id": "old", "activityDateTime": old_iso}]})
    payload_old = asyncio.run(m365_collector.collect_m365(_m365_job(pub), private_keys_spec=priv, transport=_m365_transport(routes)))
    assert _check_map(payload_old)["m365.audit.signin_logs_accessible"].status == "fail"
    assert _check_map(payload_old)["m365.audit.signin_logs_accessible"].reason_code == "stale_audit_events"

    # L-2: CoreClient parses 429 Retry-After
    cfg = PostureWorkerConfig(core_url="https://core.cyphward.test", api_key="k", private_keys_spec=priv, worker_id="w1")

    async def _check_429():
        client = CoreClient(cfg, transport=httpx.MockTransport(lambda r: httpx.Response(429, headers={"Retry-After": "3"})))
        try:
            await client.claim()
        finally:
            await client.aclose()

    with pytest.raises(CoreError) as exc_429:
        asyncio.run(_check_429())
    assert exc_429.value.retry_after == 3.0

    # L-4: config rejects query/fragment in POSTURE_CORE_URL
    monkeypatch.setenv("POSTURE_CORE_URL", "https://api.cyphward.example?foo=bar")
    monkeypatch.setenv("POSTURE_WORKER_API_KEY", "k")
    monkeypatch.setenv("POSTURE_SEAL_PRIVATE_KEYS", priv)
    with pytest.raises(SystemExit):
        load_config(require=True)
