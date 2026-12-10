"""Unit tests for Internal Read-Only Posture -> NDPA compliance, snapshots, evidence packs, and reviewer views."""
from datetime import datetime, timedelta, timezone
import re

import pytest

from backend.app.compliance import posture_observation, register as compliance_register, reviewer, status as compliance_status
from backend.app.core import config
from backend.app.packs import document as pack_doc, render as pack_render
from backend.app.posture import contracts
from backend.app.snapshots import store as snapshot_store


NOW = datetime(2026, 12, 2, 12, 0, tzinfo=timezone.utc)
BANNED = (
    "compliant", "certified", "certification", "satisfies", "satisfied",
    "passes audit", "pass the audit", "compliance score", "fully meets",
    "meets the requirement", "is met", "partial compliance", "fully compliant",
    "is compliant", "satisfy ndpa", "adequate", "adequacy", "guarantee",
)


def _req(key: str) -> dict:
    return next(r for r in compliance_register.requirements() if r["key"] == key)


def _check_row(conn_id: str, check_key: str, status: str = "pass", *, observed_at=NOW, summary="Check summary.",
               resources_evaluated=2, resources_failing=0, extra=None) -> dict:
    meta = contracts.CHECK_CATALOG[check_key]
    row = {
        "id": f"res-{conn_id}-{check_key}",
        "connection_id": conn_id,
        "run_id": "run-1",
        "provider": meta["provider"],
        "check_key": check_key,
        "title": check_key.replace(".", " ").title(),
        "severity": meta["severity"],
        "status": status,
        "reason_code": status,
        "summary": summary,
        "resources_evaluated": resources_evaluated,
        "resources_failing": resources_failing,
        "remediation_hint": "Apply the recommended read-only hardening step.",
        "observed_at": observed_at,
    }
    if extra:
        row.update(extra)
    return row


def _conn(cid: str, provider: str, name: str = "Prod Env", status: str = "connected", acct: str = "123456789012") -> dict:
    return {
        "id": cid,
        "provider": provider,
        "display_name": name,
        "external_account_id": acct,
        "status": status,
        "last_tested_at": NOW,
        "last_collected_at": NOW,
    }


# ── Truth-table tests for posture_observation.requirement_status ─────────────

def test_unconnected_org_stays_awaiting_input():
    req = _req("ndpa.s39.access_control_mfa")
    res = posture_observation.requirement_status(req, {"enabled": True, "connections": [], "checks": []}, now=NOW)
    assert res["status"] == "awaiting_input"
    assert res["reason"] == "no_internal_connection"
    assert res["cloud_checks"] == []


def test_disconnected_connection_ignored_stays_awaiting_input():
    req = _req("ndpa.s39.encryption_at_rest")
    ctx = {
        "enabled": True,
        "connections": [_conn("c1", "aws", status="disconnected")],
        "checks": [_check_row("c1", "aws.s3.buckets_encrypted_at_rest", "fail")],
    }
    res = posture_observation.requirement_status(req, ctx, now=NOW)
    assert res["status"] == "awaiting_input"
    assert res["reason"] == "no_internal_connection"


def test_m365_only_org_leaves_aws_only_controls_awaiting_input():
    ctx = {
        "enabled": True,
        "connections": [_conn("m1", "microsoft_365", "Corp M365", acct="11111111-1111-4111-8111-111111111111")],
        "checks": [],
    }
    for key in ("ndpa.s39.encryption_at_rest", "ndpa.s39.backup_recovery"):
        res = posture_observation.requirement_status(_req(key), ctx, now=NOW)
        assert res["status"] == "awaiting_input", f"{key} must stay awaiting_input for M365-only org"
        assert res["reason"] == "no_internal_connection"


def test_m365_only_org_passes_dual_provider_access_control():
    req = _req("ndpa.s39.access_control_mfa")
    m365_keys = [
        k for k in req["tool_mapping"]["posture"]["checks"]
        if contracts.CHECK_CATALOG[k]["provider"] == "microsoft_365"
    ]
    assert len(m365_keys) == 5
    ctx = {
        "enabled": True,
        "connections": [_conn("m1", "microsoft_365", "Corp M365", acct="11111111-1111-4111-8111-111111111111")],
        "checks": [_check_row("m1", k, "pass") for k in m365_keys],
    }
    res = posture_observation.requirement_status(req, ctx, now=NOW)
    assert res["status"] == "present"
    assert res["reason"] == "cloud_checks_passed"
    assert len(res["cloud_checks"]) == 5


def test_connected_without_collection_is_not_assessed():
    req = _req("ndpa.s39.backup_recovery")
    ctx = {"enabled": True, "connections": [_conn("a1", "aws")], "checks": []}
    res = posture_observation.requirement_status(req, ctx, now=NOW)
    assert res["status"] == "not_assessed"
    assert res["reason"] == "no_posture_collection"


def test_partial_collection_is_not_assessed():
    req = _req("ndpa.s39.encryption_at_rest")  # 2 AWS checks
    ctx = {
        "enabled": True,
        "connections": [_conn("a1", "aws")],
        "checks": [_check_row("a1", "aws.s3.buckets_encrypted_at_rest", "pass")],
    }
    res = posture_observation.requirement_status(req, ctx, now=NOW)
    assert res["status"] == "not_assessed"
    assert res["reason"] == "no_posture_collection"


def test_expired_observation_is_not_assessed_not_present():
    req = _req("ndpa.s39.backup_recovery")
    stale = NOW - timedelta(days=int(req["freshness_days"]) + 1)
    ctx = {
        "enabled": True,
        "connections": [_conn("a1", "aws")],
        "checks": [_check_row("a1", "aws.rds.encrypted_and_backed_up", "pass", observed_at=stale)],
    }
    res = posture_observation.requirement_status(req, ctx, now=NOW)
    assert res["status"] == "not_assessed"
    assert res["reason"] == "cloud_evidence_expired"
    assert res["cloud_checks"][0]["expired"] is True


def test_not_evaluated_check_never_yields_present():
    req = _req("ndpa.s39.encryption_at_rest")
    ctx = {
        "enabled": True,
        "connections": [_conn("a1", "aws")],
        "checks": [
            _check_row("a1", "aws.s3.buckets_encrypted_at_rest", "pass"),
            _check_row("a1", "aws.rds.encrypted_and_backed_up", "not_evaluated"),
        ],
    }
    res = posture_observation.requirement_status(req, ctx, now=NOW)
    assert res["status"] == "not_assessed"
    assert res["reason"] == "cloud_checks_incomplete"


def test_fresh_fail_always_yields_gap_even_with_missing_or_pass():
    req = _req("ndpa.s39.encryption_at_rest")
    ctx = {
        "enabled": True,
        "connections": [_conn("a1", "aws")],
        "checks": [
            _check_row("a1", "aws.s3.buckets_encrypted_at_rest", "fail", resources_failing=1),
            # second check omitted
        ],
    }
    res = posture_observation.requirement_status(req, ctx, now=NOW)
    assert res["status"] == "gap"
    assert res["reason"] == "cloud_checks_failing"


def test_all_not_applicable_yields_not_applicable():
    req = _req("ndpa.s39.backup_recovery")
    ctx = {
        "enabled": True,
        "connections": [_conn("a1", "aws")],
        "checks": [_check_row("a1", "aws.rds.encrypted_and_backed_up", "not_applicable", resources_evaluated=0)],
    }
    res = posture_observation.requirement_status(req, ctx, now=NOW)
    assert res["status"] == "not_applicable"
    assert res["reason"] == "cloud_checks_not_applicable"


def test_pass_plus_not_applicable_yields_present():
    req = _req("ndpa.s39.encryption_at_rest")
    ctx = {
        "enabled": True,
        "connections": [_conn("a1", "aws")],
        "checks": [
            _check_row("a1", "aws.s3.buckets_encrypted_at_rest", "pass"),
            _check_row("a1", "aws.rds.encrypted_and_backed_up", "not_applicable", resources_evaluated=0),
        ],
    }
    res = posture_observation.requirement_status(req, ctx, now=NOW)
    assert res["status"] == "present"
    assert res["reason"] == "cloud_checks_passed"


# ── Status overview, Starter gating, and Snapshot freezing ──────────────────

class _FrozenDatetime(datetime):
    @classmethod
    def now(cls, tz=None):
        return NOW if tz is None else NOW.astimezone(tz)


def test_overview_maps_cloud_observed_and_gates_starter(monkeypatch):
    ctx = {
        "domains": [],
        "latest": {},
        "live": [],
        "history": [],
        "attestations": {},
        "posture": {
            "enabled": True,
            "connections": [_conn("a1", "aws", "AWS Production")],
            "checks": [
                _check_row("a1", "aws.rds.encrypted_and_backed_up", "pass"),
                _check_row("a1", "aws.s3.buckets_encrypted_at_rest", "fail", resources_failing=1),
            ],
        },
    }
    # The checks are stamped NOW; pin the overview's clock to it so freshness windows don't expire with real time.
    monkeypatch.setattr(compliance_status, "datetime", _FrozenDatetime)
    monkeypatch.setattr(config, "INTERNAL_POSTURE_ENABLED", True)
    monkeypatch.setattr(compliance_status, "_context", lambda org_id: ctx)
    monkeypatch.setattr(compliance_status, "_findings", lambda org_id, ids: {})
    monkeypatch.setattr(compliance_status, "execute_query", lambda *a, **k: [])

    # Scale plan sees unlocked internal_security group with full cloud_checks detail.
    monkeypatch.setattr(compliance_status, "_plan", lambda org: "scale")
    ov = compliance_status.overview({"id": "org-1"})
    assert ov["register"]["version"] == "ndpa-gaid-v1.3"
    assert posture_observation.POSTURE_NOTE.strip() in ov["note"]
    internal = next(g for g in ov["groups"] if g["key"] == "internal_security")
    assert internal["locked"] is False
    assert len(internal["requirements"]) == 5
    by_key = {r["key"]: r for r in internal["requirements"]}
    assert by_key["ndpa.s39.backup_recovery"]["status"] == "present"
    assert by_key["ndpa.s39.backup_recovery"]["source"] == "cloud_observed"
    assert by_key["ndpa.s39.backup_recovery"]["source_label"] == "Cloud observed"
    assert by_key["ndpa.s39.encryption_at_rest"]["status"] == "gap"
    assert by_key["ndpa.s39.encryption_at_rest"]["source"] == "cloud_observed"
    assert len(by_key["ndpa.s39.encryption_at_rest"]["cloud_checks"]) == 2

    # Growth plan strips detailed cloud_checks while keeping readiness counts intact.
    monkeypatch.setattr(compliance_status, "_plan", lambda org: "growth")
    ov_growth = compliance_status.overview({"id": "org-1"})
    internal_growth = next(g for g in ov_growth["groups"] if g["key"] == "internal_security")
    assert internal_growth["locked"] is False
    assert all("cloud_checks" not in r for r in internal_growth["requirements"])

    # Starter plan locks internal_security just like non-security groups.
    monkeypatch.setattr(compliance_status, "_plan", lambda org: "starter")
    ov_starter = compliance_status.overview({"id": "org-1"})
    internal_starter = next(g for g in ov_starter["groups"] if g["key"] == "internal_security")
    assert internal_starter["locked"] is True
    assert internal_starter["requirements"] == []


def test_frozen_snapshot_section_omits_when_empty_and_strips_secrets():
    assert posture_observation.frozen_snapshot_section(None) is None
    assert posture_observation.frozen_snapshot_section({"enabled": True, "connections": [], "checks": []}) is None

    conn = {
        **_conn("a1", "aws", "AWS Bank Prod", acct="123456789012"),
        "secret_ciphertext": "SHOULD_NEVER_APPEAR",
        "secret_hint": "****1234",
        "external_id": "cw-ext-secret-id",
    }
    chk = _check_row("a1", "aws.iam.root_mfa_enabled", "pass", extra={"evidence": {"raw_secret": "NOPE"}})
    section = posture_observation.frozen_snapshot_section({"enabled": True, "connections": [conn], "checks": [chk]})
    assert section is not None
    serialized = str(section)
    for forbidden in ("secret_ciphertext", "SHOULD_NEVER_APPEAR", "secret_hint", "external_id", "cw-ext-secret-id", "raw_secret", "NOPE"):
        assert forbidden not in serialized
    assert section["summary"]["active_connections"] == 1
    assert section["summary"]["pass"] == 1


# ── Evidence Pack HTML & PDF rendering with internal_posture ────────────────

def _pack_snapshot(with_posture: bool) -> dict:
    reqs = [
        {
            "key": "ndpa.s39.encryption_in_transit",
            "group": "security",
            "group_title": "Security of personal data",
            "title": "Encryption in transit",
            "clause": "NDPA 2023 s.39",
            "clause_verified": True,
            "clause_label": "NDPA 2023 s.39 (verified)",
            "status": "present",
            "status_label": "Evidence present",
            "source": "tool_observed",
            "source_label": "Tool observed",
            "reason": "checks_conclusive",
            "reason_text": "All HTTPS checks passed.",
            "remediation_hint": "Keep TLS certificates renewed.",
            "domains": [],
            "answers": [],
            "findings": [],
            "informational_findings": [],
        }
    ]
    posture = None
    if with_posture:
        reqs.append(
            {
                "key": "ndpa.s39.encryption_at_rest",
                "group": "internal_security",
                "group_title": "Internal cloud and identity controls",
                "title": "Cloud storage and database encryption at rest",
                "clause": "NDPA 2023 s.39",
                "clause_verified": False,
                "clause_label": "NDPA 2023 s.39 (pending review)",
                "status": "gap",
                "status_label": "Gap",
                "source": "cloud_observed",
                "source_label": "Cloud observed",
                "reason": "cloud_checks_failing",
                "reason_text": posture_observation.REASON_TEXT["cloud_checks_failing"],
                "remediation_hint": "Enable default encryption on every S3 bucket and RDS instance.",
                "domains": [],
                "answers": [],
                "findings": [],
                "informational_findings": [],
                "cloud_checks": [
                    {
                        "connection_id": "a1",
                        "connection_name": "AWS <script>alert(1)</script> Prod",
                        "provider": "aws",
                        "provider_label": "AWS",
                        "check_key": "aws.s3.buckets_encrypted_at_rest",
                        "title": "S3 default encryption enabled",
                        "severity": "high",
                        "status": "fail",
                        "reason_code": "unencrypted_buckets",
                        "summary": "1 bucket missing encryption <img src=x onerror=alert(1)>",
                        "resources_evaluated": 3,
                        "resources_failing": 1,
                        "observed_at": NOW.isoformat(),
                    }
                ],
            }
        )
        posture = {
            "connections": [
                {
                    "id": "a1",
                    "provider": "aws",
                    "provider_label": "AWS",
                    "display_name": "AWS <script>alert(1)</script> Prod",
                    "external_account_id": "123456789012",
                    "status": "connected",
                    "last_collected_at": NOW.isoformat(),
                }
            ],
            "summary": {"pass": 2, "fail": 1, "not_evaluated": 0, "not_applicable": 0, "total": 3, "active_connections": 1},
            "checks": [
                {
                    "connection_id": "a1",
                    "connection_name": "AWS <script>alert(1)</script> Prod",
                    "provider": "aws",
                    "provider_label": "AWS",
                    "check_key": "aws.s3.buckets_encrypted_at_rest",
                    "title": "S3 default encryption enabled",
                    "severity": "high",
                    "status": "fail",
                    "reason_code": "unencrypted_buckets",
                    "summary": "1 bucket missing encryption <img src=x onerror=alert(1)>",
                    "resources_evaluated": 3,
                    "resources_failing": 1,
                    "observed_at": NOW.isoformat(),
                }
            ],
        }
    snap = {
        "schema_version": 1,
        "generated_at": NOW.isoformat(),
        "scope": {
            "org_id": "org-1",
            "org_name": "Apex Bank NG",
            "display_timezone": "Africa/Lagos",
            "domains": [{"id": "d1", "domain": "apexbank.ng"}],
        },
        "dates": {
            "earliest_observation": NOW.isoformat(),
            "latest_observation": NOW.isoformat(),
        },
        "disclaimer": compliance_register.DISCLAIMER,
        "compliance": {
            "register": {"version": "ndpa-gaid-v1.3", "title": "NDPA 2023 / GAID 2025 readiness register", "references_pending_review": 1},
            "readiness": {
                "with_evidence": 2 if with_posture else 1,
                "present": 1,
                "gap": 1 if with_posture else 0,
                "awaiting_input": 0,
                "not_assessed": 0,
                "applicable": 2 if with_posture else 1,
            },
            "groups": [
                {"key": "security", "title": "Security of personal data"},
                {"key": "internal_security", "title": "Internal cloud and identity controls"},
            ],
            "requirements": reqs,
            "attestations": [],
        },
        "incidents": {"total": 0, "overdue": 0, "open": 0, "items": []},
        "documents": {"approved": 0, "drafts": 0, "items": []},
        "scans": [],
        "findings": [],
    }
    if posture is not None:
        snap["internal_posture"] = posture
    return snap


@pytest.mark.parametrize("version", ["v1", "v2"])
def test_pack_renders_internal_posture_safely_with_zero_banned_words(version):
    snap_row = {"id": "snap-1", "seq": 1, "content_sha256": "a" * 64}
    snap_with = _pack_snapshot(with_posture=True)
    doc_with = (
        pack_doc.build_v1("readiness_pack", snap_row, snap_with, NOW, None)
        if version == "v1"
        else pack_doc.build_v2("readiness_pack", snap_row, snap_with, NOW, None, "pack-1")
    )
    html_with = pack_render.to_html(doc_with)
    assert "Cloud Security checks (read-only)" in html_with
    assert "Cloud observed" in html_with
    assert "S3 default encryption enabled" in html_with
    # HTML escaping check for hostile display_name & summary
    assert "<script>" not in html_with
    assert "<img src=x" not in html_with
    assert "&lt;script&gt;alert(1)&lt;/script&gt;" in html_with
    # Strip style/tags to inspect visible text for banned words & "percent"
    text_only = re.sub(r"<style[^>]*>.*?</style>", " ", html_with, flags=re.S | re.I)
    text_only = re.sub(r"<[^>]+>", " ", text_only).lower()
    for word in BANNED:
        assert word not in text_only, f"banned verdict word {word!r} in pack text"
    assert "percent" not in text_only

    # Verify PDF renders cleanly and extracted text includes the internal posture heading & cloud check
    pdf_bytes = pack_render.to_pdf(doc_with)
    assert pdf_bytes.startswith(b"%PDF-")
    extracted = pack_render.pdf_extract_text(pdf_bytes)
    assert "Cloud Security checks" in extracted
    assert "S3 default encryption enabled" in extracted
    for word in BANNED:
        assert word not in extracted.lower(), f"banned verdict word {word!r} in PDF text"
    assert "percent" not in extracted.lower()

    # External-only pack must NOT include the Internal Posture section
    snap_without = _pack_snapshot(with_posture=False)
    doc_without = (
        pack_doc.build_v1("readiness_pack", snap_row, snap_without, NOW, None)
        if version == "v1"
        else pack_doc.build_v2("readiness_pack", snap_row, snap_without, NOW, None, "pack-2")
    )
    html_without = pack_render.to_html(doc_without)
    assert "Cloud Security checks (read-only)" not in html_without


# ── External Reviewer allow-list isolation ──────────────────────────────────

def test_reviewer_projection_strips_cloud_account_ids_names_and_secrets():
    sensitive_conn = {
        **_conn("c-secret-uuid", "aws", "Core Banking Prod Account", acct="999888777666"),
        "external_id": "cw-ext-private-token",
        "secret_ciphertext": "v1:sealed:deadbeef",
        "secret_hint": "****9999",
    }
    sensitive_check = _check_row(
        "c-secret-uuid",
        "aws.iam.root_mfa_enabled",
        "fail",
        summary="Root MFA disabled.",
        resources_evaluated=1,
        resources_failing=1,
        extra={"evidence": {"arn": "arn:aws:iam::999888777666:root", "internal_bucket": "core-ledger-backup"}},
    )
    ctx = {"enabled": True, "connections": [sensitive_conn], "checks": [sensitive_check]}

    summary = posture_observation.reviewer_summary(ctx)
    assert summary is not None
    assert summary["active_connections"] == 1
    assert summary["providers"] == ["aws"]
    assert summary["provider_labels"] == ["AWS"]
    assert summary["counts"]["fail"] == 1
    assert len(summary["checks"]) == 1

    # Strict key allow-list on each check
    allowed_keys = {
        "provider", "provider_label", "check_key", "title", "severity", "status",
        "reason_code", "summary", "resources_evaluated", "resources_failing", "observed_at",
    }
    assert set(summary["checks"][0].keys()) == allowed_keys

    # None of the sensitive values may appear anywhere in reviewer_summary
    serialized = str(summary)
    for secret in (
        "c-secret-uuid", "Core Banking Prod Account", "999888777666",
        "cw-ext-private-token", "v1:sealed:deadbeef", "****9999",
        "core-ledger-backup", "remediation_hint", "connection_id", "connection_name", "external_account_id",
    ):
        assert secret not in serialized, f"Sensitive token leaked to reviewer projection: {secret}"


def test_reviewer_overview_includes_allowlisted_internal_posture(monkeypatch):
    p_ctx = {
        "enabled": True,
        "connections": [_conn("c-priv", "aws", "Secret Banking Acct", acct="444555666777")],
        "checks": [_check_row("c-priv", "aws.rds.encrypted_and_backed_up", "pass")],
    }
    fake_overview = {
        "disclaimer": compliance_register.DISCLAIMER,
        "note": "Readiness note.",
        "register": {"version": "ndpa-gaid-v1.3", "title": "NDPA", "references_pending_review": 0},
        "plan": "scale",
        "readiness": {"with_evidence": 1, "present": 1, "gap": 0, "awaiting_input": 0, "not_assessed": 0, "applicable": 1},
        "domains": [],
        "groups": [
            {
                "key": "internal_security",
                "title": "Internal cloud and identity controls",
                "locked": False,
                "counts": {"with_evidence": 1, "present": 1, "gap": 0, "awaiting_input": 0, "not_assessed": 0, "applicable": 1},
                "requirement_count": 1,
                "requirements": [
                    {
                        "key": "ndpa.s39.backup_recovery",
                        "group": "internal_security",
                        "title": "Backup and recovery",
                        "summary": "Summary.",
                        "clause": "NDPA s.39",
                        "clause_verified": False,
                        "clause_label": "NDPA s.39 (pending review)",
                        "status": "present",
                        "status_label": "Evidence present",
                        "reason": "cloud_checks_passed",
                        "reason_text": posture_observation.REASON_TEXT["cloud_checks_passed"],
                        "source": "cloud_observed",
                        "source_label": "Cloud observed",
                        "domains": [],
                        "findings": [],
                        "informational_findings": [],
                        "cloud_checks": [
                            {
                                "connection_id": "c-priv",
                                "connection_name": "Secret Banking Acct",
                                "provider": "aws",
                                "provider_label": "AWS",
                                "check_key": "aws.rds.encrypted_and_backed_up",
                                "title": "RDS encryption and backup retention",
                                "severity": "medium",
                                "status": "pass",
                                "reason_code": "pass",
                                "summary": "Backups enabled.",
                                "resources_evaluated": 2,
                                "resources_failing": 0,
                                "remediation_hint": "Keep enabled.",
                                "observed_at": NOW.isoformat(),
                            }
                        ],
                    }
                ],
            }
        ],
    }
    monkeypatch.setattr(compliance_status, "_overview_with_ctx", lambda org: (fake_overview, {"posture": p_ctx}))
    monkeypatch.setattr(reviewer, "_answer_values", lambda org_id: {})
    monkeypatch.setattr(reviewer, "execute_one", lambda *a, **k: {"reviewed": [], "clauses": []})

    grant_ctx = {
        "org": {"id": "org-1", "name": "Apex Bank"},
        "org_id": "org-1",
        "org_name": "Apex Bank",
        "grant_id": "g-1",
        "purpose": "NDPA review",
        "expires_at": NOW + timedelta(days=7),
        "reviewer_type": "dpco_practitioner",
        "firm_name": "Review LLP",
        "licence_number": "NDPC-001",
        "details_provided_at": NOW,
        "user_id": "u-rev",
        "email": "rev@review.example",
    }
    out = reviewer.overview(grant_ctx)
    assert out["internal_posture"] is not None
    assert out["internal_posture"]["active_connections"] == 1
    req = out["groups"][0]["requirements"][0]
    assert len(req["cloud_checks"]) == 1
    assert "connection_id" not in req["cloud_checks"][0]
    assert "connection_name" not in req["cloud_checks"][0]
    assert "Secret Banking Acct" not in str(out)
    assert "444555666777" not in str(out)

    # Growth orgs do not expose Cloud Security summary OR requirement-level cloud_checks to reviewers.
    fake_overview["plan"] = "growth"
    out_growth = reviewer.overview(grant_ctx)
    assert "internal_posture" not in out_growth
    assert "cloud_checks" not in out_growth["groups"][0]["requirements"][0]


def test_posture_observation_static_text_has_no_verdict_language():
    for text in posture_observation.all_static_text():
        lowered = text.lower()
        for word in BANNED:
            assert word not in lowered, f"banned word {word!r} in {text!r}"


def test_starter_snapshot_for_plan_strips_internal_posture():
    snap = _pack_snapshot(with_posture=True)
    # Fail-closed default: 2-arg call without cloud_security=True strips internal_posture and cloud_checks.
    default_non_starter = snapshot_store.for_plan(snap, starter=False)
    assert "internal_posture" not in default_non_starter
    assert all("cloud_checks" not in r for r in default_non_starter["compliance"]["requirements"])

    scale_view = snapshot_store.for_plan(snap, starter=False, cloud_security=True)
    assert "internal_posture" in scale_view
    assert any(r.get("cloud_checks") for r in scale_view["compliance"]["requirements"])

    growth_view = snapshot_store.for_plan(snap, starter=False, cloud_security=False)
    assert "internal_posture" not in growth_view
    assert all("cloud_checks" not in r for r in growth_view["compliance"]["requirements"])

    # Downgraded Growth pack renders cleanly without contradictory "nothing observed yet" or Cloud Security section.
    snap_row = {"id": "snap-1", "seq": 1, "content_sha256": "a" * 64}
    doc_growth = pack_doc.build_v2("readiness_pack", snap_row, growth_view, NOW, None, "pack-growth")
    html_growth = pack_render.to_html(doc_growth)
    assert "Cloud Security checks (read-only)" not in html_growth
    assert "S3 default encryption enabled" not in html_growth
    assert "Cloud Security check details require the Scale or Enterprise plan" in html_growth
    assert "Gap; nothing observed yet" not in html_growth
    assert "and Cloud observed come from" not in html_growth

    starter_view = snapshot_store.for_plan(snap, starter=True)
    assert "internal_posture" not in starter_view
    assert all("cloud_checks" not in r for r in starter_view["compliance"]["requirements"])
    assert starter_view["compliance"]["locked"] is True


def test_prioritised_gaps_ranks_critical_cloud_gap_above_low_external_finding():
    low_ext = {
        "key": "ndpa.s39.web_security_headers",
        "group": "security",
        "status": "gap",
        "findings": [{"severity": "low"}],
        "cloud_checks": [],
    }
    crit_cloud = {
        "key": "ndpa.s39.access_control_mfa",
        "group": "internal_security",
        "status": "gap",
        "findings": [],
        "cloud_checks": [{"severity": "critical", "status": "fail"}],
    }
    ordered = pack_doc.prioritised_gaps([low_ext, crit_cloud])
    assert ordered[0]["key"] == "ndpa.s39.access_control_mfa"


def test_pack_uses_human_status_labels_and_zero_percent_signs():
    snap_row = {"id": "snap-h", "seq": 2, "content_sha256": "b" * 64}
    snap = _pack_snapshot(with_posture=True)
    snap["internal_posture"]["checks"].append({
        "connection_id": "a1",
        "connection_name": "AWS Prod",
        "provider": "microsoft_365",
        "provider_label": "Microsoft 365",
        "check_key": "m365.identity.user_mfa_coverage",
        "title": "Workforce MFA registration",
        "severity": "high",
        "status": "not_evaluated",
        "reason_code": "permission_denied",
        "summary": "2 of 10 member account(s) lack MFA registration.",
        "resources_evaluated": 10,
        "resources_failing": 2,
        "observed_at": NOW.isoformat(),
    })
    doc = pack_doc.build_v2("readiness_pack", snap_row, snap, NOW, None, "pack-h")
    html = pack_render.to_html(doc)
    assert "Not evaluated" in html
    assert "Connected" in html
    assert "not_evaluated" not in html
    assert "s-gap" in html and "s-present" in html and "s-await" in html
    pdf_bytes = pack_render.to_pdf(doc)
    assert pdf_bytes.startswith(b"%PDF-")
    extracted = pack_render.pdf_extract_text(pdf_bytes)
    assert "%" not in extracted and "percent" not in extracted.lower()


def test_posture_observation_defensive_edge_cases():
    # Naive `now` normalized cleanly; `enabled=False` returns awaiting_input
    req = _req("ndpa.s39.backup_recovery")
    naive_now = datetime(2026, 12, 2, 12, 0)
    ctx_disabled = {"enabled": False, "connections": [_conn("a1", "aws")], "checks": [_check_row("a1", "aws.rds.encrypted_and_backed_up", "fail")]}
    assert posture_observation.requirement_status(req, ctx_disabled, now=naive_now)["status"] == "awaiting_input"
    assert posture_observation.frozen_snapshot_section(ctx_disabled) is None

    # Disconnected connections & orphaned checks stripped from frozen snapshot section
    ctx_mixed = {
        "enabled": True,
        "connections": [_conn("a1", "aws", status="disconnected")],
        "checks": [_check_row("a1", "aws.rds.encrypted_and_backed_up", "pass")],
    }
    assert posture_observation.frozen_snapshot_section(ctx_mixed) is None

    # Non-UTC ISO strings normalize to UTC
    assert posture_observation._iso("2026-12-02T13:00:00+01:00") == "2026-12-02T12:00:00+00:00"
