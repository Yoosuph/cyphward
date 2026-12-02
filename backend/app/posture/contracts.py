"""Strict Pydantic contracts & canonical check catalog for Internal Read-Only Posture.

Pure Pydantic + stdlib (no FastAPI/DB), importable from both Core API and the
isolated posture collector worker. Every worker result is validated with
`extra='forbid'`, bounded sizes, canonical check keys, Unicode control-char and
NaN/Infinity refusal, and normalized secret-key/value rejection before anything
reaches PostgreSQL.
"""
import json
import math
import re
import unicodedata
from datetime import datetime
from typing import Any, Dict, FrozenSet, List, Literal, Optional, Tuple

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

POSTURE_PROTOCOL_VERSION = 1
POSTURE_CAPABILITY = "internal_posture"
CAPABILITIES_HEADER = "X-Scanner-Capabilities"

MAX_RESULT_BODY_BYTES = 256 * 1024
MAX_EVIDENCE_JSON_BYTES = 28 * 1024  # comfortably under PostgreSQL's 32768 pg_column_size CHECK
MAX_CHECKS_PER_RUN = 64
MAX_EVIDENCE_ITEMS = 50
MAX_AWS_REGIONS = 5
MAX_RUN_SECONDS = 180
MAX_API_TIMEOUT_SECONDS = 15

ProviderName = Literal["aws", "microsoft_365"]
RunKind = Literal["test", "collect"]
CheckSeverity = Literal["critical", "high", "medium", "low"]
CheckStatus = Literal["pass", "fail", "not_evaluated", "not_applicable"]

_ID_RE = r"^[A-Za-z0-9-]{1,64}$"
_CODE_RE = r"^[a-z0-9_]{2,64}$"
_CHECK_KEY_RE = r"^[a-z0-9_]+(\.[a-z0-9_]+){1,4}$"
AWS_ROLE_ARN_RE = re.compile(r"^arn:aws:iam::([0-9]{12}):role/([A-Za-z0-9+=,.@/_-]{1,512})\Z")
AWS_PRINCIPAL_ARN_RE = re.compile(
    r"^arn:aws:(?:iam|sts)::([0-9]{12}):(?:root|(?:role|user|assumed-role)/[A-Za-z0-9+=,.@/_-]{1,512})\Z"
)
AWS_ACCOUNT_ID_RE = re.compile(r"^[0-9]{12}\Z")
UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\Z")

# Standard commercial AWS regions allowed in Phase 1 (hardcoded allowlist; no arbitrary endpoints).
AWS_ALLOWED_REGIONS: FrozenSet[str] = frozenset({
    "af-south-1",
    "eu-west-1", "eu-west-2", "eu-west-3", "eu-central-1", "eu-central-2", "eu-north-1", "eu-south-1", "eu-south-2",
    "us-east-1", "us-east-2", "us-west-1", "us-west-2",
    "me-south-1", "me-central-1",
    "ap-south-1", "ap-south-2", "ap-southeast-1", "ap-southeast-2", "ap-northeast-1",
    "ca-central-1", "sa-east-1",
})

# Minimal metadata-only IAM policy for AWS customers (zero write, zero s3:GetObject, zero secretsmanager).
AWS_MINIMAL_IAM_ACTIONS: Tuple[str, ...] = (
    "sts:GetCallerIdentity",
    "iam:GetAccountSummary",
    "iam:GetAccountPasswordPolicy",
    "iam:GenerateCredentialReport",
    "iam:GetCredentialReport",
    "iam:ListUsers",
    "iam:ListMFADevices",
    "s3:ListAllMyBuckets",
    "s3:GetAccountPublicAccessBlock",
    "s3:GetBucketPublicAccessBlock",
    "s3:GetBucketPolicyStatus",
    "s3:GetEncryptionConfiguration",
    "rds:DescribeDBInstances",
    "rds:DescribeDBClusters",
    "ec2:DescribeSecurityGroups",
    "ec2:DescribeRegions",
    "cloudtrail:DescribeTrails",
    "cloudtrail:GetTrailStatus",
    "kms:ListKeys",
    "kms:DescribeKey",
    "kms:GetKeyRotationStatus",
)

AWS_MINIMAL_IAM_POLICY: Dict[str, Any] = {
    "Version": "2012-10-17",
    "Statement": [
        {
            "Sid": "CyphwardReadOnlyPostureMetadata",
            "Effect": "Allow",
            "Action": list(AWS_MINIMAL_IAM_ACTIONS),
            "Resource": "*",
        }
    ],
}

# Minimal read-only Microsoft Graph Application permissions (zero write, zero Mail.Read/Files.Read).
M365_REQUIRED_GRAPH_PERMISSIONS: Tuple[Dict[str, str], ...] = (
    {"permission": "Organization.Read.All", "purpose": "Verify Entra tenant identity and verified domains."},
    {"permission": "Policy.Read.All", "purpose": "Check Security Defaults, Conditional Access, and guest invite policies."},
    {"permission": "User.Read.All", "purpose": "Count active member and guest accounts (no personal data stored)."},
    {"permission": "UserAuthenticationMethod.Read.All", "purpose": "Verify MFA registration coverage across accounts."},
    {"permission": "Reports.Read.All", "purpose": "Read aggregate authentication method registration report."},
    {"permission": "RoleManagement.Read.Directory", "purpose": "Count Global Administrators and privileged directory roles."},
    {"permission": "AuditLog.Read.All", "purpose": "Verify directory and sign-in audit logging is active."},
)

# Canonical Phase 1 check keys by provider -> canonical severity & NDPA control keys.
CHECK_CATALOG: Dict[str, Dict[str, Any]] = {
    # AWS (11 checks)
    "aws.iam.root_mfa_enabled": {"provider": "aws", "severity": "critical", "controls": ("ndpa.s39.access_control_mfa",)},
    "aws.iam.root_no_access_keys": {"provider": "aws", "severity": "critical", "controls": ("ndpa.s39.access_control_mfa",)},
    "aws.iam.console_users_mfa": {"provider": "aws", "severity": "high", "controls": ("ndpa.s39.access_control_mfa",)},
    "aws.iam.password_policy": {"provider": "aws", "severity": "medium", "controls": ("ndpa.s39.access_control_mfa",)},
    "aws.s3.account_public_access_block": {"provider": "aws", "severity": "high", "controls": ("ndpa.s39.storage_network_protection",)},
    "aws.s3.buckets_no_public_access": {"provider": "aws", "severity": "critical", "controls": ("ndpa.s39.storage_network_protection",)},
    "aws.s3.buckets_encrypted_at_rest": {"provider": "aws", "severity": "high", "controls": ("ndpa.s39.encryption_at_rest",)},
    "aws.rds.not_publicly_accessible": {"provider": "aws", "severity": "critical", "controls": ("ndpa.s39.storage_network_protection",)},
    "aws.rds.encrypted_and_backed_up": {"provider": "aws", "severity": "high", "controls": ("ndpa.s39.encryption_at_rest", "ndpa.s39.backup_recovery")},
    "aws.ec2.sg_no_open_admin_ports": {"provider": "aws", "severity": "high", "controls": ("ndpa.s39.storage_network_protection",)},
    "aws.cloudtrail.multi_region_logging": {"provider": "aws", "severity": "high", "controls": ("ndpa.s39.audit_logging",)},
    # Microsoft 365 / Entra ID (7 checks)
    "m365.identity.admin_mfa_enforced": {"provider": "microsoft_365", "severity": "critical", "controls": ("ndpa.s39.access_control_mfa",)},
    "m365.identity.user_mfa_coverage": {"provider": "microsoft_365", "severity": "high", "controls": ("ndpa.s39.access_control_mfa",)},
    "m365.identity.security_defaults_or_ca": {"provider": "microsoft_365", "severity": "high", "controls": ("ndpa.s39.access_control_mfa",)},
    "m365.identity.legacy_auth_blocked": {"provider": "microsoft_365", "severity": "high", "controls": ("ndpa.s39.access_control_mfa",)},
    "m365.identity.global_admin_count": {"provider": "microsoft_365", "severity": "medium", "controls": ("ndpa.s39.access_control_mfa",)},
    "m365.identity.guest_invite_restricted": {"provider": "microsoft_365", "severity": "medium", "controls": ("ndpa.s39.storage_network_protection",)},
    "m365.audit.signin_logs_accessible": {"provider": "microsoft_365", "severity": "medium", "controls": ("ndpa.s39.audit_logging",)},
}

# Normalized (alphanumeric lowercase) credential-bearing field names refused in evidence.
_FORBIDDEN_EVIDENCE_KEYS: FrozenSet[str] = frozenset({
    "secret", "clientsecret", "password", "passwd", "accesskey", "accesskeyid",
    "secretkey", "secretaccesskey", "awssecretaccesskey", "sessiontoken", "awssessiontoken",
    "refreshtoken", "accesstoken", "idtoken", "apikey", "bearertoken",
    "authorization", "privatekey", "secretciphertext", "cookie", "setcookie",
})


def contains_control_chars(text: str) -> bool:
    """True when text contains any Unicode Cc control char (ASCII C0/DEL or C1 U+0080..U+009F)."""
    return any(unicodedata.category(ch) == "Cc" for ch in text)


def _reject_controls(value: str) -> str:
    if contains_control_chars(value):
        raise ValueError("control characters are not allowed")
    return value


def _normalize_key(key: str) -> str:
    return re.sub(r"[^a-z0-9]", "", key.lower())


def _validate_evidence_tree(value: Any, depth: int = 0) -> None:
    if depth > 5:
        raise ValueError("evidence nesting too deep")
    if isinstance(value, dict):
        if len(value) > 40:
            raise ValueError("evidence object has too many keys")
        for k, v in value.items():
            if not isinstance(k, str) or not k or len(k) > 64 or contains_control_chars(k):
                raise ValueError("invalid evidence key")
            if _normalize_key(k) in _FORBIDDEN_EVIDENCE_KEYS:
                raise ValueError(f"forbidden key '{k}' in evidence")
            _validate_evidence_tree(v, depth + 1)
    elif isinstance(value, list):
        if len(value) > MAX_EVIDENCE_ITEMS:
            raise ValueError(f"evidence list exceeds {MAX_EVIDENCE_ITEMS} items")
        for item in value:
            _validate_evidence_tree(item, depth + 1)
    elif isinstance(value, str):
        if len(value) > 512 or contains_control_chars(value):
            raise ValueError("invalid evidence string value")
        if "cw-seal-v1:" in value or ("-----BEGIN" in value and "PRIVATE KEY-----" in value):
            raise ValueError("secret material is not permitted in evidence")
    elif isinstance(value, bool) or isinstance(value, int) or value is None:
        return
    elif isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError("non-finite float in evidence")
    else:
        raise ValueError("unsupported evidence value type")


def aws_trust_policy(collector_principal_arn: str, external_id: str) -> Dict[str, Any]:
    """Build the exact IAM Role Trust Policy for a specific connection's ExternalId."""
    return {
        "Version": "2012-10-17",
        "Statement": [
            {
                "Sid": "AllowCyphwardReadOnlyAssumeRole",
                "Effect": "Allow",
                "Principal": {"AWS": collector_principal_arn},
                "Action": "sts:AssumeRole",
                "Condition": {"StringEquals": {"sts:ExternalId": external_id}},
            }
        ],
    }


def parse_aws_role_arn(role_arn: str) -> Tuple[str, str]:
    """Validate and return `(account_id, canonical_arn)` or raise ValueError."""
    cleaned = (role_arn or "").strip()
    m = AWS_ROLE_ARN_RE.match(cleaned)
    if not m:
        raise ValueError("Role ARN must match arn:aws:iam::<12-digit-account-id>:role/<role-name>.")
    return m.group(1), cleaned


def parse_aws_principal_account_id(principal_arn: str) -> str:
    """Extract the 12-digit AWS account ID from the configured collector principal ARN."""
    cleaned = (principal_arn or "").strip()
    m = AWS_PRINCIPAL_ARN_RE.match(cleaned)
    if not m:
        raise ValueError("Collector principal ARN must be a valid AWS IAM/STS principal ARN.")
    return m.group(1)


def validate_aws_regions(regions: List[str]) -> List[str]:
    if not regions or len(regions) > MAX_AWS_REGIONS:
        raise ValueError(f"Select between 1 and {MAX_AWS_REGIONS} AWS regions.")
    out: List[str] = []
    seen = set()
    for raw in regions:
        r = (raw or "").strip().lower()
        if r not in AWS_ALLOWED_REGIONS:
            raise ValueError(f"Unsupported AWS region '{raw}'.")
        if r not in seen:
            seen.add(r)
            out.append(r)
    return out


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class PostureLimits(_Strict):
    run_timeout_seconds: int = Field(default=MAX_RUN_SECONDS, ge=15, le=MAX_RUN_SECONDS)
    api_timeout_seconds: int = Field(default=MAX_API_TIMEOUT_SECONDS, ge=3, le=MAX_API_TIMEOUT_SECONDS)
    max_evidence_items: int = Field(default=MAX_EVIDENCE_ITEMS, ge=1, le=MAX_EVIDENCE_ITEMS)


class PostureJob(_Strict):
    """Job payload returned by POST /api/v1/posture-worker/claim.

    `secret_ciphertext` is the sealed cw-seal-v1 envelope (never plaintext).
    Only the worker holds POSTURE_SEAL_PRIVATE_KEYS to unseal it in memory.
    """
    version: Literal[1] = 1
    run_id: str = Field(pattern=_ID_RE)
    organization_id: str = Field(pattern=_ID_RE)
    connection_id: str = Field(pattern=_ID_RE)
    provider: ProviderName
    kind: RunKind
    external_id: Optional[str] = None
    config: Dict[str, Any] = Field(default_factory=dict)
    secret_ciphertext: Optional[str] = Field(default=None, repr=False)
    limits: PostureLimits = Field(default_factory=PostureLimits)
    lease_expires_at: str
    claim_generation: int = Field(ge=1)
    claim_token: str = Field(min_length=32, max_length=128, pattern=r"^[A-Za-z0-9_-]+$", repr=False)


class CheckResultInput(_Strict):
    check_key: str = Field(min_length=4, max_length=96, pattern=_CHECK_KEY_RE)
    title: str = Field(min_length=2, max_length=160)
    severity: CheckSeverity
    status: CheckStatus
    reason_code: str = Field(pattern=_CODE_RE)
    summary: str = Field(min_length=2, max_length=400)
    resources_evaluated: int = Field(default=0, ge=0, le=100_000)
    resources_failing: int = Field(default=0, ge=0, le=100_000)
    evidence: Dict[str, Any] = Field(default_factory=dict)
    remediation_hint: str = Field(min_length=2, max_length=600)
    observed_at: datetime

    @field_validator("title", "summary", "remediation_hint")
    @classmethod
    def _no_controls(cls, value: str) -> str:
        return _reject_controls(value)

    @field_validator("check_key")
    @classmethod
    def _known_check_key(cls, value: str) -> str:
        if value not in CHECK_CATALOG:
            raise ValueError(f"Unknown posture check_key '{value}'.")
        return value

    @field_validator("evidence")
    @classmethod
    def _safe_evidence(cls, value: Dict[str, Any]) -> Dict[str, Any]:
        _validate_evidence_tree(value)
        encoded = json.dumps(value, allow_nan=False).encode("utf-8")
        if len(encoded) > MAX_EVIDENCE_JSON_BYTES:
            raise ValueError(f"evidence exceeds {MAX_EVIDENCE_JSON_BYTES} bytes")
        return value

    @model_validator(mode="after")
    def _consistent_counts_and_severity(self) -> "CheckResultInput":
        if self.resources_failing > self.resources_evaluated:
            raise ValueError("resources_failing cannot exceed resources_evaluated")
        expected_severity = CHECK_CATALOG[self.check_key]["severity"]
        if self.severity != expected_severity:
            raise ValueError(f"severity for '{self.check_key}' must be '{expected_severity}'")
        return self


class RunCompletionPayload(_Strict):
    verified_account_id: str = Field(min_length=4, max_length=128)
    checks: List[CheckResultInput] = Field(default_factory=list, max_length=MAX_CHECKS_PER_RUN)

    @field_validator("verified_account_id")
    @classmethod
    def _no_controls(cls, value: str) -> str:
        return _reject_controls(value)

    @model_validator(mode="after")
    def _unique_keys(self) -> "RunCompletionPayload":
        keys = [c.check_key for c in self.checks]
        if len(keys) != len(set(keys)):
            raise ValueError("duplicate check_key in run results")
        return self


class RunFailurePayload(_Strict):
    error_code: str = Field(pattern=_CODE_RE)
    error_summary: str = Field(min_length=2, max_length=300)
    permanent: bool = False

    @field_validator("error_summary")
    @classmethod
    def _no_controls(cls, value: str) -> str:
        return _reject_controls(value)
