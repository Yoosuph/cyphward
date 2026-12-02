"""Microsoft 365 / Entra ID Read-Only Posture Collector (7 controls via Microsoft Graph).

Security & privacy invariants:
- Hardcoded Microsoft identity and Graph origins only (`login.microsoftonline.com`
  and `graph.microsoft.com`), with `follow_redirects=False` and strict `@odata.nextLink`
  origin + path validation (zero SSRF).
- Unseals `job.secret_ciphertext` strictly in worker memory using
  `POSTURE_SEAL_PRIVATE_KEYS` bound to `(org_id, connection_id, 'microsoft_365')`
  AEAD AAD; never logs secrets or OAuth access tokens.
- Uses strictly read-only metadata endpoints (never reads emails, files, chats,
  or user profile PII). Evidence blobs contain aggregate counts, percentages,
  and policy flags only — zero employee names, emails, or UPNs.
- Permission denied (403) or licensing limits (e.g., Entra ID P1 required for
  Conditional Access / sign-in reports) always yield `not_evaluated`, never `pass`.
- Bounded pagination: if `MAX_GRAPH_PAGES` or `MAX_GRAPH_ITEMS` is reached
  without observing a failure, returns `not_evaluated` (`pagination_cap_reached`).
"""
import json
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlsplit
from uuid import UUID

import httpx

from backend.app.posture import contracts, crypto
from posture_worker.errors import CollectorError

LOGIN_HOST = "login.microsoftonline.com"
GRAPH_HOST = "graph.microsoft.com"
GRAPH_BASE_URL = f"https://{GRAPH_HOST}/v1.0"
GRAPH_SCOPE = f"https://{GRAPH_HOST}/.default"
GLOBAL_ADMIN_TEMPLATE_ID = "62e90394-69f5-4237-9190-012177145e10"

MAX_GRAPH_PAGES = 20
MAX_GRAPH_ITEMS = 2000
MAX_RESPONSE_BYTES = 4 * 1024 * 1024  # 4 MiB per Graph response ceiling
MAX_TOKEN_RESPONSE_BYTES = 64 * 1024  # 64 KiB ceiling for Entra OAuth token responses


class _GraphHttpError(Exception):
    def __init__(self, status_code: int, code: str):
        self.status_code = status_code
        self.code = code
        super().__init__(f"HTTP {status_code} ({code})")


def _strict_uuid(value: Any, label: str) -> str:
    try:
        return str(UUID(str(value or "").strip()))
    except (TypeError, ValueError, AttributeError) as exc:
        raise CollectorError("invalid_config", f"Invalid {label} in Microsoft 365 configuration.", permanent=True) from exc


def _validate_next_link(url: str) -> str:
    if not isinstance(url, str) or not url or contracts.contains_control_chars(url) or "\\" in url:
        raise _GraphHttpError(0, "invalid_next_link")
    parts = urlsplit(url)
    path_segments = parts.path.split("/")
    if (
        parts.scheme != "https"
        or (parts.hostname or "").lower() != GRAPH_HOST
        or parts.port not in (None, 443)
        or parts.username is not None
        or parts.password is not None
        or not parts.path.startswith("/v1.0/")
        or any(seg in ("..", ".") for seg in path_segments)
    ):
        raise _GraphHttpError(0, "invalid_next_link")
    return url


def _safe_error_code(text: str) -> str:
    cleaned = "".join(ch for ch in (text or "") if not contracts.contains_control_chars(ch)).strip()
    return cleaned[:64] or "graph_error"


def _graph_error_code_from_bytes(raw: bytes, status_code: int) -> str:
    try:
        data = json.loads(raw.decode("utf-8", errors="replace"))
        if isinstance(data, dict):
            err = data.get("error")
            if isinstance(err, dict) and isinstance(err.get("code"), str):
                return _safe_error_code(err["code"])
            if isinstance(err, str):
                return _safe_error_code(err)
    except Exception:
        pass
    return f"http_{status_code}"


async def _read_bounded_body(resp: httpx.Response, limit: int) -> bytes:
    declared = resp.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > limit:
        raise _GraphHttpError(413, "response_too_large")
    buf = bytearray()
    async for chunk in resp.aiter_bytes():
        buf.extend(chunk)
        if len(buf) > limit:
            raise _GraphHttpError(413, "response_too_large")
    return bytes(buf)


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
    if isinstance(exc, _GraphHttpError):
        if exc.status_code == 403:
            reason = "permission_or_license_required"
            msg = "Microsoft Graph returned 403 (missing read-only permission or Entra ID license tier)."
        elif exc.status_code == 429:
            reason = "api_throttled"
            msg = "Microsoft Graph throttled this request; check was not evaluated."
        else:
            reason = "graph_api_error"
            msg = f"Microsoft Graph call failed (HTTP {exc.status_code}); check was not evaluated."
        ev = {"status_code": exc.status_code, "error_code": exc.code[:64]}
    else:
        reason = "graph_api_error"
        msg = f"Microsoft Graph request failed ({type(exc).__name__}); check was not evaluated."
        ev = {"error_code": type(exc).__name__[:64]}
    return _make_check(
        check_key, title=title, status="not_evaluated", reason_code=reason, summary=msg,
        resources_evaluated=0, resources_failing=0, evidence=ev, remediation_hint=remediation_hint,
        observed_at=observed_at,
    )


async def _fetch_oauth_token(
    http: httpx.AsyncClient,
    *,
    tenant_id: str,
    client_id: str,
    client_secret: str,
) -> str:
    url = f"https://{LOGIN_HOST}/{tenant_id}/oauth2/v2.0/token"
    try:
        async with http.stream(
            "POST",
            url,
            data={
                "grant_type": "client_credentials",
                "client_id": client_id,
                "client_secret": client_secret,
                "scope": GRAPH_SCOPE,
            },
            headers={"Accept": "application/json"},
        ) as resp:
            status_code = resp.status_code
            try:
                raw = await _read_bounded_body(resp, MAX_TOKEN_RESPONSE_BYTES)
            except _GraphHttpError as exc:
                raise CollectorError(
                    "entra_invalid_response", "Microsoft Entra ID token response exceeded size limit.", permanent=False
                ) from exc
    except httpx.TimeoutException as exc:
        raise CollectorError("entra_timeout", "Timed out requesting Microsoft Entra OAuth token.", permanent=False) from exc
    except httpx.TransportError as exc:
        raise CollectorError("entra_network_error", "Network error connecting to Microsoft Entra ID.", permanent=False) from exc

    if status_code == 429 or status_code >= 500:
        raise CollectorError("entra_unavailable", f"Microsoft Entra ID returned HTTP {status_code}; will retry.", permanent=False)
    if status_code in (400, 401, 403):
        err_code = _graph_error_code_from_bytes(raw, status_code)
        raise CollectorError(
            "entra_auth_failed",
            f"Microsoft Entra ID rejected the App Registration credentials ({err_code}). Verify Tenant ID, Client ID, and Client Secret.",
            permanent=True,
        )
    if status_code != 200:
        raise CollectorError("entra_auth_failed", f"Unexpected HTTP {status_code} from Microsoft Entra ID.", permanent=False)
    try:
        payload = json.loads(raw.decode("utf-8"))
        token = payload.get("access_token") if isinstance(payload, dict) else None
    except Exception as exc:
        raise CollectorError("entra_invalid_response", "Invalid JSON token response from Microsoft Entra ID.", permanent=False) from exc
    if not isinstance(token, str) or len(token) < 20:
        raise CollectorError("entra_invalid_response", "Microsoft Entra ID did not return an access token.", permanent=False)
    return token


async def _graph_get_json(http: httpx.AsyncClient, url: str, access_token: str) -> Dict[str, Any]:
    _validate_next_link(url)
    try:
        async with http.stream(
            "GET",
            url,
            headers={"Authorization": f"Bearer {access_token}", "Accept": "application/json"},
        ) as resp:
            status_code = resp.status_code
            if status_code in (301, 302, 303, 307, 308):
                raise _GraphHttpError(status_code, f"redirect_{status_code}")
            raw = await _read_bounded_body(resp, MAX_RESPONSE_BYTES)
    except _GraphHttpError:
        raise
    except httpx.TimeoutException as exc:
        raise _GraphHttpError(504, "timeout") from exc
    except httpx.TransportError as exc:
        raise _GraphHttpError(503, "transport_error") from exc
    if status_code >= 400:
        raise _GraphHttpError(status_code, _graph_error_code_from_bytes(raw, status_code))
    try:
        data = json.loads(raw.decode("utf-8"))
    except Exception as exc:
        raise _GraphHttpError(502, "invalid_json") from exc
    if not isinstance(data, dict):
        raise _GraphHttpError(502, "unexpected_json_shape")
    return data


async def _graph_get_paginated(
    http: httpx.AsyncClient,
    path: str,
    access_token: str,
    *,
    max_pages: int = MAX_GRAPH_PAGES,
    max_items: int = MAX_GRAPH_ITEMS,
) -> Tuple[List[Dict[str, Any]], bool]:
    """Fetch bounded pages from Microsoft Graph v1.0; returns `(items, truncated)`."""
    url = f"{GRAPH_BASE_URL}{path}"
    items: List[Dict[str, Any]] = []
    for _ in range(max_pages):
        data = await _graph_get_json(http, url, access_token)
        batch = data.get("value")
        if not isinstance(batch, list):
            raise _GraphHttpError(502, "missing_value_list")
        for row in batch:
            if len(items) >= max_items:
                return items, True
            if isinstance(row, dict):
                items.append(row)
        next_link = data.get("@odata.nextLink")
        if not next_link:
            return items, False
        url = _validate_next_link(str(next_link))
    return items, True


# ── Individual Microsoft 365 check evaluators ──────────────────────────────
async def _check_mfa_registration(
    http: httpx.AsyncClient, access_token: str, now: datetime
) -> List[contracts.CheckResultInput]:
    adm_key = "m365.identity.admin_mfa_enforced"
    adm_title = "All Microsoft 365 administrators have MFA registered"
    adm_hint = "Enforce phishing-resistant or app-based MFA on every privileged Microsoft Entra administrator account."
    usr_key = "m365.identity.user_mfa_coverage"
    usr_title = "Microsoft 365 workforce MFA registration coverage"
    usr_hint = "Require MFA registration for all active member accounts via Security Defaults or Conditional Access."

    try:
        rows, truncated = await _graph_get_paginated(
            http,
            "/reports/authenticationMethods/userRegistrationDetails?$select=isAdmin,isMfaRegistered,userType",
            access_token,
        )
    except Exception as exc:
        return [
            _not_evaluated(adm_key, title=adm_title, exc=exc, remediation_hint=adm_hint, observed_at=now),
            _not_evaluated(usr_key, title=usr_title, exc=exc, remediation_hint=usr_hint, observed_at=now),
        ]

    admins_total = 0
    admins_no_mfa = 0
    members_total = 0
    members_no_mfa = 0

    for r in rows:
        is_admin = bool(r.get("isAdmin"))
        is_mfa = bool(r.get("isMfaRegistered"))
        utype = str(r.get("userType") or "").strip().lower()
        if is_admin:
            admins_total += 1
            if not is_mfa:
                admins_no_mfa += 1
        if utype == "member":
            members_total += 1
            if not is_mfa:
                members_no_mfa += 1

    # Admin MFA check
    if admins_no_mfa > 0:
        c_adm = _make_check(
            adm_key, title=adm_title, status="fail", reason_code="admins_missing_mfa",
            summary=f"{admins_no_mfa} of {admins_total} Microsoft 365 administrator(s) do not have MFA registered.",
            resources_evaluated=admins_total, resources_failing=admins_no_mfa,
            evidence={"admins_total": admins_total, "admins_with_mfa": admins_total - admins_no_mfa,
                      "admins_without_mfa": admins_no_mfa, "truncated": truncated},
            remediation_hint=adm_hint, observed_at=now,
        )
    elif truncated:
        c_adm = _make_check(
            adm_key, title=adm_title, status="not_evaluated", reason_code="pagination_cap_reached",
            summary="User authentication registration report exceeded the pagination cap; admin MFA coverage could not be fully verified.",
            resources_evaluated=admins_total, resources_failing=0,
            evidence={"admins_evaluated": admins_total, "truncated": True},
            remediation_hint=adm_hint, observed_at=now,
        )
    elif admins_total == 0:
        c_adm = _make_check(
            adm_key, title=adm_title, status="not_evaluated", reason_code="no_admins_reported",
            summary="No administrator accounts appeared in the authentication methods registration report.",
            resources_evaluated=0, resources_failing=0, evidence={"admins_total": 0},
            remediation_hint=adm_hint, observed_at=now,
        )
    else:
        c_adm = _make_check(
            adm_key, title=adm_title, status="pass", reason_code="all_admins_mfa_registered",
            summary=f"All {admins_total} Microsoft 365 administrator(s) have MFA registered.",
            resources_evaluated=admins_total, resources_failing=0,
            evidence={"admins_total": admins_total, "admins_with_mfa": admins_total, "admins_without_mfa": 0},
            remediation_hint=adm_hint, observed_at=now,
        )

    # Member MFA coverage check
    if members_no_mfa > 0:
        pct = round(((members_total - members_no_mfa) / members_total) * 100, 1)
        c_usr = _make_check(
            usr_key, title=usr_title, status="fail", reason_code="users_missing_mfa",
            summary=f"{members_no_mfa} of {members_total} member account(s) lack MFA registration ({pct}% coverage).",
            resources_evaluated=members_total, resources_failing=members_no_mfa,
            evidence={"members_total": members_total, "members_with_mfa": members_total - members_no_mfa,
                      "members_without_mfa": members_no_mfa, "coverage_percent": pct, "truncated": truncated},
            remediation_hint=usr_hint, observed_at=now,
        )
    elif truncated:
        c_usr = _make_check(
            usr_key, title=usr_title, status="not_evaluated", reason_code="pagination_cap_reached",
            summary="User authentication registration report exceeded the pagination cap; full workforce MFA coverage could not be verified.",
            resources_evaluated=members_total, resources_failing=0,
            evidence={"members_evaluated": members_total, "truncated": True},
            remediation_hint=usr_hint, observed_at=now,
        )
    elif members_total == 0:
        c_usr = _make_check(
            usr_key, title=usr_title, status="not_applicable", reason_code="no_member_users",
            summary="No member accounts were reported in this Entra tenant.",
            resources_evaluated=0, resources_failing=0, evidence={"members_total": 0},
            remediation_hint=usr_hint, observed_at=now,
        )
    else:
        c_usr = _make_check(
            usr_key, title=usr_title, status="pass", reason_code="all_members_mfa_registered",
            summary=f"All {members_total} Microsoft 365 member account(s) have MFA registered (100% coverage).",
            resources_evaluated=members_total, resources_failing=0,
            evidence={"members_total": members_total, "members_with_mfa": members_total,
                      "members_without_mfa": 0, "coverage_percent": 100.0},
            remediation_hint=usr_hint, observed_at=now,
        )

    return [c_adm, c_usr]


async def _check_security_defaults_and_ca(
    http: httpx.AsyncClient, access_token: str, now: datetime
) -> List[contracts.CheckResultInput]:
    sd_key = "m365.identity.security_defaults_or_ca"
    sd_title = "Entra Security Defaults or Conditional Access MFA policy enabled"
    sd_hint = "Enable Microsoft Entra Security Defaults or enforce at least one Conditional Access policy requiring MFA."
    leg_key = "m365.identity.legacy_auth_blocked"
    leg_title = "Legacy authentication protocols blocked in Entra ID"
    leg_hint = "Enable Security Defaults or create an enabled Conditional Access policy blocking legacy authentication (Exchange ActiveSync and Other clients)."

    sd_enabled: Optional[bool] = None
    sd_err: Optional[Exception] = None
    try:
        sd = await _graph_get_json(http, f"{GRAPH_BASE_URL}/policies/identitySecurityDefaultsEnforcementPolicy", access_token)
        sd_enabled = bool(sd.get("isEnabled"))
    except Exception as exc:
        sd_err = exc

    if sd_enabled is True:
        return [
            _make_check(
                sd_key, title=sd_title, status="pass", reason_code="security_defaults_enabled",
                summary="Microsoft Entra Security Defaults is enabled for the tenant.",
                resources_evaluated=1, resources_failing=0,
                evidence={"security_defaults_enabled": True}, remediation_hint=sd_hint, observed_at=now,
            ),
            _make_check(
                leg_key, title=leg_title, status="pass", reason_code="security_defaults_blocks_legacy_auth",
                summary="Entra Security Defaults is enabled, which blocks legacy authentication protocols.",
                resources_evaluated=1, resources_failing=0,
                evidence={"security_defaults_enabled": True}, remediation_hint=leg_hint, observed_at=now,
            ),
        ]

    # Security Defaults is off (or unreadable); inspect Conditional Access policies.
    try:
        ca_policies, ca_truncated = await _graph_get_paginated(
            http, "/identity/conditionalAccess/policies", access_token, max_pages=5, max_items=200
        )
    except Exception as exc:
        # If Security Defaults was explicitly False and CA is unreadable (e.g. license/permission),
        # report not_evaluated rather than false pass or false fail.
        err = exc if sd_err is None else sd_err
        return [
            _not_evaluated(sd_key, title=sd_title, exc=err, remediation_hint=sd_hint, observed_at=now),
            _not_evaluated(leg_key, title=leg_title, exc=err, remediation_hint=leg_hint, observed_at=now),
        ]

    enabled_ca = [p for p in ca_policies if str(p.get("state") or "").lower() == "enabled"]
    mfa_policies = 0
    legacy_block_policies = 0

    for p in enabled_ca:
        grant = p.get("grantControls") or {}
        built_in = {str(c).lower() for c in (grant.get("builtInControls") or [])}
        cond = p.get("conditions") or {}
        users = cond.get("users") or {}
        apps = cond.get("applications") or {}
        include_users = {str(u).lower() for u in (users.get("includeUsers") or [])}
        exclude_users = {str(u).lower() for u in (users.get("excludeUsers") or [])}
        include_roles = list(users.get("includeRoles") or [])
        include_apps = {str(a).lower() for a in (apps.get("includeApplications") or [])}
        exclude_apps = {str(a).lower() for a in (apps.get("excludeApplications") or [])}
        client_apps = {str(a).lower() for a in (cond.get("clientAppTypes") or [])}

        if "all" in exclude_users or "all" in exclude_apps:
            continue
        if (
            ("mfa" in built_in or bool(grant.get("authenticationStrength")))
            and ("all" in include_users or bool(include_roles))
            and "all" in include_apps
        ):
            mfa_policies += 1
        if (
            "block" in built_in
            and {"exchangeactivesync", "other"}.issubset(client_apps)
            and "all" in include_users
            and (not include_apps or "all" in include_apps)
        ):
            legacy_block_policies += 1

    if mfa_policies > 0:
        c_sd = _make_check(
            sd_key, title=sd_title, status="pass", reason_code="conditional_access_mfa_enabled",
            summary=f"{mfa_policies} enabled Conditional Access policy(ies) enforce MFA.",
            resources_evaluated=max(1, len(enabled_ca)), resources_failing=0,
            evidence={"security_defaults_enabled": bool(sd_enabled), "enabled_ca_policies": len(enabled_ca),
                      "mfa_ca_policies": mfa_policies},
            remediation_hint=sd_hint, observed_at=now,
        )
    elif sd_err is not None or ca_truncated:
        c_sd = _make_check(
            sd_key, title=sd_title, status="not_evaluated", reason_code="policy_inspection_incomplete",
            summary="Could not verify both Security Defaults and all Conditional Access policies.",
            resources_evaluated=len(enabled_ca), resources_failing=0,
            evidence={"enabled_ca_policies": len(enabled_ca), "truncated": ca_truncated},
            remediation_hint=sd_hint, observed_at=now,
        )
    else:
        c_sd = _make_check(
            sd_key, title=sd_title, status="fail", reason_code="no_mfa_enforcement_policy",
            summary="Security Defaults is disabled and no enabled Conditional Access policy enforcing MFA was found.",
            resources_evaluated=max(1, len(enabled_ca)), resources_failing=1,
            evidence={"security_defaults_enabled": False, "enabled_ca_policies": len(enabled_ca), "mfa_ca_policies": 0},
            remediation_hint=sd_hint, observed_at=now,
        )

    if legacy_block_policies > 0:
        c_leg = _make_check(
            leg_key, title=leg_title, status="pass", reason_code="conditional_access_blocks_legacy_auth",
            summary=f"{legacy_block_policies} enabled Conditional Access policy(ies) block legacy authentication.",
            resources_evaluated=max(1, len(enabled_ca)), resources_failing=0,
            evidence={"security_defaults_enabled": bool(sd_enabled), "legacy_block_policies": legacy_block_policies},
            remediation_hint=leg_hint, observed_at=now,
        )
    elif sd_err is not None or ca_truncated:
        c_leg = _make_check(
            leg_key, title=leg_title, status="not_evaluated", reason_code="policy_inspection_incomplete",
            summary="Could not verify legacy authentication blocking policies completely.",
            resources_evaluated=len(enabled_ca), resources_failing=0,
            evidence={"enabled_ca_policies": len(enabled_ca), "truncated": ca_truncated},
            remediation_hint=leg_hint, observed_at=now,
        )
    else:
        c_leg = _make_check(
            leg_key, title=leg_title, status="fail", reason_code="legacy_auth_not_blocked",
            summary="Security Defaults is off and no enabled Conditional Access policy blocks Exchange ActiveSync and Other legacy clients for All users.",
            resources_evaluated=max(1, len(enabled_ca)), resources_failing=1,
            evidence={"security_defaults_enabled": False, "legacy_block_policies": 0},
            remediation_hint=leg_hint, observed_at=now,
        )

    return [c_sd, c_leg]


async def _check_global_admin_count(
    http: httpx.AsyncClient, access_token: str, now: datetime
) -> contracts.CheckResultInput:
    key = "m365.identity.global_admin_count"
    title = "Global Administrator count is bounded (2 to 5)"
    hint = "Maintain at least 2 and at most 5 active Global Administrators; assign narrower built-in roles for daily work."

    try:
        roles, _ = await _graph_get_paginated(http, "/directoryRoles?$select=id,roleTemplateId", access_token, max_pages=5, max_items=200)
        ga_role = next((r for r in roles if str(r.get("roleTemplateId") or "").lower() == GLOBAL_ADMIN_TEMPLATE_ID), None)
        if not ga_role or not ga_role.get("id"):
            return _make_check(
                key, title=title, status="not_evaluated", reason_code="global_admin_role_not_found",
                summary="Global Administrator directory role was not returned by Microsoft Graph.",
                resources_evaluated=0, resources_failing=0, evidence={}, remediation_hint=hint, observed_at=now,
            )
        role_id = _strict_uuid(ga_role["id"], "directory_role_id")
        members, truncated = await _graph_get_paginated(
            http, f"/directoryRoles/{role_id}/members?$select=id,accountEnabled", access_token, max_pages=3, max_items=100
        )
    except Exception as exc:
        return _not_evaluated(key, title=title, exc=exc, remediation_hint=hint, observed_at=now)

    active_count = sum(1 for m in members if m.get("accountEnabled", True) is not False)
    if truncated or active_count > 5:
        return _make_check(
            key, title=title, status="fail", reason_code="too_many_global_admins",
            summary=f"{active_count}{'+' if truncated else ''} active Global Administrator(s) found (recommended maximum is 5).",
            resources_evaluated=max(1, active_count), resources_failing=max(1, active_count - 5),
            evidence={"active_global_admins": active_count, "truncated": truncated},
            remediation_hint=hint, observed_at=now,
        )
    if active_count < 2:
        return _make_check(
            key, title=title, status="fail", reason_code="too_few_global_admins",
            summary=f"Only {active_count} active Global Administrator found (minimum 2 recommended to prevent tenant lockout).",
            resources_evaluated=max(1, active_count), resources_failing=1,
            evidence={"active_global_admins": active_count},
            remediation_hint=hint, observed_at=now,
        )
    return _make_check(
        key, title=title, status="pass", reason_code="global_admin_count_healthy",
        summary=f"{active_count} active Global Administrators configured (within the 2–5 guideline).",
        resources_evaluated=active_count, resources_failing=0,
        evidence={"active_global_admins": active_count},
        remediation_hint=hint, observed_at=now,
    )


async def _check_guest_invite_restricted(
    http: httpx.AsyncClient, access_token: str, now: datetime
) -> contracts.CheckResultInput:
    key = "m365.identity.guest_invite_restricted"
    title = "External guest invitation permissions restricted to administrators"
    hint = "In Entra External Collaboration Settings, restrict guest invitations to admins and users assigned the Guest Inviter role (or no one)."

    try:
        pol = await _graph_get_json(http, f"{GRAPH_BASE_URL}/policies/authorizationPolicy", access_token)
    except Exception as exc:
        return _not_evaluated(key, title=title, exc=exc, remediation_hint=hint, observed_at=now)

    setting = str(pol.get("allowInvitesFrom") or "").strip()
    if not setting:
        return _make_check(
            key, title=title, status="not_evaluated", reason_code="missing_setting",
            summary="allowInvitesFrom was not present in Entra authorizationPolicy.",
            resources_evaluated=0, resources_failing=0, evidence={}, remediation_hint=hint, observed_at=now,
        )
    ok = setting in {"none", "adminsAndGuestInviters"}
    return _make_check(
        key, title=title,
        status="pass" if ok else "fail",
        reason_code="guest_invites_restricted" if ok else "guest_invites_too_broad",
        summary=f"Guest invitations are restricted ({setting})."
        if ok else f"Guest invitations are set to '{setting}', allowing non-admins to invite external guests.",
        resources_evaluated=1, resources_failing=0 if ok else 1,
        evidence={"allow_invites_from": setting[:64]},
        remediation_hint=hint, observed_at=now,
    )


async def _check_audit_logs_accessible(
    http: httpx.AsyncClient, access_token: str, now: datetime
) -> contracts.CheckResultInput:
    key = "m365.audit.signin_logs_accessible"
    title = "Microsoft Entra directory audit logging is active"
    hint = "Ensure Entra ID audit logging is active and grant AuditLog.Read.All (and Entra ID P1/P2 for sign-in logs) to the read-only App Registration."

    try:
        data = await _graph_get_json(http, f"{GRAPH_BASE_URL}/auditLogs/directoryAudits?$top=1&$select=id,activityDateTime", access_token)
    except Exception as exc:
        return _not_evaluated(key, title=title, exc=exc, remediation_hint=hint, observed_at=now)

    events = data.get("value") if isinstance(data.get("value"), list) else []
    signin_accessible = False
    try:
        si = await _graph_get_json(http, f"{GRAPH_BASE_URL}/auditLogs/signIns?$top=1&$select=id,createdDateTime", access_token)
        signin_accessible = isinstance(si.get("value"), list)
    except Exception:
        signin_accessible = False

    if events:
        latest_ts = str((events[0] or {}).get("activityDateTime") or "")[:40]
        return _make_check(
            key, title=title, status="pass", reason_code="audit_logs_active",
            summary="Entra directory audit logs are active and returning recent events.",
            resources_evaluated=1, resources_failing=0,
            evidence={"directory_audits_active": True, "signin_logs_accessible": signin_accessible,
                      "latest_event_at": latest_ts},
            remediation_hint=hint, observed_at=now,
        )
    return _make_check(
        key, title=title, status="fail", reason_code="no_audit_events",
        summary="Entra directory audit log query succeeded but returned zero recent events.",
        resources_evaluated=1, resources_failing=1,
        evidence={"directory_audits_active": False, "signin_logs_accessible": signin_accessible},
        remediation_hint=hint, observed_at=now,
    )


# ── Main Microsoft 365 job entry point ─────────────────────────────────────
async def collect_m365(
    job: contracts.PostureJob,
    *,
    private_keys_spec: str,
    transport: Optional[httpx.AsyncBaseTransport] = None,
) -> contracts.RunCompletionPayload:
    if job.provider != "microsoft_365":
        raise CollectorError("invalid_provider", "Microsoft 365 collector received a non-M365 job.", permanent=True)
    cfg = job.config or {}
    tenant_id = _strict_uuid(cfg.get("tenant_id"), "tenant_id")
    client_id = _strict_uuid(cfg.get("client_id"), "client_id")
    if not job.secret_ciphertext:
        raise CollectorError("missing_secret", "Microsoft 365 job is missing its sealed client secret.", permanent=True)

    try:
        client_secret = crypto.unseal_secret(
            job.secret_ciphertext,
            org_id=job.organization_id,
            connection_id=job.connection_id,
            provider="microsoft_365",
            private_keys_spec=private_keys_spec,
        )
    except (crypto.PostureSealError, crypto.PostureCryptoNotConfigured) as exc:
        raise CollectorError(
            "secret_unseal_failed",
            "Could not unseal the stored Microsoft 365 client secret. Rotate the secret or verify worker unsealing keys.",
            permanent=True,
        ) from exc

    access_token: Optional[str] = None
    timeout = httpx.Timeout(job.limits.api_timeout_seconds)
    try:
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=False, transport=transport) as http:
            access_token = await _fetch_oauth_token(
                http, tenant_id=tenant_id, client_id=client_id, client_secret=client_secret
            )
            # Wipe secret reference immediately once OAuth token is obtained.
            client_secret = ""

            # Verify tenant identity via /v1.0/organization before running any checks.
            try:
                org_data = await _graph_get_json(http, f"{GRAPH_BASE_URL}/organization?$select=id", access_token)
            except _GraphHttpError as exc:
                if exc.status_code == 403:
                    raise CollectorError(
                        "missing_read_permissions",
                        "Microsoft Graph denied Organization.Read.All. Grant admin consent to the required read-only permissions.",
                        permanent=True,
                    ) from exc
                raise CollectorError(
                    "graph_verification_failed",
                    f"Microsoft Graph organization check failed (HTTP {exc.status_code}).",
                    permanent=False,
                ) from exc

            orgs = org_data.get("value") if isinstance(org_data.get("value"), list) else []
            verified_tenant = str((orgs[0] or {}).get("id") or "").strip().lower() if orgs else ""
            if verified_tenant != tenant_id.lower():
                raise CollectorError(
                    "account_mismatch",
                    "Microsoft Graph organization ID does not match the configured Entra Tenant ID.",
                    permanent=True,
                )

            if job.kind == "test":
                return contracts.RunCompletionPayload(verified_account_id=verified_tenant, checks=[])

            now = datetime.now(timezone.utc)
            checks: List[contracts.CheckResultInput] = []
            checks.extend(await _check_mfa_registration(http, access_token, now))
            checks.extend(await _check_security_defaults_and_ca(http, access_token, now))
            checks.append(await _check_global_admin_count(http, access_token, now))
            checks.append(await _check_guest_invite_restricted(http, access_token, now))
            checks.append(await _check_audit_logs_accessible(http, access_token, now))
            return contracts.RunCompletionPayload(verified_account_id=verified_tenant, checks=checks)
    finally:
        client_secret = ""
        access_token = None
