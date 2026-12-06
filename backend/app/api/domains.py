"""
Cyphward Domains API Router
Manages enterprise domains, cryptographic DNS TXT verification tokens, and verification status.
Only VERIFIED domains may enter the scanning pipeline (spec §10, §40).
"""
import re
from fastapi import APIRouter, HTTPException, Depends
from pydantic import BaseModel
from typing import List, Dict, Any, Optional
import psycopg

from backend.app.core import database
from backend.app.core.database import execute_one, execute_query
from backend.app.core.rate_limit import check_rate_limit
from backend.app.scanner.domain_verifier import (
    generate_verification_token,
    is_public_suffix,
    registrable_parent_zone,
    verify_domain_dns_txt,
)
from backend.app.core.auth import get_current_org, require_admin, log_audit, membership_role
from backend.app.core.suspension import require_active_admin
from backend.app.billing.subscriptions import resolve_plan
from backend.app.core.plans import require_quota, usage_for_org

router = APIRouter(prefix="/api/v1/domains", tags=["Domains"])

# Strict ASCII LDH DNS label & non-numeric TLD (rejects IPv4 literals, numeric
# TLDs, and Unicode homographs before storing or querying DNS).
_ASCII_LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
_ASCII_TLD_RE = re.compile(r"^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$")

# DNS verification fan-out budgets (PostgreSQL-backed, review M6).
_VERIFY_DOMAIN_MAX = 15
_VERIFY_ORG_MAX = 40
_VERIFY_WINDOW_SECONDS = 300


def _validate_domain_name(raw: str) -> str:
    domain_clean = (raw or "").strip().lower()
    if "://" in domain_clean:
        domain_clean = domain_clean.split("://", 1)[1]
    domain_clean = domain_clean.split("/")[0].split("?")[0].split("#")[0].split(":")[0].rstrip(".")

    labels = domain_clean.split(".") if domain_clean else []
    if (
        not domain_clean
        or len(labels) < 2
        or len(domain_clean) > 253
        or not all(_ASCII_LABEL_RE.match(label) for label in labels)
        or not _ASCII_TLD_RE.match(labels[-1])
        or is_public_suffix(domain_clean)
    ):
        raise HTTPException(
            status_code=400,
            detail=f"Invalid domain name '{raw}'. Please provide a valid registrable domain name.",
        )
    return domain_clean


class AddDomainRequest(BaseModel):
    domain: str


class AddHostRequest(BaseModel):
    hostname: str


def _normalize_hostname(raw: str) -> str:
    host = (raw or "").strip().lower()
    for prefix in ("https://", "http://"):
        if host.startswith(prefix):
            host = host[len(prefix):]
    host = host.split("/")[0].split(":")[0].rstrip(".")
    if not host or "." not in host or " " in host or len(host) > 253:
        raise HTTPException(status_code=400, detail=f"Invalid hostname '{raw}'.")
    if any(not (ch.isalnum() or ch in "-.") for ch in host):
        raise HTTPException(status_code=400, detail=f"Invalid hostname '{raw}'.")
    return host


def _get_owned_domain(domain_id: str, org_id: str) -> Dict[str, Any]:
    domain = execute_one(
        "SELECT * FROM domains WHERE id = %s AND org_id = %s", (domain_id, org_id)
    )
    if not domain:
        raise HTTPException(status_code=404, detail="Domain not found.")
    return domain


@router.get("/{domain_id}/hosts")
def list_monitored_hosts(
    domain_id: str,
    org: Dict[str, Any] = Depends(get_current_org),
) -> Dict[str, Any]:
    """Owner-registered hosts for a domain (probed every scan)."""
    _get_owned_domain(domain_id, org["id"])
    rows = execute_query(
        "SELECT id, hostname, created_at FROM monitored_hosts "
        "WHERE org_id = %s AND domain_id = %s ORDER BY hostname ASC",
        (org["id"], domain_id),
    )
    return {"hosts": rows or []}


@router.post("/{domain_id}/hosts", status_code=201)
def add_monitored_host(
    domain_id: str,
    req: AddHostRequest,
    org: Dict[str, Any] = Depends(require_active_admin),
) -> Dict[str, Any]:
    """Register a hostname under a VERIFIED domain (admin/owner).

    The name must be the domain itself or its subdomain — never anything
    outside the tenant's verified scope. Shares the plan's domain budget.
    """
    domain = _get_owned_domain(domain_id, org["id"])
    if domain["verification_status"] != "verified":
        raise HTTPException(
            status_code=400,
            detail="Verify the domain before registering hosts for it.",
        )
    hostname = _normalize_hostname(req.hostname)
    apex = domain["domain"].strip().lower()
    if hostname != apex and not hostname.endswith("." + apex):
        raise HTTPException(
            status_code=400,
            detail=f"'{hostname}' is outside the verified scope of {apex}.",
        )
    existing = execute_one(
        "SELECT id FROM monitored_hosts WHERE org_id = %s AND hostname = %s",
        (org["id"], hostname),
    )
    if existing:
        raise HTTPException(status_code=400, detail=f"{hostname} is already registered.")
    usage = usage_for_org(str(org["id"]))
    sub = execute_one("SELECT * FROM subscriptions WHERE org_id = %s", (str(org["id"]),))
    ent = resolve_plan(org, sub)
    limit = ent.get("max_domains")
    if limit is not None and usage["domains"] + len(
        execute_query(
            "SELECT id FROM monitored_hosts WHERE org_id = %s", (org["id"],)
        ) or []
    ) >= limit:
        raise HTTPException(
            status_code=402,
            detail=f"Domain budget reached for the {ent['label']} plan "
                   f"({usage['domains']} domains, limit {limit}).",
        )
    row = execute_one(
        """
        INSERT INTO monitored_hosts (org_id, domain_id, hostname, added_by)
        VALUES (%s, %s, %s, %s)
        RETURNING id, hostname, created_at
        """,
        (org["id"], domain_id, hostname, org.get("current_user_id")),
    )
    log_audit(org["id"], org.get("current_user_id"), "domain.host_registered",
              "monitored_host", str(row["id"]), {"hostname": hostname})
    return {"host": row}


@router.delete("/{domain_id}/hosts/{host_id}")
def remove_monitored_host(
    domain_id: str,
    host_id: str,
    org: Dict[str, Any] = Depends(require_active_admin),
) -> Dict[str, Any]:
    """Remove a registered host (admin/owner)."""
    _get_owned_domain(domain_id, org["id"])
    deleted = execute_one(
        "DELETE FROM monitored_hosts WHERE id = %s AND org_id = %s AND domain_id = %s RETURNING id",
        (host_id, org["id"], domain_id),
    )
    if not deleted:
        raise HTTPException(status_code=404, detail="Registered host not found.")
    log_audit(org["id"], org.get("current_user_id"), "domain.host_removed",
              "monitored_host", str(host_id), {})
    return {"removed": True}


@router.get("")
def list_domains(org: Dict[str, Any] = Depends(get_current_org)) -> List[Dict[str, Any]]:
    """List all registered domains with verification status and asset telemetry."""
    domains = execute_query("""
        SELECT d.*,
               COUNT(DISTINCT a.id) as asset_count,
               COUNT(DISTINCT s.id) as scan_count
        FROM domains d
        LEFT JOIN assets a ON a.domain_id = d.id
        LEFT JOIN scans s ON s.domain_id = d.id
        WHERE d.org_id = %s
        GROUP BY d.id
        ORDER BY d.created_at ASC
    """, (org["id"],))

    return domains


@router.post("")
def add_domain(
    req: AddDomainRequest,
    org: Dict[str, Any] = Depends(require_active_admin),
) -> Dict[str, Any]:
    """Register a new domain and generate a sovereign DNS TXT verification token."""
    domain_clean = _validate_domain_name(req.domain)

    token = generate_verification_token()

    existing = execute_one(
        "SELECT id FROM domains WHERE org_id = %s AND lower(domain) = %s",
        (org["id"], domain_clean),
    )
    if existing:
        raise HTTPException(status_code=400, detail=f"Domain {domain_clean} is already added.")

    # One verified domain, one organisation: an unverified pending claim from an
    # abandoned workspace must never block the real owner from registering and
    # proving DNS control. The message does not say who holds a verified domain.
    held_elsewhere = execute_one(
        "SELECT id FROM domains WHERE lower(domain) = %s AND verification_status = 'verified' AND org_id <> %s",
        (domain_clean, org["id"]),
    )
    if held_elsewhere:
        raise HTTPException(status_code=409, detail=(
            f"{domain_clean} is already registered on Cyphward. "
            "If you believe it belongs to you, contact security@cyphward.com."
        ))

    # Plan entitlement: domain-count limit (review P1 line 33).
    require_quota(org, "domains")

    try:
        created = execute_one("""
            INSERT INTO domains (org_id, domain, verification_status, verification_token)
            VALUES (%s, %s, 'pending', %s)
            RETURNING *;
        """, (org["id"], domain_clean, token))
    except psycopg.errors.UniqueViolation:
        raise HTTPException(status_code=400, detail=f"Domain {domain_clean} is already added.")

    log_audit(org["id"], org.get("current_user_id"), "domain.added", "domain", str(created["id"]),
              {"domain": domain_clean})

    parent_zone = registrable_parent_zone(domain_clean)
    if parent_zone and domain_clean.endswith(f".{parent_zone}"):
        sub_prefix = domain_clean[: -(len(parent_zone) + 1)]
        relative_host = f"_cyphward.{sub_prefix}"
        suggested_zone = parent_zone
    else:
        relative_host = "_cyphward"
        suggested_zone = domain_clean

    return {
        "message": f"Domain {domain_clean} added. Configure DNS TXT record to complete verification.",
        "domain": created,
        "dns_instructions": {
            "record_type": "TXT",
            "zone": suggested_zone,
            # Relative host for the suggested DNS zone (e.g. `_cyphward` for
            # root domains, `_cyphward.www` for `www.example.com` in `example.com`).
            "host": relative_host,
            "full_name": f"_cyphward.{domain_clean}",
            "value": f"cyphward-verification={token}",
            "ttl": 300,
        }
    }


@router.post("/{domain_id}/verify")
async def verify_domain(
    domain_id: str,
    org: Dict[str, Any] = Depends(require_active_admin),
) -> Dict[str, Any]:
    """Perform real DNS TXT verification for domain ownership (no simulation paths)."""
    domain_row = execute_one(
        "SELECT * FROM domains WHERE id = %s AND org_id = %s",
        (domain_id, org["id"]),
    )
    if not domain_row:
        raise HTTPException(status_code=404, detail="Domain not found.")

    domain_name = domain_row["domain"]
    domain_lower = domain_name.strip().lower()
    token = domain_row["verification_token"]

    if domain_row["verification_status"] == "verified" and domain_row.get("revoked_at") is None:
        return {
            "status": "verified",
            "message": f"Domain {domain_name} is already verified.",
            "details": {"domain": domain_name, "verified": True},
        }

    if domain_row["verification_status"] in ("revoked", "expired") or domain_row.get("revoked_at") is not None:
        raise HTTPException(
            status_code=409,
            detail=f"{domain_name} can no longer be verified from this entry. Remove it and add it again if you control this domain.",
        )

    verified_elsewhere = execute_one(
        "SELECT id FROM domains WHERE lower(domain) = %s AND verification_status = 'verified' AND org_id <> %s",
        (domain_lower, org["id"]),
    )
    if verified_elsewhere:
        raise HTTPException(
            status_code=409,
            detail=(
                f"{domain_name} is already registered on Cyphward. "
                "If you believe it belongs to you, contact security@cyphward.com."
            ),
        )

    # Bound DNS/DoH fan-out per domain and per workspace before network calls.
    check_rate_limit(f"domain-verify:{org['id']}:{domain_id}", _VERIFY_DOMAIN_MAX, _VERIFY_WINDOW_SECONDS)
    check_rate_limit(f"domain-verify-org:{org['id']}", _VERIFY_ORG_MAX, _VERIFY_WINDOW_SECONDS)

    check_result = await verify_domain_dns_txt(domain_name, token)
    is_verified = bool(check_result.get("verified"))

    if is_verified:
        try:
            with database.get_db() as conn:
                with conn.transaction():
                    # Serialize verification commits per domain across orgs so
                    # concurrent verifiers never deadlock on heap/index locks.
                    conn.execute(
                        "SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))",
                        (f"domain-verify:{domain_lower}",),
                    )
                    still_taken = conn.execute(
                        "SELECT id FROM domains WHERE lower(domain) = %s AND verification_status = 'verified' AND org_id <> %s",
                        (domain_lower, org["id"]),
                    ).fetchone()
                    if still_taken:
                        raise HTTPException(
                            status_code=409,
                            detail=(
                                f"{domain_name} is already registered on Cyphward. "
                                "If you believe it belongs to you, contact security@cyphward.com."
                            ),
                        )
                    updated = conn.execute(
                        """
                        UPDATE domains
                        SET verification_status = 'verified', verified_at = now(), updated_at = now()
                        WHERE id = %s AND org_id = %s
                          AND verification_status = 'pending' AND revoked_at IS NULL
                        RETURNING id
                        """,
                        (domain_id, org["id"]),
                    ).fetchone()
                    if not updated:
                        current = conn.execute(
                            "SELECT verification_status, revoked_at FROM domains WHERE id = %s AND org_id = %s",
                            (domain_id, org["id"]),
                        ).fetchone()
                        if not current:
                            raise HTTPException(status_code=404, detail="Domain not found.")
                        if current.get("verification_status") == "verified" and current.get("revoked_at") is None:
                            return {
                                "status": "verified",
                                "message": f"Domain {domain_name} is already verified.",
                                "details": check_result,
                            }
                        raise HTTPException(
                            status_code=409,
                            detail=f"{domain_name} can no longer be verified from this entry. Remove it and add it again if you control this domain.",
                        )
                    # Revoke any competing unverified claims in other workspaces.
                    conn.execute(
                        """
                        UPDATE domains
                        SET verification_status = 'revoked', revoked_at = now(), updated_at = now()
                        WHERE lower(domain) = %s AND org_id <> %s
                          AND verification_status = 'pending' AND revoked_at IS NULL
                        """,
                        (domain_lower, org["id"]),
                    )
        except psycopg.errors.UniqueViolation:
            raise HTTPException(
                status_code=409,
                detail=(
                    f"{domain_name} is already registered on Cyphward. "
                    "If you believe it belongs to you, contact security@cyphward.com."
                ),
            )

        log_audit(org["id"], org.get("current_user_id"), "domain.verified", "domain", domain_id,
                  {"domain": domain_name, "matched_host": check_result.get("matched_host")})

        return {
            "status": "verified",
            "message": f"Domain {domain_name} verified successfully!",
            "details": check_result
        }

    # Touch updated_at only if the row is still pending & unrevoked so a slow
    # failed lookup can never downgrade a concurrent verify or resurrect a revoke.
    execute_query(
        """
        UPDATE domains
        SET updated_at = now()
        WHERE id = %s AND org_id = %s
          AND verification_status = 'pending' AND revoked_at IS NULL
        """,
        (domain_id, org["id"]),
    )
    primary_host = (check_result.get("hosts_checked") or [f"_cyphward.{domain_name}"])[0]
    return {
        "status": "pending",
        "message": f"We didn't find the verification TXT record at {primary_host} yet. Check the record name and value, then try again in a few minutes.",
        "details": check_result
    }


@router.delete("/{domain_id}")
def delete_domain(domain_id: str, org: Dict[str, Any] = Depends(require_active_admin)) -> Dict[str, Any]:
    """Delete a domain and associated assets (admin/owner only)."""
    deleted = execute_one(
        "DELETE FROM domains WHERE id = %s AND org_id = %s RETURNING id, domain",
        (domain_id, org["id"]),
    )
    if not deleted:
        raise HTTPException(status_code=404, detail="Domain not found.")

    log_audit(org["id"], org.get("current_user_id"), "domain.deleted", "domain", domain_id,
              {"domain": deleted.get("domain")})
    return {"message": "Domain removed."}
