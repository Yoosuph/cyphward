"""Customer workspace API for Cloud Security (read-only AWS & Microsoft 365 checks).

Gated behind:
- Feature flag: INTERNAL_POSTURE_ENABLED (404 when off).
- Plan gate: Scale and Enterprise plans (403 on Starter and Growth) — except
  DELETE /connections/{id}, which stays open for any admin (even on downgraded plans or
  while suspended) so customers can always disconnect and wipe stored credentials.
- Suspension gate: all other mutations use `require_active_admin` (403 while suspended).
- Strict secret isolation: client secrets use `SecretStr`, are sealed asymmetrically
  with POSTURE_SEAL_PUBLIC_KEY, and are never returned on any response.
"""
from datetime import datetime
from typing import Annotated, Any, Dict, List, Literal, Optional, Union

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field, SecretStr

from backend.app.compliance import status as compliance_status
from backend.app.core import config
from backend.app.core.auth import get_current_org, require_admin
from backend.app.core.rate_limit import check_rate_limit
from backend.app.core.suspension import require_active_admin
from backend.app.posture import contracts, store

router = APIRouter(prefix="/api/v1/posture", tags=["Cloud Security"])

SCALE_DETAIL = "Cloud Security (AWS and Microsoft 365) is part of the Scale and Enterprise plans."
_PREPARE_LIMIT_PER_HOUR = 30
_WRITE_LIMIT_PER_HOUR = 60


def _require_enabled(org: Dict[str, Any]) -> None:
    if not config.INTERNAL_POSTURE_ENABLED:
        raise HTTPException(404, "Not found.")


def _require_enabled_and_plan(org: Dict[str, Any]) -> int:
    """Ensure feature flag is ON and org holds Scale/Enterprise Cloud Security entitlement.

    Resolves entitlements once per request and returns the effective connection limit (>0)
    so callers never perform a second TOCTOU subscription lookup.
    """
    _require_enabled(org)
    limit = compliance_status.cloud_connection_limit(org)
    if limit <= 0:
        raise HTTPException(403, SCALE_DETAIL)
    return limit


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class CreateAwsConnectionBody(_Strict):
    provider: Literal["aws"]
    display_name: str = Field(min_length=2, max_length=100)
    role_arn: str = Field(min_length=20, max_length=600)
    regions: List[str] = Field(min_length=1, max_length=contracts.MAX_AWS_REGIONS)
    prepare_token: str = Field(min_length=32, max_length=2048)


class CreateM365ConnectionBody(_Strict):
    provider: Literal["microsoft_365"]
    display_name: str = Field(min_length=2, max_length=100)
    tenant_id: str = Field(min_length=32, max_length=64)
    client_id: str = Field(min_length=32, max_length=64)
    client_secret: SecretStr = Field(min_length=8, max_length=512)
    secret_expires_at: Optional[datetime] = None


CreateConnectionBody = Annotated[
    Union[CreateAwsConnectionBody, CreateM365ConnectionBody],
    Field(discriminator="provider"),
]


class UpdateConnectionBody(_Strict):
    display_name: Optional[str] = Field(default=None, min_length=2, max_length=100)
    regions: Optional[List[str]] = Field(default=None, min_length=1, max_length=contracts.MAX_AWS_REGIONS)
    client_secret: Optional[SecretStr] = Field(default=None, min_length=8, max_length=512)
    secret_expires_at: Optional[datetime] = None
    clear_secret_expiry: bool = False


@router.get("/providers")
def list_providers(org: Dict[str, Any] = Depends(get_current_org)) -> Dict[str, Any]:
    """Return supported read-only posture providers and minimal permission profiles."""
    max_conns = _require_enabled_and_plan(org)
    aws_configured = False
    if config.POSTURE_COLLECTOR_AWS_PRINCIPAL_ARN:
        try:
            contracts.parse_aws_principal_account_id(config.POSTURE_COLLECTOR_AWS_PRINCIPAL_ARN)
            aws_configured = True
        except ValueError:
            aws_configured = False
    return {
        "providers": [
            {
                "id": "aws",
                "name": "Amazon Web Services (AWS)",
                "auth_mode": "cross_account_assume_role",
                "requires_static_secret": False,
                "configured": aws_configured,
                "collector_principal_arn": config.POSTURE_COLLECTOR_AWS_PRINCIPAL_ARN if aws_configured else None,
                "allowed_regions": sorted(contracts.AWS_ALLOWED_REGIONS),
                "max_regions": contracts.MAX_AWS_REGIONS,
                "minimal_iam_policy": contracts.AWS_MINIMAL_IAM_POLICY,
                "checks": [k for k, v in contracts.CHECK_CATALOG.items() if v["provider"] == "aws"],
            },
            {
                "id": "microsoft_365",
                "name": "Microsoft 365 / Entra ID",
                "auth_mode": "single_tenant_app_registration",
                "requires_static_secret": True,
                "configured": bool(config.POSTURE_SEAL_PUBLIC_KEY),
                "required_permissions": list(contracts.M365_REQUIRED_GRAPH_PERMISSIONS),
                "checks": [k for k, v in contracts.CHECK_CATALOG.items() if v["provider"] == "microsoft_365"],
            },
        ],
        "max_connections_per_org": max_conns,
    }


@router.post("/connections/aws/prepare")
def prepare_aws_connection(org: Dict[str, Any] = Depends(require_active_admin)) -> Dict[str, Any]:
    """Mint a server-generated ExternalId and Trust Policy for a new AWS AssumeRole connection."""
    _require_enabled_and_plan(org)
    check_rate_limit(f"posture-prepare:{org['id']}", _PREPARE_LIMIT_PER_HOUR, 3600)
    return store.prepare_aws_connection(str(org["id"]))


@router.get("/connections")
def list_connections(
    include_disconnected: bool = Query(default=False),
    org: Dict[str, Any] = Depends(get_current_org),
) -> Dict[str, Any]:
    max_conns = _require_enabled_and_plan(org)
    items = store.list_connections(str(org["id"]), include_disconnected=include_disconnected)
    return {"connections": items, "max_connections_per_org": max_conns}


@router.post("/connections", status_code=201)
def create_connection(
    body: CreateConnectionBody,
    org: Dict[str, Any] = Depends(require_active_admin),
) -> Dict[str, Any]:
    """Create a read-only AWS or Microsoft 365 connection and enqueue an initial connectivity test."""
    max_conns = _require_enabled_and_plan(org)
    check_rate_limit(f"posture-write:{org['id']}", _WRITE_LIMIT_PER_HOUR, 3600)
    org_id = str(org["id"])
    user_id = str(org["current_user_id"]) if org.get("current_user_id") else None
    if isinstance(body, CreateAwsConnectionBody):
        return store.create_aws_connection(
            org_id,
            user_id,
            display_name=body.display_name,
            role_arn=body.role_arn,
            regions=body.regions,
            prepare_token=body.prepare_token,
            max_connections=max_conns,
        )
    return store.create_m365_connection(
        org_id,
        user_id,
        display_name=body.display_name,
        tenant_id=body.tenant_id,
        client_id=body.client_id,
        client_secret=body.client_secret.get_secret_value(),
        secret_expires_at=body.secret_expires_at,
        max_connections=max_conns,
    )


@router.patch("/connections/{connection_id}")
def update_connection(
    connection_id: str,
    body: UpdateConnectionBody,
    org: Dict[str, Any] = Depends(require_active_admin),
) -> Dict[str, Any]:
    """Update non-immutable fields (display name, AWS regions, or rotate M365 client secret)."""
    _require_enabled_and_plan(org)
    check_rate_limit(f"posture-write:{org['id']}", _WRITE_LIMIT_PER_HOUR, 3600)
    user_id = str(org["current_user_id"]) if org.get("current_user_id") else None
    updated = store.update_connection(
        str(org["id"]),
        connection_id,
        user_id,
        display_name=body.display_name,
        regions=body.regions,
        client_secret=body.client_secret.get_secret_value() if body.client_secret is not None else None,
        secret_expires_at=body.secret_expires_at,
        clear_secret_expiry=body.clear_secret_expiry,
    )
    return {"connection": updated}


@router.delete("/connections/{connection_id}")
def disconnect_connection(
    connection_id: str,
    org: Dict[str, Any] = Depends(require_admin),
) -> Dict[str, Any]:
    """Protective action: disconnect a connection, wipe any sealed secret, and cancel active runs.

    Intentionally remains open on downgraded/lapsed plans and while suspended (matching
    revoking reviewer grants and cancelling subscriptions) so customers can always revoke
    cloud/identity access and wipe stored credentials.
    """
    _require_enabled(org)
    user_id = str(org["current_user_id"]) if org.get("current_user_id") else None
    return store.disconnect_connection(str(org["id"]), connection_id, user_id)


@router.post("/connections/{connection_id}/test", status_code=202)
def enqueue_test_run(
    connection_id: str,
    org: Dict[str, Any] = Depends(require_active_admin),
) -> Dict[str, Any]:
    """Queue a connectivity and read-only permission check on the isolated posture worker."""
    _require_enabled_and_plan(org)
    check_rate_limit(f"posture-write:{org['id']}", _WRITE_LIMIT_PER_HOUR, 3600)
    user_id = str(org["current_user_id"]) if org.get("current_user_id") else None
    run = store.enqueue_run(str(org["id"]), connection_id, "test", trigger_source="manual", user_id=user_id)
    return {"run": run}


@router.post("/connections/{connection_id}/collect", status_code=202)
def enqueue_collect_run(
    connection_id: str,
    org: Dict[str, Any] = Depends(require_active_admin),
) -> Dict[str, Any]:
    """Queue a full read-only posture collection run on the isolated posture worker."""
    _require_enabled_and_plan(org)
    check_rate_limit(f"posture-write:{org['id']}", _WRITE_LIMIT_PER_HOUR, 3600)
    user_id = str(org["current_user_id"]) if org.get("current_user_id") else None
    run = store.enqueue_run(str(org["id"]), connection_id, "collect", trigger_source="manual", user_id=user_id)
    return {"run": run}


@router.get("/overview")
def posture_overview(
    provider: Optional[contracts.ProviderName] = Query(default=None),
    status: Optional[contracts.CheckStatus] = Query(default=None),
    severity: Optional[contracts.CheckSeverity] = Query(default=None),
    org: Dict[str, Any] = Depends(get_current_org),
) -> Dict[str, Any]:
    """Aggregate posture summary and latest observed check results across active connections."""
    _require_enabled_and_plan(org)
    return store.get_overview(str(org["id"]), provider=provider, status=status, severity=severity)


@router.get("/runs/{run_id}")
def get_posture_run(
    run_id: str,
    org: Dict[str, Any] = Depends(get_current_org),
) -> Dict[str, Any]:
    """Inspect a specific posture test or collection run and its append-only check results."""
    _require_enabled_and_plan(org)
    return store.get_run(str(org["id"]), run_id)
