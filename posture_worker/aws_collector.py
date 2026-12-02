"""AWS Read-Only Posture Collector (11 controls via cross-account AssumeRole + ExternalId).

Security invariants:
- Strictly uses STS AssumeRole with the server-minted ExternalId and a 15-minute
  session duration (DurationSeconds=900). Never accepts or stores static AWS keys.
- Verifies `sts:GetCallerIdentity` matches the configured 12-digit account ID
  before running any checks.
- Calls ONLY metadata-only read APIs listed in `contracts.AWS_MINIMAL_IAM_ACTIONS`
  (zero write APIs, zero s3:GetObject, zero secretsmanager/SSM value reads).
- Bounded pagination & resource caps: if any cap is hit without observing a
  failure, returns `not_evaluated` (`resource_cap_reached`) rather than a false
  `pass`. Permission-denied or API throttling returns `not_evaluated`.
- Zero PII in evidence: IAM user names that look like email addresses are masked.
"""
import csv
import hashlib
import io
import time
from datetime import datetime, timezone
from typing import Any, Callable, Dict, Iterable, List, Optional, Protocol, Sequence, Tuple

from backend.app.posture import contracts
from posture_worker.errors import CollectorError

ASSUME_ROLE_DURATION_SECONDS = 900
MAX_BUCKETS = 200
MAX_IAM_ROWS = 500
MAX_RDS_PER_REGION = 100
MAX_SG_PER_REGION = 500
MAX_TRAILS_PER_REGION = 50
CREDENTIAL_REPORT_POLL_ATTEMPTS = 4
CREDENTIAL_REPORT_POLL_SLEEP_SECONDS = 1.0

SENSITIVE_ADMIN_PORTS = frozenset({22, 3389, 3306, 5432, 1433, 6379, 27017})
OPEN_CIDR_V4 = "0.0.0.0/0"
OPEN_CIDR_V6 = "::/0"


class AwsClients(Protocol):
    """Minimal duck-typed factory for regional boto3 clients bound to temporary STS credentials."""

    def client(self, service_name: str, *, region_name: Optional[str] = None) -> Any: ...


class AwsSessionFactory(Protocol):
    """Assumes a customer IAM role with ExternalId and returns temporary-credential clients."""

    def assume_role(
        self,
        *,
        role_arn: str,
        external_id: str,
        session_name: str,
        duration_seconds: int,
        api_timeout_seconds: int,
    ) -> AwsClients: ...


class _Boto3Clients:
    def __init__(self, creds: Dict[str, Any], api_timeout_seconds: int):
        import boto3
        from botocore.config import Config

        self._session = boto3.Session(
            aws_access_key_id=creds["AccessKeyId"],
            aws_secret_access_key=creds["SecretAccessKey"],
            aws_session_token=creds["SessionToken"],
        )
        self._cfg = Config(
            connect_timeout=api_timeout_seconds,
            read_timeout=api_timeout_seconds,
            retries={"max_attempts": 2, "mode": "standard"},
        )

    def client(self, service_name: str, *, region_name: Optional[str] = None) -> Any:
        return self._session.client(service_name, region_name=region_name or "us-east-1", config=self._cfg)


class Boto3SessionFactory:
    """Production AWS STS AssumeRole factory using the worker's own IAM role."""

    def __init__(self, sts_region: str = "af-south-1"):
        self._sts_region = sts_region

    def assume_role(
        self,
        *,
        role_arn: str,
        external_id: str,
        session_name: str,
        duration_seconds: int,
        api_timeout_seconds: int,
    ) -> AwsClients:
        import boto3
        from botocore.config import Config

        cfg = Config(
            connect_timeout=api_timeout_seconds,
            read_timeout=api_timeout_seconds,
            retries={"max_attempts": 2, "mode": "standard"},
        )
        sts = boto3.client("sts", region_name=self._sts_region, config=cfg)
        resp = sts.assume_role(
            RoleArn=role_arn,
            RoleSessionName=session_name,
            ExternalId=external_id,
            DurationSeconds=duration_seconds,
        )
        return _Boto3Clients(resp["Credentials"], api_timeout_seconds)


def _safe_str(value: Any, max_len: int = 80) -> str:
    raw = str(value or "").strip()
    cleaned = "".join(ch for ch in raw if not contracts.contains_control_chars(ch))
    cleaned = cleaned.replace("cw-seal-v1:", "redacted:").replace("-----BEGIN", "redacted")
    return cleaned[:max_len]


def _aws_error_code(exc: Exception) -> str:
    resp = getattr(exc, "response", None)
    if isinstance(resp, dict):
        code = (resp.get("Error") or {}).get("Code")
        if isinstance(code, str) and code:
            return _safe_str(code, 64) or type(exc).__name__[:64]
    return _safe_str(type(exc).__name__, 64) or "AwsError"


def _is_access_denied(exc: Exception) -> bool:
    return _aws_error_code(exc) in {
        "AccessDenied", "AccessDeniedException", "UnauthorizedOperation",
        "Client.UnauthorizedOperation", "AuthFailure",
    }


def _is_throttled(exc: Exception) -> bool:
    return _aws_error_code(exc) in {
        "Throttling", "ThrottlingException", "RequestLimitExceeded",
        "TooManyRequestsException", "SlowDown",
    }


def _mask_iam_user(username: str) -> str:
    raw = (username or "").strip()
    if "@" in raw:
        digest = hashlib.sha256(raw.lower().encode("utf-8")).hexdigest()[:10]
        return f"redacted-email-{digest}"
    return _safe_str(raw, 64) or "unknown"


def _make_check(
    check_key: str,
    *,
    title: str,
    status: contracts.CheckStatus,
    reason_code: str,
    summary: str,
    resources_evaluated: int,
    resources_failing: int,
    evidence: Dict[str, Any],
    remediation_hint: str,
    observed_at: datetime,
) -> contracts.CheckResultInput:
    severity = contracts.CHECK_CATALOG[check_key]["severity"]
    return contracts.CheckResultInput(
        check_key=check_key,
        title=title,
        severity=severity,
        status=status,
        reason_code=reason_code,
        summary=summary[:400],
        resources_evaluated=resources_evaluated,
        resources_failing=resources_failing,
        evidence=evidence,
        remediation_hint=remediation_hint[:600],
        observed_at=observed_at,
    )


def _not_evaluated(
    check_key: str,
    *,
    title: str,
    exc: Exception,
    remediation_hint: str,
    observed_at: datetime,
) -> contracts.CheckResultInput:
    if _is_access_denied(exc):
        reason, msg = "permission_denied", "IAM role lacks read-only permission required for this check."
    elif _is_throttled(exc):
        reason, msg = "api_throttled", "AWS throttled this read-only API call; check was not evaluated."
    else:
        reason, msg = "api_error", f"AWS API call failed ({_aws_error_code(exc)}); check was not evaluated."
    return _make_check(
        check_key,
        title=title,
        status="not_evaluated",
        reason_code=reason,
        summary=msg,
        resources_evaluated=0,
        resources_failing=0,
        evidence={"error_code": _aws_error_code(exc)[:64]},
        remediation_hint=remediation_hint,
        observed_at=observed_at,
    )


def _paginate(
    fn: Callable[..., Dict[str, Any]],
    *,
    items_key: str,
    token_param: str,
    next_token_key: str,
    cap: int,
    max_pages: int = 20,
    extra_kwargs: Optional[Dict[str, Any]] = None,
) -> Tuple[List[Dict[str, Any]], bool]:
    """Bounded paginator returning `(items, truncated)`."""
    out: List[Dict[str, Any]] = []
    kwargs: Dict[str, Any] = dict(extra_kwargs or {})
    truncated = False
    for _ in range(max_pages):
        resp = fn(**kwargs) or {}
        batch = resp.get(items_key) or []
        for item in batch:
            if len(out) >= cap:
                truncated = True
                return out, truncated
            out.append(item)
        nxt = resp.get(next_token_key)
        if not nxt:
            return out, False
        kwargs[token_param] = nxt
    return out, True


# ── Individual check evaluators ────────────────────────────────────────────
def _check_iam_summary(iam: Any, now: datetime) -> List[contracts.CheckResultInput]:
    t_mfa = "AWS root account MFA enabled"
    h_mfa = "Enable hardware or virtual MFA on the AWS account root user and lock root credentials away."
    t_keys = "AWS root account has no active access keys"
    h_keys = "Delete all AWS root access keys and use scoped IAM roles for programmatic access."
    try:
        summary = (iam.get_account_summary() or {}).get("SummaryMap") or {}
    except Exception as exc:
        return [
            _not_evaluated("aws.iam.root_mfa_enabled", title=t_mfa, exc=exc, remediation_hint=h_mfa, observed_at=now),
            _not_evaluated("aws.iam.root_no_access_keys", title=t_keys, exc=exc, remediation_hint=h_keys, observed_at=now),
        ]

    mfa_val = summary.get("AccountMFAEnabled")
    if mfa_val is None:
        c_mfa = _make_check(
            "aws.iam.root_mfa_enabled", title=t_mfa, status="not_evaluated", reason_code="missing_metric",
            summary="AccountMFAEnabled was absent from IAM account summary.",
            resources_evaluated=0, resources_failing=0, evidence={}, remediation_hint=h_mfa, observed_at=now,
        )
    else:
        ok = int(mfa_val) >= 1
        c_mfa = _make_check(
            "aws.iam.root_mfa_enabled", title=t_mfa,
            status="pass" if ok else "fail",
            reason_code="root_mfa_enabled" if ok else "root_mfa_disabled",
            summary="Root account MFA is enabled." if ok else "Root account does not have MFA enabled.",
            resources_evaluated=1, resources_failing=0 if ok else 1,
            evidence={"account_mfa_enabled": ok}, remediation_hint=h_mfa, observed_at=now,
        )

    keys_val = summary.get("AccountAccessKeysPresent")
    if keys_val is None:
        c_keys = _make_check(
            "aws.iam.root_no_access_keys", title=t_keys, status="not_evaluated", reason_code="missing_metric",
            summary="AccountAccessKeysPresent was absent from IAM account summary.",
            resources_evaluated=0, resources_failing=0, evidence={}, remediation_hint=h_keys, observed_at=now,
        )
    else:
        count = int(keys_val)
        ok = count == 0
        c_keys = _make_check(
            "aws.iam.root_no_access_keys", title=t_keys,
            status="pass" if ok else "fail",
            reason_code="no_root_access_keys" if ok else "root_access_keys_present",
            summary="No root access keys are present." if ok else f"Root account has {count} active access key(s).",
            resources_evaluated=1, resources_failing=0 if ok else 1,
            evidence={"root_access_keys_present": count}, remediation_hint=h_keys, observed_at=now,
        )
    return [c_mfa, c_keys]


def _check_iam_console_mfa(iam: Any, now: datetime, sleep_fn: Callable[[float], None] = time.sleep) -> contracts.CheckResultInput:
    key = "aws.iam.console_users_mfa"
    title = "MFA enabled for all AWS IAM console users"
    hint = "Require MFA on every IAM user with console password access or migrate staff to IAM Identity Center (SSO)."
    try:
        for attempt in range(CREDENTIAL_REPORT_POLL_ATTEMPTS):
            gen = iam.generate_credential_report() or {}
            if gen.get("State") == "COMPLETE":
                break
            if attempt < CREDENTIAL_REPORT_POLL_ATTEMPTS - 1:
                sleep_fn(CREDENTIAL_REPORT_POLL_SLEEP_SECONDS)
        rep = iam.get_credential_report() or {}
        content = rep.get("Content")
        if isinstance(content, bytes):
            text = content.decode("utf-8", errors="replace")
        elif isinstance(content, str):
            text = content
        else:
            raise ValueError("Empty credential report")
    except Exception as exc:
        return _not_evaluated(key, title=title, exc=exc, remediation_hint=hint, observed_at=now)

    reader = csv.DictReader(io.StringIO(text))
    console_users = 0
    without_mfa: List[str] = []
    truncated = False
    for idx, row in enumerate(reader):
        if idx >= MAX_IAM_ROWS:
            truncated = True
            break
        user = (row.get("user") or "").strip()
        if user == "<root_account>":
            continue
        if (row.get("password_enabled") or "").strip().lower() == "true":
            console_users += 1
            if (row.get("mfa_active") or "").strip().lower() != "true":
                without_mfa.append(_mask_iam_user(user))

    if console_users == 0 and not truncated:
        return _make_check(
            key, title=title, status="not_applicable", reason_code="no_console_users",
            summary="No IAM users with console passwords were found.",
            resources_evaluated=0, resources_failing=0,
            evidence={"console_users": 0}, remediation_hint=hint, observed_at=now,
        )
    if without_mfa:
        return _make_check(
            key, title=title, status="fail", reason_code="console_users_without_mfa",
            summary=f"{len(without_mfa)} of {console_users} IAM console user(s) do not have MFA enabled.",
            resources_evaluated=console_users, resources_failing=len(without_mfa),
            evidence={
                "console_users": console_users,
                "users_without_mfa_count": len(without_mfa),
                "users_without_mfa_sample": without_mfa[: contracts.MAX_EVIDENCE_ITEMS],
                "truncated": truncated,
            },
            remediation_hint=hint, observed_at=now,
        )
    if truncated:
        return _make_check(
            key, title=title, status="not_evaluated", reason_code="resource_cap_reached",
            summary=f"Credential report exceeded the {MAX_IAM_ROWS}-row cap; not all console users were evaluated.",
            resources_evaluated=console_users, resources_failing=0,
            evidence={"console_users_evaluated": console_users, "truncated": True},
            remediation_hint=hint, observed_at=now,
        )
    return _make_check(
        key, title=title, status="pass", reason_code="all_console_users_mfa",
        summary=f"All {console_users} IAM console user(s) have MFA enabled.",
        resources_evaluated=console_users, resources_failing=0,
        evidence={"console_users": console_users, "users_without_mfa_count": 0},
        remediation_hint=hint, observed_at=now,
    )


def _check_iam_password_policy(iam: Any, now: datetime) -> contracts.CheckResultInput:
    key = "aws.iam.password_policy"
    title = "Strong AWS IAM account password policy"
    hint = "Set an IAM password policy requiring at least 12 characters, 3+ character classes, and reuse prevention (>=5)."
    try:
        policy = (iam.get_account_password_policy() or {}).get("PasswordPolicy") or {}
    except Exception as exc:
        if _aws_error_code(exc) == "NoSuchEntity":
            return _make_check(
                key, title=title, status="fail", reason_code="no_password_policy",
                summary="No custom IAM account password policy is configured.",
                resources_evaluated=1, resources_failing=1,
                evidence={"policy_configured": False}, remediation_hint=hint, observed_at=now,
            )
        return _not_evaluated(key, title=title, exc=exc, remediation_hint=hint, observed_at=now)

    min_len = int(policy.get("MinimumPasswordLength") or 0)
    classes = sum(bool(policy.get(f)) for f in (
        "RequireUppercaseCharacters", "RequireLowercaseCharacters", "RequireNumbers", "RequireSymbols"
    ))
    reuse = int(policy.get("PasswordReusePrevention") or 0)
    gaps: List[str] = []
    if min_len < 12:
        gaps.append("min_length_below_12")
    if classes < 3:
        gaps.append("character_classes_below_3")
    if reuse < 5:
        gaps.append("reuse_prevention_below_5")
    ok = not gaps
    return _make_check(
        key, title=title,
        status="pass" if ok else "fail",
        reason_code="password_policy_strong" if ok else "password_policy_weak",
        summary="IAM password policy meets baseline length, complexity, and reuse controls."
        if ok else f"IAM password policy has gaps: {', '.join(gaps)}.",
        resources_evaluated=1, resources_failing=0 if ok else 1,
        evidence={"min_length": min_len, "character_classes": classes, "reuse_prevention": reuse, "gaps": gaps},
        remediation_hint=hint, observed_at=now,
    )


def _check_s3_account_pab(clients: AwsClients, account_id: str, now: datetime) -> contracts.CheckResultInput:
    key = "aws.s3.account_public_access_block"
    title = "AWS account-level S3 Block Public Access enabled"
    hint = "Enable all four settings under S3 Block Public Access at the AWS account level."
    s3control = clients.client("s3control", region_name="us-east-1")
    try:
        cfg = (s3control.get_public_access_block(AccountId=account_id) or {}).get("PublicAccessBlockConfiguration") or {}
    except Exception as exc:
        if _aws_error_code(exc) == "NoSuchPublicAccessBlockConfiguration":
            return _make_check(
                key, title=title, status="fail", reason_code="account_pab_missing",
                summary="Account-level S3 Block Public Access is not configured.",
                resources_evaluated=1, resources_failing=1,
                evidence={"configured": False}, remediation_hint=hint, observed_at=now,
            )
        return _not_evaluated(key, title=title, exc=exc, remediation_hint=hint, observed_at=now)

    flags = {
        "block_public_acls": bool(cfg.get("BlockPublicAcls")),
        "ignore_public_acls": bool(cfg.get("IgnorePublicAcls")),
        "block_public_policy": bool(cfg.get("BlockPublicPolicy")),
        "restrict_public_buckets": bool(cfg.get("RestrictPublicBuckets")),
    }
    ok = all(flags.values())
    return _make_check(
        key, title=title,
        status="pass" if ok else "fail",
        reason_code="account_pab_enabled" if ok else "account_pab_partial",
        summary="All four account-level S3 Block Public Access settings are enabled."
        if ok else "One or more account-level S3 Block Public Access settings are disabled.",
        resources_evaluated=1, resources_failing=0 if ok else 1,
        evidence=flags, remediation_hint=hint, observed_at=now,
    )


def _check_s3_buckets(clients: AwsClients, now: datetime) -> List[contracts.CheckResultInput]:
    pub_key = "aws.s3.buckets_no_public_access"
    pub_title = "No publicly accessible S3 buckets"
    pub_hint = "Enable all four S3 Block Public Access settings and remove public bucket policies/ACLs."
    enc_key = "aws.s3.buckets_encrypted_at_rest"
    enc_title = "S3 buckets enforce default encryption at rest"
    enc_hint = "Configure default SSE-S3 or SSE-KMS encryption on every S3 bucket."

    s3 = clients.client("s3", region_name="us-east-1")
    try:
        resp = s3.list_buckets() or {}
        all_buckets = [b["Name"] for b in (resp.get("Buckets") or []) if isinstance(b, dict) and b.get("Name")]
    except Exception as exc:
        return [
            _not_evaluated(pub_key, title=pub_title, exc=exc, remediation_hint=pub_hint, observed_at=now),
            _not_evaluated(enc_key, title=enc_title, exc=exc, remediation_hint=enc_hint, observed_at=now),
        ]

    if not all_buckets:
        return [
            _make_check(pub_key, title=pub_title, status="not_applicable", reason_code="no_s3_buckets",
                        summary="No S3 buckets were found in this AWS account.", resources_evaluated=0,
                        resources_failing=0, evidence={"buckets": 0}, remediation_hint=pub_hint, observed_at=now),
            _make_check(enc_key, title=enc_title, status="not_applicable", reason_code="no_s3_buckets",
                        summary="No S3 buckets were found in this AWS account.", resources_evaluated=0,
                        resources_failing=0, evidence={"buckets": 0}, remediation_hint=enc_hint, observed_at=now),
        ]

    truncated = len(all_buckets) > MAX_BUCKETS
    buckets = all_buckets[:MAX_BUCKETS]

    public_fail: List[str] = []
    public_unverified = 0
    enc_fail: List[str] = []
    enc_unverified = 0

    for name in buckets:
        # Public access check
        pab_full = False
        pab_err = False
        try:
            pab = (s3.get_public_access_block(Bucket=name) or {}).get("PublicAccessBlockConfiguration") or {}
            pab_full = all(bool(pab.get(k)) for k in (
                "BlockPublicAcls", "IgnorePublicAcls", "BlockPublicPolicy", "RestrictPublicBuckets"
            ))
        except Exception as exc:
            if _aws_error_code(exc) != "NoSuchPublicAccessBlockConfiguration":
                pab_err = True

        policy_public = False
        pol_err = False
        try:
            st = (s3.get_bucket_policy_status(Bucket=name) or {}).get("PolicyStatus") or {}
            policy_public = bool(st.get("IsPublic"))
        except Exception as exc:
            if _aws_error_code(exc) != "NoSuchBucketPolicy":
                pol_err = True

        if policy_public or (not pab_full and not pab_err):
            public_fail.append(_safe_str(name, 64))
        elif pab_err or pol_err:
            public_unverified += 1

        # Encryption check
        try:
            enc = (s3.get_bucket_encryption(Bucket=name) or {}).get("ServerSideEncryptionConfiguration") or {}
            rules = enc.get("Rules") or []
            if not rules:
                enc_fail.append(_safe_str(name, 64))
        except Exception as exc:
            if _aws_error_code(exc) == "ServerSideEncryptionConfigurationNotFoundError":
                enc_fail.append(_safe_str(name, 64))
            else:
                enc_unverified += 1

    evaluated = len(buckets)
    if public_fail:
        c_pub = _make_check(
            pub_key, title=pub_title, status="fail", reason_code="buckets_without_full_public_block",
            summary=f"{len(public_fail)} of {evaluated} S3 bucket(s) lack full public access blocks or have a public policy.",
            resources_evaluated=evaluated, resources_failing=len(public_fail),
            evidence={"buckets_evaluated": evaluated, "failing_buckets": public_fail[: contracts.MAX_EVIDENCE_ITEMS],
                      "unverified_count": public_unverified, "truncated": truncated},
            remediation_hint=pub_hint, observed_at=now,
        )
    elif public_unverified or truncated:
        c_pub = _make_check(
            pub_key, title=pub_title, status="not_evaluated",
            reason_code="resource_cap_reached" if truncated else "partial_permission_denied",
            summary="Some S3 buckets could not be verified for public access blocks.",
            resources_evaluated=evaluated, resources_failing=0,
            evidence={"buckets_evaluated": evaluated, "unverified_count": public_unverified, "truncated": truncated},
            remediation_hint=pub_hint, observed_at=now,
        )
    else:
        c_pub = _make_check(
            pub_key, title=pub_title, status="pass", reason_code="all_buckets_private",
            summary=f"All {evaluated} S3 bucket(s) enforce full S3 Block Public Access.",
            resources_evaluated=evaluated, resources_failing=0,
            evidence={"buckets_evaluated": evaluated, "failing_count": 0},
            remediation_hint=pub_hint, observed_at=now,
        )

    if enc_fail:
        c_enc = _make_check(
            enc_key, title=enc_title, status="fail", reason_code="buckets_unencrypted",
            summary=f"{len(enc_fail)} of {evaluated} S3 bucket(s) have no default encryption configuration.",
            resources_evaluated=evaluated, resources_failing=len(enc_fail),
            evidence={"buckets_evaluated": evaluated, "failing_buckets": enc_fail[: contracts.MAX_EVIDENCE_ITEMS],
                      "unverified_count": enc_unverified, "truncated": truncated},
            remediation_hint=enc_hint, observed_at=now,
        )
    elif enc_unverified or truncated:
        c_enc = _make_check(
            enc_key, title=enc_title, status="not_evaluated",
            reason_code="resource_cap_reached" if truncated else "partial_permission_denied",
            summary="Some S3 buckets could not be verified for default encryption.",
            resources_evaluated=evaluated, resources_failing=0,
            evidence={"buckets_evaluated": evaluated, "unverified_count": enc_unverified, "truncated": truncated},
            remediation_hint=enc_hint, observed_at=now,
        )
    else:
        c_enc = _make_check(
            enc_key, title=enc_title, status="pass", reason_code="all_buckets_encrypted",
            summary=f"All {evaluated} S3 bucket(s) have default encryption at rest enabled.",
            resources_evaluated=evaluated, resources_failing=0,
            evidence={"buckets_evaluated": evaluated, "failing_count": 0},
            remediation_hint=enc_hint, observed_at=now,
        )
    return [c_pub, c_enc]


def _check_rds(clients: AwsClients, regions: Sequence[str], now: datetime) -> List[contracts.CheckResultInput]:
    pub_key = "aws.rds.not_publicly_accessible"
    pub_title = "RDS databases are not publicly accessible"
    pub_hint = "Disable PubliclyAccessible on RDS instances and place databases in private VPC subnets."
    enc_key = "aws.rds.encrypted_and_backed_up"
    enc_title = "RDS databases enforce encryption at rest and 7+ day backups"
    enc_hint = "Enable StorageEncrypted and set BackupRetentionPeriod to at least 7 days on every RDS instance."

    total = 0
    pub_fail: List[str] = []
    enc_fail: List[str] = []
    region_errors: List[str] = []
    truncated = False

    for region in regions:
        rds = clients.client("rds", region_name=region)
        try:
            instances, cut = _paginate(
                rds.describe_db_instances,
                items_key="DBInstances",
                token_param="Marker",
                next_token_key="Marker",
                cap=MAX_RDS_PER_REGION,
            )
            truncated = truncated or cut
        except Exception as exc:
            region_errors.append(f"{region}:{_aws_error_code(exc)}")
            continue
        for db in instances:
            total += 1
            ident = _safe_str(f"{region}/{db.get('DBInstanceIdentifier', 'unknown')}", 80)
            if bool(db.get("PubliclyAccessible")):
                pub_fail.append(ident)
            encrypted = bool(db.get("StorageEncrypted"))
            retention = int(db.get("BackupRetentionPeriod") or 0)
            if not encrypted or retention < 7:
                enc_fail.append(ident)

    if total == 0 and not region_errors and not truncated:
        return [
            _make_check(pub_key, title=pub_title, status="not_applicable", reason_code="no_rds_instances",
                        summary="No RDS instances were found in the selected regions.", resources_evaluated=0,
                        resources_failing=0, evidence={"regions": list(regions)}, remediation_hint=pub_hint, observed_at=now),
            _make_check(enc_key, title=enc_title, status="not_applicable", reason_code="no_rds_instances",
                        summary="No RDS instances were found in the selected regions.", resources_evaluated=0,
                        resources_failing=0, evidence={"regions": list(regions)}, remediation_hint=enc_hint, observed_at=now),
        ]

    def _finalize(key: str, title: str, hint: str, fail_list: List[str], fail_code: str, pass_code: str, pass_msg: str):
        if fail_list:
            return _make_check(
                key, title=title, status="fail", reason_code=fail_code,
                summary=f"{len(fail_list)} of {total} RDS instance(s) failed this check.",
                resources_evaluated=total, resources_failing=len(fail_list),
                evidence={"instances_evaluated": total, "failing_instances": fail_list[: contracts.MAX_EVIDENCE_ITEMS],
                          "region_errors": region_errors[:10], "truncated": truncated},
                remediation_hint=hint, observed_at=now,
            )
        if region_errors or truncated:
            return _make_check(
                key, title=title, status="not_evaluated",
                reason_code="resource_cap_reached" if truncated else "regional_api_error",
                summary="One or more selected regions could not be fully evaluated for RDS.",
                resources_evaluated=total, resources_failing=0,
                evidence={"instances_evaluated": total, "region_errors": region_errors[:10], "truncated": truncated},
                remediation_hint=hint, observed_at=now,
            )
        return _make_check(
            key, title=title, status="pass", reason_code=pass_code, summary=pass_msg,
            resources_evaluated=total, resources_failing=0,
            evidence={"instances_evaluated": total, "regions": list(regions)},
            remediation_hint=hint, observed_at=now,
        )

    return [
        _finalize(pub_key, pub_title, pub_hint, pub_fail, "public_rds_instances", "all_rds_private",
                  f"All {total} RDS instance(s) in selected regions are private."),
        _finalize(enc_key, enc_title, enc_hint, enc_fail, "rds_encryption_or_backup_gap", "all_rds_encrypted_backed_up",
                  f"All {total} RDS instance(s) have encryption at rest and >=7 days backup retention."),
    ]


def _rule_exposes_sensitive_port(perm: Dict[str, Any]) -> bool:
    cidrs_v4 = [r.get("CidrIp") for r in (perm.get("IpRanges") or []) if isinstance(r, dict)]
    cidrs_v6 = [r.get("CidrIpv6") for r in (perm.get("Ipv6Ranges") or []) if isinstance(r, dict)]
    if OPEN_CIDR_V4 not in cidrs_v4 and OPEN_CIDR_V6 not in cidrs_v6:
        return False
    proto = str(perm.get("IpProtocol") or "").lower()
    if proto in ("-1", "all"):
        return True
    if proto not in ("tcp", "udp", "6", "17"):
        return False
    from_p = perm.get("FromPort")
    to_p = perm.get("ToPort")
    if from_p is None or to_p is None:
        return True
    try:
        lo, hi = int(from_p), int(to_p)
    except (TypeError, ValueError):
        return True
    return any(lo <= port <= hi for port in SENSITIVE_ADMIN_PORTS)


def _check_ec2_security_groups(clients: AwsClients, regions: Sequence[str], now: datetime) -> contracts.CheckResultInput:
    key = "aws.ec2.sg_no_open_admin_ports"
    title = "No EC2 security groups expose admin or database ports to the internet"
    hint = "Restrict inbound rules on SSH (22), RDP (3389), and database ports (3306, 5432, 1433, 6379, 27017) away from 0.0.0.0/0 and ::/0."

    total = 0
    failing: List[str] = []
    region_errors: List[str] = []
    truncated = False

    for region in regions:
        ec2 = clients.client("ec2", region_name=region)
        try:
            groups, cut = _paginate(
                ec2.describe_security_groups,
                items_key="SecurityGroups",
                token_param="NextToken",
                next_token_key="NextToken",
                cap=MAX_SG_PER_REGION,
            )
            truncated = truncated or cut
        except Exception as exc:
            region_errors.append(f"{region}:{_aws_error_code(exc)}")
            continue
        for sg in groups:
            total += 1
            if any(_rule_exposes_sensitive_port(p) for p in (sg.get("IpPermissions") or [])):
                failing.append(_safe_str(f"{region}/{sg.get('GroupId', 'unknown')}", 80))

    if total == 0 and not region_errors and not truncated:
        return _make_check(
            key, title=title, status="not_applicable", reason_code="no_security_groups",
            summary="No EC2 security groups were found in the selected regions.",
            resources_evaluated=0, resources_failing=0, evidence={"regions": list(regions)},
            remediation_hint=hint, observed_at=now,
        )
    if failing:
        return _make_check(
            key, title=title, status="fail", reason_code="open_admin_ports_detected",
            summary=f"{len(failing)} of {total} security group(s) allow unrestricted internet ingress on admin or database ports.",
            resources_evaluated=total, resources_failing=len(failing),
            evidence={"groups_evaluated": total, "failing_groups": failing[: contracts.MAX_EVIDENCE_ITEMS],
                      "region_errors": region_errors[:10], "truncated": truncated},
            remediation_hint=hint, observed_at=now,
        )
    if region_errors or truncated:
        return _make_check(
            key, title=title, status="not_evaluated",
            reason_code="resource_cap_reached" if truncated else "regional_api_error",
            summary="One or more selected regions could not be fully evaluated for EC2 security groups.",
            resources_evaluated=total, resources_failing=0,
            evidence={"groups_evaluated": total, "region_errors": region_errors[:10], "truncated": truncated},
            remediation_hint=hint, observed_at=now,
        )
    return _make_check(
        key, title=title, status="pass", reason_code="no_open_admin_ports",
        summary=f"All {total} EC2 security group(s) restrict admin and database ports from 0.0.0.0/0 and ::/0.",
        resources_evaluated=total, resources_failing=0,
        evidence={"groups_evaluated": total, "regions": list(regions)},
        remediation_hint=hint, observed_at=now,
    )


def _check_cloudtrail(clients: AwsClients, regions: Sequence[str], now: datetime) -> contracts.CheckResultInput:
    key = "aws.cloudtrail.multi_region_logging"
    title = "Multi-region AWS CloudTrail logging is active"
    hint = "Create and start at least one multi-region CloudTrail trail delivering management events to a locked S3 bucket."

    seen_arns = set()
    trails: List[Tuple[str, Dict[str, Any]]] = []
    region_errors: List[str] = []

    for region in regions:
        ct = clients.client("cloudtrail", region_name=region)
        try:
            resp = ct.describe_trails(includeShadowTrails=True) or {}
        except Exception as exc:
            region_errors.append(f"{region}:{_aws_error_code(exc)}")
            continue
        for trail in (resp.get("trailList") or [])[:MAX_TRAILS_PER_REGION]:
            arn = trail.get("TrailARN")
            if arn and arn not in seen_arns:
                seen_arns.add(arn)
                raw_home = str(trail.get("HomeRegion") or "").strip().lower()
                home = raw_home if raw_home in contracts.AWS_ALLOWED_REGIONS else region
                trails.append((home, trail))

    active_multi: List[str] = []
    status_errors = 0
    for home_region, trail in trails:
        if not bool(trail.get("IsMultiRegionTrail")):
            continue
        arn = trail["TrailARN"]
        try:
            st = clients.client("cloudtrail", region_name=home_region).get_trail_status(Name=arn) or {}
            if bool(st.get("IsLogging")):
                active_multi.append(_safe_str(trail.get("Name") or arn, 64))
        except Exception:
            status_errors += 1

    if active_multi:
        return _make_check(
            key, title=title, status="pass", reason_code="multi_region_trail_logging",
            summary=f"{len(active_multi)} active multi-region CloudTrail trail(s) are logging.",
            resources_evaluated=max(1, len(trails)), resources_failing=0,
            evidence={"trails_found": len(trails), "active_multi_region_trails": active_multi[:10]},
            remediation_hint=hint, observed_at=now,
        )
    if region_errors or status_errors:
        return _make_check(
            key, title=title, status="not_evaluated", reason_code="cloudtrail_api_error",
            summary="CloudTrail status could not be verified across all selected regions.",
            resources_evaluated=len(trails), resources_failing=0,
            evidence={"trails_found": len(trails), "region_errors": region_errors[:10], "status_errors": status_errors},
            remediation_hint=hint, observed_at=now,
        )
    return _make_check(
        key, title=title, status="fail", reason_code="no_active_multi_region_trail",
        summary="No active multi-region CloudTrail trail was found.",
        resources_evaluated=max(1, len(trails)), resources_failing=1,
        evidence={"trails_found": len(trails), "active_multi_region_trails": []},
        remediation_hint=hint, observed_at=now,
    )


# ── Main AWS job entry point ───────────────────────────────────────────────
def collect_aws(
    job: contracts.PostureJob,
    *,
    session_factory: Optional[AwsSessionFactory] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> contracts.RunCompletionPayload:
    if job.provider != "aws":
        raise CollectorError("invalid_provider", "AWS collector received a non-AWS job.", permanent=True)
    if not job.external_id or not job.external_id.startswith("cw-ext-"):
        raise CollectorError("missing_external_id", "AWS job is missing its required ExternalId.", permanent=True)
    cfg = job.config or {}
    try:
        expected_account, role_arn = contracts.parse_aws_role_arn(str(cfg.get("role_arn") or ""))
        cfg_account = str(cfg.get("account_id") or "").strip()
        if cfg_account and cfg_account != expected_account:
            raise ValueError("Configured AWS account_id does not match role_arn.")
        raw_regions = cfg.get("regions")
        if not isinstance(raw_regions, list):
            raise ValueError("AWS regions must be a non-empty list.")
        regions = contracts.validate_aws_regions(raw_regions)
    except ValueError as exc:
        raise CollectorError("invalid_config", str(exc), permanent=True) from exc

    factory = session_factory or Boto3SessionFactory()
    session_name = f"cyphward-posture-{job.run_id[:8]}"
    try:
        clients = factory.assume_role(
            role_arn=role_arn,
            external_id=job.external_id,
            session_name=session_name,
            duration_seconds=ASSUME_ROLE_DURATION_SECONDS,
            api_timeout_seconds=job.limits.api_timeout_seconds,
        )
    except Exception as exc:
        if _is_throttled(exc):
            raise CollectorError("aws_throttled", "AWS STS throttled AssumeRole; will retry.", permanent=False) from exc
        if _is_access_denied(exc) or _aws_error_code(exc) in {"InvalidClientTokenId", "MalformedPolicyDocument"}:
            raise CollectorError(
                "assume_role_denied",
                "Could not assume the configured AWS IAM role. Verify the Trust Policy, Collector Principal, and ExternalId.",
                permanent=True,
            ) from exc
        raise CollectorError("assume_role_failed", f"AWS STS AssumeRole failed ({_aws_error_code(exc)}).", permanent=False) from exc

    # Verify caller identity matches configured 12-digit AWS account before any check runs.
    try:
        ident = clients.client("sts", region_name=regions[0]).get_caller_identity() or {}
        verified_account = str(ident.get("Account") or "").strip()
    except Exception as exc:
        raise CollectorError("caller_identity_failed", f"STS GetCallerIdentity failed ({_aws_error_code(exc)}).", permanent=False) from exc
    if verified_account != expected_account:
        raise CollectorError("account_mismatch", "Assumed AWS role resolved to a different AWS account ID.", permanent=True)

    if job.kind == "test":
        # Lightweight read-only probe confirming at least basic IAM metadata read works.
        try:
            clients.client("iam", region_name="us-east-1").get_account_summary()
        except Exception as exc:
            if _is_access_denied(exc):
                raise CollectorError(
                    "missing_read_permissions",
                    "Assumed AWS role succeeded, but IAM read-only policy permissions are missing (iam:GetAccountSummary denied).",
                    permanent=True,
                ) from exc
            if _is_throttled(exc):
                raise CollectorError("aws_throttled", "AWS throttled verification probe; will retry.", permanent=False) from exc
            raise CollectorError("verification_failed", f"AWS verification probe failed ({_aws_error_code(exc)}).", permanent=False) from exc
        return contracts.RunCompletionPayload(verified_account_id=verified_account, checks=[])

    now = datetime.now(timezone.utc)
    iam = clients.client("iam", region_name="us-east-1")
    checks: List[contracts.CheckResultInput] = []
    checks.extend(_check_iam_summary(iam, now))
    checks.append(_check_iam_console_mfa(iam, now, sleep_fn=sleep_fn))
    checks.append(_check_iam_password_policy(iam, now))
    checks.append(_check_s3_account_pab(clients, verified_account, now))
    checks.extend(_check_s3_buckets(clients, now))
    checks.extend(_check_rds(clients, regions, now))
    checks.append(_check_ec2_security_groups(clients, regions, now))
    checks.append(_check_cloudtrail(clients, regions, now))
    return contracts.RunCompletionPayload(verified_account_id=verified_account, checks=checks)
