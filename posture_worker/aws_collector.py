"""AWS Read-Only Posture Collector (11 controls via cross-account AssumeRole + ExternalId).

Security invariants:
- Strictly uses regional STS AssumeRole with the server-minted ExternalId and a
  15-minute session duration (DurationSeconds=900). Never accepts or stores
  static AWS keys, and refuses self-assumption if collector_account_id is set.
- Verifies `sts:GetCallerIdentity` (via regional `us-east-1` STS so opt-in
  regions never break verification) matches the configured 12-digit account ID
  before running any checks.
- Calls ONLY metadata-only read APIs listed in `contracts.AWS_MINIMAL_IAM_ACTIONS`
  (zero write APIs, zero s3:GetObject, zero secretsmanager/SSM value reads).
- Bounded pagination & resource caps: if any cap is hit without observing a
  failure, returns `not_evaluated` (`resource_cap_reached`) rather than a false
  `pass`. Permission-denied or API throttling returns `not_evaluated`.
- Zero PII in evidence: all IAM console usernames are unconditionally hashed
  before entering evidence payloads.
- Cooperative cancellation via `threading.Event` so lease loss or run timeout
  stops querying customer AWS accounts promptly.
"""
import csv
import hashlib
import io
import ipaddress
import threading
import time
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional, Protocol, Sequence, Tuple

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


class RunCancelled(Exception):
    """Raised when the worker cancels an in-flight AWS collection (lease lost or timeout)."""


def _check_cancelled(cancel_event: Optional[threading.Event]) -> None:
    if cancel_event is not None and cancel_event.is_set():
        raise RunCancelled("AWS posture collection cancelled.")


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
        reg = region_name or "us-east-1"
        kwargs: Dict[str, Any] = {"region_name": reg, "config": self._cfg}
        if service_name == "sts":
            kwargs["endpoint_url"] = f"https://sts.{reg}.amazonaws.com"
        return self._session.client(service_name, **kwargs)


class Boto3SessionFactory:
    """Production AWS STS AssumeRole factory using the worker's own IAM role."""

    def __init__(self, sts_region: str = "af-south-1"):
        if sts_region not in contracts.AWS_ALLOWED_REGIONS:
            raise ValueError(f"Unsupported STS region '{sts_region}'.")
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
        # Pin regional STS endpoint so v2 tokens work across opt-in regions (e.g. af-south-1).
        sts = boto3.client(
            "sts",
            region_name=self._sts_region,
            endpoint_url=f"https://sts.{self._sts_region}.amazonaws.com",
            config=cfg,
        )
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


def _safe_int(value: Any) -> Optional[int]:
    if value is None or isinstance(value, bool):
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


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
    """Unconditionally hash IAM usernames so employee names/emails never enter stored evidence."""
    raw = (username or "").strip().lower()
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:10]
    return f"iam-user-{digest}"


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
    cancel_event: Optional[threading.Event] = None,
) -> Tuple[List[Dict[str, Any]], bool]:
    """Bounded paginator returning `(items, truncated)`."""
    out: List[Dict[str, Any]] = []
    kwargs: Dict[str, Any] = dict(extra_kwargs or {})
    for _ in range(max_pages):
        _check_cancelled(cancel_event)
        resp = fn(**kwargs) or {}
        if not isinstance(resp, dict):
            raise ValueError("Unexpected non-object response from AWS API")
        batch = resp.get(items_key) or []
        if not isinstance(batch, list):
            raise ValueError(f"Unexpected non-list {items_key} from AWS API")
        for item in batch:
            if len(out) >= cap:
                return out, True
            if isinstance(item, dict):
                out.append(item)
        nxt = resp.get(next_token_key)
        if not nxt:
            return out, False
        kwargs[token_param] = nxt
    return out, True


# ── Individual check evaluators ────────────────────────────────────────────
def _check_iam_summary(
    iam: Any, now: datetime, cancel_event: Optional[threading.Event] = None
) -> List[contracts.CheckResultInput]:
    _check_cancelled(cancel_event)
    t_mfa = "AWS root account MFA enabled"
    h_mfa = "Enable hardware or virtual MFA on the AWS account root user and lock root credentials away."
    t_keys = "AWS root account has no active access keys"
    h_keys = "Delete all AWS root access keys and use scoped IAM roles for programmatic access."
    try:
        summary = (iam.get_account_summary() or {}).get("SummaryMap") or {}
        if not isinstance(summary, dict):
            raise ValueError("Malformed IAM account summary")
    except RunCancelled:
        raise
    except Exception as exc:
        return [
            _not_evaluated("aws.iam.root_mfa_enabled", title=t_mfa, exc=exc, remediation_hint=h_mfa, observed_at=now),
            _not_evaluated("aws.iam.root_no_access_keys", title=t_keys, exc=exc, remediation_hint=h_keys, observed_at=now),
        ]

    mfa_int = _safe_int(summary.get("AccountMFAEnabled"))
    if mfa_int is None:
        c_mfa = _make_check(
            "aws.iam.root_mfa_enabled", title=t_mfa, status="not_evaluated", reason_code="missing_metric",
            summary="AccountMFAEnabled was absent or malformed in IAM account summary.",
            resources_evaluated=0, resources_failing=0, evidence={}, remediation_hint=h_mfa, observed_at=now,
        )
    else:
        ok = mfa_int >= 1
        c_mfa = _make_check(
            "aws.iam.root_mfa_enabled", title=t_mfa,
            status="pass" if ok else "fail",
            reason_code="root_mfa_enabled" if ok else "root_mfa_disabled",
            summary="Root account MFA is enabled." if ok else "Root account does not have MFA enabled.",
            resources_evaluated=1, resources_failing=0 if ok else 1,
            evidence={"account_mfa_enabled": ok}, remediation_hint=h_mfa, observed_at=now,
        )

    keys_int = _safe_int(summary.get("AccountAccessKeysPresent"))
    if keys_int is None:
        c_keys = _make_check(
            "aws.iam.root_no_access_keys", title=t_keys, status="not_evaluated", reason_code="missing_metric",
            summary="AccountAccessKeysPresent was absent or malformed in IAM account summary.",
            resources_evaluated=0, resources_failing=0, evidence={}, remediation_hint=h_keys, observed_at=now,
        )
    else:
        ok = keys_int == 0
        c_keys = _make_check(
            "aws.iam.root_no_access_keys", title=t_keys,
            status="pass" if ok else "fail",
            reason_code="no_root_access_keys" if ok else "root_access_keys_present",
            summary="No root access keys are present." if ok else f"Root account has {keys_int} active access key(s).",
            resources_evaluated=1, resources_failing=0 if ok else 1,
            evidence={"root_access_keys_present": keys_int}, remediation_hint=h_keys, observed_at=now,
        )
    return [c_mfa, c_keys]


def _check_iam_console_mfa(
    iam: Any,
    now: datetime,
    *,
    sleep_fn: Callable[[float], None] = time.sleep,
    cancel_event: Optional[threading.Event] = None,
) -> contracts.CheckResultInput:
    _check_cancelled(cancel_event)
    key = "aws.iam.console_users_mfa"
    title = "MFA enabled for all AWS IAM console users"
    hint = "Require MFA on every IAM user with console password access or migrate staff to IAM Identity Center (SSO)."
    try:
        for attempt in range(CREDENTIAL_REPORT_POLL_ATTEMPTS):
            _check_cancelled(cancel_event)
            gen = iam.generate_credential_report() or {}
            if isinstance(gen, dict) and gen.get("State") == "COMPLETE":
                break
            if attempt < CREDENTIAL_REPORT_POLL_ATTEMPTS - 1:
                if cancel_event is not None:
                    if cancel_event.wait(CREDENTIAL_REPORT_POLL_SLEEP_SECONDS):
                        raise RunCancelled("AWS posture collection cancelled.")
                else:
                    sleep_fn(CREDENTIAL_REPORT_POLL_SLEEP_SECONDS)
        _check_cancelled(cancel_event)
        rep = iam.get_credential_report() or {}
        content = rep.get("Content") if isinstance(rep, dict) else None
        if isinstance(content, bytes):
            text = content.decode("utf-8", errors="replace")
        elif isinstance(content, str):
            text = content
        else:
            raise ValueError("Empty credential report")
    except RunCancelled:
        raise
    except Exception as exc:
        return _not_evaluated(key, title=title, exc=exc, remediation_hint=hint, observed_at=now)

    reader = csv.DictReader(io.StringIO(text))
    fields = set(reader.fieldnames or ())
    if not {"user", "password_enabled", "mfa_active"}.issubset(fields):
        return _make_check(
            key, title=title, status="not_evaluated", reason_code="malformed_credential_report",
            summary="IAM credential report did not include required columns (user, password_enabled, mfa_active).",
            resources_evaluated=0, resources_failing=0, evidence={}, remediation_hint=hint, observed_at=now,
        )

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
                "users_without_mfa_hashes": without_mfa[: contracts.MAX_EVIDENCE_ITEMS],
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


def _check_iam_password_policy(
    iam: Any, now: datetime, cancel_event: Optional[threading.Event] = None
) -> contracts.CheckResultInput:
    _check_cancelled(cancel_event)
    key = "aws.iam.password_policy"
    title = "Strong AWS IAM account password policy"
    hint = "Set an IAM password policy requiring at least 12 characters, 3+ character classes, and reuse prevention (>=5)."
    try:
        policy = (iam.get_account_password_policy() or {}).get("PasswordPolicy") or {}
        if not isinstance(policy, dict):
            raise ValueError("Malformed password policy")
    except RunCancelled:
        raise
    except Exception as exc:
        if _aws_error_code(exc) == "NoSuchEntity":
            return _make_check(
                key, title=title, status="fail", reason_code="no_password_policy",
                summary="No custom IAM account password policy is configured.",
                resources_evaluated=1, resources_failing=1,
                evidence={"policy_configured": False}, remediation_hint=hint, observed_at=now,
            )
        return _not_evaluated(key, title=title, exc=exc, remediation_hint=hint, observed_at=now)

    min_len = _safe_int(policy.get("MinimumPasswordLength"))
    reuse = _safe_int(policy.get("PasswordReusePrevention"))
    if min_len is None:
        min_len = 0
    if reuse is None:
        reuse = 0
    classes = sum(bool(policy.get(f)) for f in (
        "RequireUppercaseCharacters", "RequireLowercaseCharacters", "RequireNumbers", "RequireSymbols"
    ))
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


def _check_s3_account_pab(
    clients: AwsClients, account_id: str, now: datetime, cancel_event: Optional[threading.Event] = None
) -> contracts.CheckResultInput:
    _check_cancelled(cancel_event)
    key = "aws.s3.account_public_access_block"
    title = "AWS account-level S3 Block Public Access enabled"
    hint = "Enable all four settings under S3 Block Public Access at the AWS account level."
    s3control = clients.client("s3control", region_name="us-east-1")
    try:
        cfg = (s3control.get_public_access_block(AccountId=account_id) or {}).get("PublicAccessBlockConfiguration") or {}
        if not isinstance(cfg, dict):
            raise ValueError("Malformed PublicAccessBlockConfiguration")
    except RunCancelled:
        raise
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


def _has_valid_sse_rule(rules: Any) -> bool:
    if not isinstance(rules, list) or not rules:
        return False
    for rule in rules:
        if not isinstance(rule, dict):
            continue
        default_cfg = rule.get("ApplyServerSideEncryptionByDefault")
        if isinstance(default_cfg, dict) and str(default_cfg.get("SSEAlgorithm") or "").strip():
            return True
    return False


def _check_s3_buckets(
    clients: AwsClients, now: datetime, cancel_event: Optional[threading.Event] = None
) -> List[contracts.CheckResultInput]:
    _check_cancelled(cancel_event)
    pub_key = "aws.s3.buckets_no_public_access"
    pub_title = "No publicly accessible S3 buckets"
    pub_hint = "Enable all four S3 Block Public Access settings and remove public bucket policies/ACLs."
    enc_key = "aws.s3.buckets_encrypted_at_rest"
    enc_title = "S3 buckets enforce default encryption at rest"
    enc_hint = "Configure default SSE-S3 or SSE-KMS encryption on every S3 bucket."

    s3_default = clients.client("s3", region_name="us-east-1")
    buckets: List[Tuple[str, Optional[str]]] = []
    truncated = False
    try:
        token: Optional[str] = None
        for _ in range(10):
            _check_cancelled(cancel_event)
            resp = (s3_default.list_buckets(ContinuationToken=token) if token else s3_default.list_buckets()) or {}
            if not isinstance(resp, dict):
                raise ValueError("Malformed list_buckets response")
            for b in resp.get("Buckets") or []:
                if not isinstance(b, dict) or not b.get("Name"):
                    continue
                if len(buckets) >= MAX_BUCKETS:
                    truncated = True
                    break
                raw_reg = str(b.get("BucketRegion") or "").strip().lower()
                reg = raw_reg if raw_reg in contracts.AWS_ALLOWED_REGIONS else None
                buckets.append((str(b["Name"]), reg))
            if truncated:
                break
            token = resp.get("ContinuationToken")
            if not token:
                break
        else:
            if token:
                truncated = True
    except RunCancelled:
        raise
    except Exception as exc:
        return [
            _not_evaluated(pub_key, title=pub_title, exc=exc, remediation_hint=pub_hint, observed_at=now),
            _not_evaluated(enc_key, title=enc_title, exc=exc, remediation_hint=enc_hint, observed_at=now),
        ]

    if not buckets and not truncated:
        return [
            _make_check(pub_key, title=pub_title, status="not_applicable", reason_code="no_s3_buckets",
                        summary="No S3 buckets were found in this AWS account.", resources_evaluated=0,
                        resources_failing=0, evidence={"buckets": 0}, remediation_hint=pub_hint, observed_at=now),
            _make_check(enc_key, title=enc_title, status="not_applicable", reason_code="no_s3_buckets",
                        summary="No S3 buckets were found in this AWS account.", resources_evaluated=0,
                        resources_failing=0, evidence={"buckets": 0}, remediation_hint=enc_hint, observed_at=now),
        ]

    regional_s3: Dict[str, Any] = {"us-east-1": s3_default}
    public_fail: List[str] = []
    public_unverified = 0
    enc_fail: List[str] = []
    enc_unverified = 0

    for name, bucket_region in buckets:
        _check_cancelled(cancel_event)
        target_region = bucket_region or "us-east-1"
        s3 = regional_s3.get(target_region)
        if s3 is None:
            s3 = clients.client("s3", region_name=target_region)
            regional_s3[target_region] = s3

        # Public access check
        pab_full = False
        pab_err = False
        try:
            pab = (s3.get_public_access_block(Bucket=name) or {}).get("PublicAccessBlockConfiguration") or {}
            pab_full = isinstance(pab, dict) and all(bool(pab.get(k)) for k in (
                "BlockPublicAcls", "IgnorePublicAcls", "BlockPublicPolicy", "RestrictPublicBuckets"
            ))
        except RunCancelled:
            raise
        except Exception as exc:
            if _aws_error_code(exc) != "NoSuchPublicAccessBlockConfiguration":
                pab_err = True

        policy_public = False
        pol_err = False
        try:
            st = (s3.get_bucket_policy_status(Bucket=name) or {}).get("PolicyStatus") or {}
            policy_public = isinstance(st, dict) and bool(st.get("IsPublic"))
        except RunCancelled:
            raise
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
            rules = enc.get("Rules") if isinstance(enc, dict) else None
            if not _has_valid_sse_rule(rules):
                enc_fail.append(_safe_str(name, 64))
        except RunCancelled:
            raise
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


def _check_rds(
    clients: AwsClients,
    regions: Sequence[str],
    now: datetime,
    cancel_event: Optional[threading.Event] = None,
) -> List[contracts.CheckResultInput]:
    _check_cancelled(cancel_event)
    pub_key = "aws.rds.not_publicly_accessible"
    pub_title = "RDS databases are not publicly accessible"
    pub_hint = "Disable PubliclyAccessible on RDS instances and place databases in private VPC subnets."
    enc_key = "aws.rds.encrypted_and_backed_up"
    enc_title = "RDS databases enforce encryption at rest and 7+ day backups"
    enc_hint = "Enable StorageEncrypted and set BackupRetentionPeriod to at least 7 days on every RDS instance and cluster."

    inst_total = 0
    enc_total = 0
    pub_fail: List[str] = []
    enc_fail: List[str] = []
    inst_region_errors: List[str] = []
    enc_region_errors: List[str] = []
    inst_truncated = False
    cluster_truncated = False

    for region in regions:
        _check_cancelled(cancel_event)
        rds = clients.client("rds", region_name=region)

        # Evaluate RDS DB instances
        try:
            instances, cut = _paginate(
                rds.describe_db_instances,
                items_key="DBInstances",
                token_param="Marker",
                next_token_key="Marker",
                cap=MAX_RDS_PER_REGION,
                cancel_event=cancel_event,
            )
            inst_truncated = inst_truncated or cut
        except RunCancelled:
            raise
        except Exception as exc:
            err_label = f"{region}:{_aws_error_code(exc)}"
            inst_region_errors.append(err_label)
            enc_region_errors.append(err_label)
            instances = []

        for db in instances:
            inst_total += 1
            ident = _safe_str(f"{region}/{db.get('DBInstanceIdentifier', 'unknown')}", 80)
            if bool(db.get("PubliclyAccessible")):
                pub_fail.append(ident)
            # Standalone DB instances are checked here; Aurora cluster members are checked via clusters
            # below (while still flagging any clustered instance that explicitly lacks StorageEncrypted).
            if not db.get("DBClusterIdentifier"):
                enc_total += 1
                encrypted = bool(db.get("StorageEncrypted"))
                retention = _safe_int(db.get("BackupRetentionPeriod")) or 0
                if not encrypted or retention < 7:
                    enc_fail.append(ident)
            elif not bool(db.get("StorageEncrypted")):
                enc_total += 1
                enc_fail.append(ident)

        # Evaluate RDS / Aurora DB clusters (covers Aurora Serverless and 0-instance clusters)
        try:
            clusters, c_cut = _paginate(
                rds.describe_db_clusters,
                items_key="DBClusters",
                token_param="Marker",
                next_token_key="Marker",
                cap=MAX_RDS_PER_REGION,
                cancel_event=cancel_event,
            )
            cluster_truncated = cluster_truncated or c_cut
        except RunCancelled:
            raise
        except Exception as exc:
            enc_region_errors.append(f"{region}:clusters:{_aws_error_code(exc)}")
            clusters = []

        for cl in clusters:
            enc_total += 1
            c_ident = _safe_str(f"{region}/cluster:{cl.get('DBClusterIdentifier', 'unknown')}", 80)
            encrypted = bool(cl.get("StorageEncrypted"))
            retention = _safe_int(cl.get("BackupRetentionPeriod")) or 0
            if not encrypted or retention < 7:
                enc_fail.append(c_ident)

    # Finalize public accessibility check (instance-level)
    if inst_total == 0 and not inst_region_errors and not inst_truncated:
        c_pub = _make_check(
            pub_key, title=pub_title, status="not_applicable", reason_code="no_rds_instances",
            summary="No RDS instances were found in the selected regions.",
            resources_evaluated=0, resources_failing=0,
            evidence={"regions": list(regions)}, remediation_hint=pub_hint, observed_at=now,
        )
    elif pub_fail:
        c_pub = _make_check(
            pub_key, title=pub_title, status="fail", reason_code="public_rds_instances",
            summary=f"{len(pub_fail)} of {inst_total} RDS instance(s) failed this check.",
            resources_evaluated=inst_total, resources_failing=len(pub_fail),
            evidence={"instances_evaluated": inst_total, "failing_instances": pub_fail[: contracts.MAX_EVIDENCE_ITEMS],
                      "region_errors": inst_region_errors[:10], "truncated": inst_truncated},
            remediation_hint=pub_hint, observed_at=now,
        )
    elif inst_region_errors or inst_truncated:
        c_pub = _make_check(
            pub_key, title=pub_title, status="not_evaluated",
            reason_code="resource_cap_reached" if inst_truncated else "regional_api_error",
            summary="One or more selected regions could not be fully evaluated for RDS.",
            resources_evaluated=inst_total, resources_failing=0,
            evidence={"instances_evaluated": inst_total, "region_errors": inst_region_errors[:10],
                      "truncated": inst_truncated},
            remediation_hint=pub_hint, observed_at=now,
        )
    else:
        c_pub = _make_check(
            pub_key, title=pub_title, status="pass", reason_code="all_rds_private",
            summary=f"All {inst_total} RDS instance(s) in selected regions are private.",
            resources_evaluated=inst_total, resources_failing=0,
            evidence={"instances_evaluated": inst_total, "regions": list(regions)},
            remediation_hint=pub_hint, observed_at=now,
        )

    # Finalize encryption + backup retention check (instances + Aurora clusters)
    enc_trunc = inst_truncated or cluster_truncated
    if enc_total == 0 and not enc_region_errors and not enc_trunc:
        c_enc = _make_check(
            enc_key, title=enc_title, status="not_applicable", reason_code="no_rds_instances",
            summary="No RDS instances or Aurora clusters were found in the selected regions.",
            resources_evaluated=0, resources_failing=0,
            evidence={"regions": list(regions)}, remediation_hint=enc_hint, observed_at=now,
        )
    elif enc_fail:
        c_enc = _make_check(
            enc_key, title=enc_title, status="fail", reason_code="rds_encryption_or_backup_gap",
            summary=f"{len(enc_fail)} of {enc_total} RDS resource(s) failed encryption or backup retention checks.",
            resources_evaluated=enc_total, resources_failing=len(enc_fail),
            evidence={"resources_evaluated": enc_total, "failing_resources": enc_fail[: contracts.MAX_EVIDENCE_ITEMS],
                      "region_errors": enc_region_errors[:10], "truncated": enc_trunc},
            remediation_hint=enc_hint, observed_at=now,
        )
    elif enc_region_errors or enc_trunc:
        c_enc = _make_check(
            enc_key, title=enc_title, status="not_evaluated",
            reason_code="resource_cap_reached" if enc_trunc else "regional_api_error",
            summary="One or more selected regions could not be fully evaluated for RDS instances and clusters.",
            resources_evaluated=enc_total, resources_failing=0,
            evidence={"resources_evaluated": enc_total, "region_errors": enc_region_errors[:10],
                      "truncated": enc_trunc},
            remediation_hint=enc_hint, observed_at=now,
        )
    else:
        c_enc = _make_check(
            enc_key, title=enc_title, status="pass", reason_code="all_rds_encrypted_backed_up",
            summary=f"All {enc_total} RDS resource(s) have encryption at rest and >=7 days backup retention.",
            resources_evaluated=enc_total, resources_failing=0,
            evidence={"resources_evaluated": enc_total, "regions": list(regions)},
            remediation_hint=enc_hint, observed_at=now,
        )

    return [c_pub, c_enc]


def _is_world_open_cidr(raw_cidr: Any) -> bool:
    text = str(raw_cidr or "").strip()
    if not text:
        return False
    try:
        return ipaddress.ip_network(text, strict=False).prefixlen == 0
    except ValueError:
        return text.endswith("/0")


def _rule_exposes_sensitive_port(perm: Dict[str, Any]) -> bool:
    if not isinstance(perm, dict):
        return False
    cidrs_v4 = [r.get("CidrIp") for r in (perm.get("IpRanges") or []) if isinstance(r, dict)]
    cidrs_v6 = [r.get("CidrIpv6") for r in (perm.get("Ipv6Ranges") or []) if isinstance(r, dict)]
    if not any(_is_world_open_cidr(c) for c in cidrs_v4) and not any(_is_world_open_cidr(c) for c in cidrs_v6):
        return False
    proto = str(perm.get("IpProtocol") or "").strip().lower()
    if proto in ("-1", "all"):
        return True
    if proto not in ("tcp", "udp", "6", "17"):
        return False
    lo = _safe_int(perm.get("FromPort"))
    hi = _safe_int(perm.get("ToPort"))
    if lo is None or hi is None or lo < 0 or hi < 0 or lo > hi:
        return True
    return any(lo <= port <= hi for port in SENSITIVE_ADMIN_PORTS)


def _check_ec2_security_groups(
    clients: AwsClients,
    regions: Sequence[str],
    now: datetime,
    cancel_event: Optional[threading.Event] = None,
) -> contracts.CheckResultInput:
    _check_cancelled(cancel_event)
    key = "aws.ec2.sg_no_open_admin_ports"
    title = "No EC2 security groups expose admin or database ports to the internet"
    hint = "Restrict inbound rules on SSH (22), RDP (3389), and database ports (3306, 5432, 1433, 6379, 27017) away from 0.0.0.0/0 and ::/0."

    total = 0
    failing: List[str] = []
    region_errors: List[str] = []
    truncated = False

    for region in regions:
        _check_cancelled(cancel_event)
        ec2 = clients.client("ec2", region_name=region)
        try:
            groups, cut = _paginate(
                ec2.describe_security_groups,
                items_key="SecurityGroups",
                token_param="NextToken",
                next_token_key="NextToken",
                cap=MAX_SG_PER_REGION,
                extra_kwargs={"MaxResults": min(MAX_SG_PER_REGION, 500)},
                cancel_event=cancel_event,
            )
            truncated = truncated or cut
        except RunCancelled:
            raise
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


def _check_cloudtrail(
    clients: AwsClients,
    regions: Sequence[str],
    now: datetime,
    cancel_event: Optional[threading.Event] = None,
) -> contracts.CheckResultInput:
    _check_cancelled(cancel_event)
    key = "aws.cloudtrail.multi_region_logging"
    title = "Multi-region AWS CloudTrail logging is active"
    hint = "Create and start at least one multi-region CloudTrail trail delivering management events to a locked S3 bucket."

    seen_arns = set()
    trails: List[Tuple[str, Dict[str, Any]]] = []
    region_errors: List[str] = []

    for region in regions:
        _check_cancelled(cancel_event)
        ct = clients.client("cloudtrail", region_name=region)
        try:
            resp = ct.describe_trails(includeShadowTrails=True) or {}
            if not isinstance(resp, dict):
                raise ValueError("Malformed describe_trails response")
        except RunCancelled:
            raise
        except Exception as exc:
            region_errors.append(f"{region}:{_aws_error_code(exc)}")
            continue
        for trail in (resp.get("trailList") or [])[:MAX_TRAILS_PER_REGION]:
            if not isinstance(trail, dict):
                continue
            arn = trail.get("TrailARN")
            if arn and arn not in seen_arns:
                seen_arns.add(arn)
                raw_home = str(trail.get("HomeRegion") or "").strip().lower()
                home = raw_home if raw_home in contracts.AWS_ALLOWED_REGIONS else region
                trails.append((home, trail))

    active_multi: List[str] = []
    status_errors = 0
    for home_region, trail in trails:
        _check_cancelled(cancel_event)
        if not bool(trail.get("IsMultiRegionTrail")):
            continue
        arn = trail["TrailARN"]
        try:
            st = clients.client("cloudtrail", region_name=home_region).get_trail_status(Name=arn) or {}
            if isinstance(st, dict) and bool(st.get("IsLogging")):
                active_multi.append(_safe_str(trail.get("Name") or arn, 64))
        except RunCancelled:
            raise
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
    cancel_event: Optional[threading.Event] = None,
    collector_account_id: str = "",
) -> contracts.RunCompletionPayload:
    _check_cancelled(cancel_event)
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
        if not isinstance(raw_regions, list) or not all(isinstance(r, str) for r in raw_regions):
            raise ValueError("AWS regions must be a non-empty list of region strings.")
        regions = contracts.validate_aws_regions(raw_regions)
    except ValueError as exc:
        raise CollectorError("invalid_config", str(exc), permanent=True) from exc

    if collector_account_id and expected_account == collector_account_id:
        raise CollectorError(
            "self_assumption_forbidden",
            "Target AWS role belongs to the collector's own AWS account.",
            permanent=True,
        )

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
    except RunCancelled:
        raise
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

    _check_cancelled(cancel_event)
    # Verify caller identity via regional us-east-1 STS (enabled in all commercial accounts,
    # independent of opt-in regions in `regions`).
    try:
        ident = clients.client("sts", region_name="us-east-1").get_caller_identity() or {}
        verified_account = str(ident.get("Account") or "").strip() if isinstance(ident, dict) else ""
    except RunCancelled:
        raise
    except Exception as exc:
        raise CollectorError("caller_identity_failed", f"STS GetCallerIdentity failed ({_aws_error_code(exc)}).", permanent=False) from exc
    if verified_account != expected_account:
        raise CollectorError("account_mismatch", "Assumed AWS role resolved to a different AWS account ID.", permanent=True)
    if collector_account_id and verified_account == collector_account_id:
        raise CollectorError(
            "self_assumption_forbidden",
            "Assumed AWS role resolved to the collector's own AWS account.",
            permanent=True,
        )

    if job.kind == "test":
        _check_cancelled(cancel_event)
        try:
            clients.client("iam", region_name="us-east-1").get_account_summary()
        except RunCancelled:
            raise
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
    checks.extend(_check_iam_summary(iam, now, cancel_event=cancel_event))
    checks.append(_check_iam_console_mfa(iam, now, sleep_fn=sleep_fn, cancel_event=cancel_event))
    checks.append(_check_iam_password_policy(iam, now, cancel_event=cancel_event))
    checks.append(_check_s3_account_pab(clients, verified_account, now, cancel_event=cancel_event))
    checks.extend(_check_s3_buckets(clients, now, cancel_event=cancel_event))
    checks.extend(_check_rds(clients, regions, now, cancel_event=cancel_event))
    checks.append(_check_ec2_security_groups(clients, regions, now, cancel_event=cancel_event))
    checks.append(_check_cloudtrail(clients, regions, now, cancel_event=cancel_event))
    return contracts.RunCompletionPayload(verified_account_id=verified_account, checks=checks)
