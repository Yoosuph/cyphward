"""
Cyphward Domain Verification Worker
Generates secure domain verification tokens and performs DNS TXT record validation.
"""
import asyncio
import re
import secrets
from typing import Dict, List, Optional, Tuple

import httpx
try:
    import dns.resolver
except ImportError:
    dns = None

try:
    from publicsuffixlist import PublicSuffixList
    _PSL: Optional[PublicSuffixList] = PublicSuffixList(accept_unknown=True)
except ImportError:
    _PSL = None

# Additional multi-tenant cloud, PaaS, and free/dynamic DNS suffixes not all
# listed in Mozilla's PSL Private section. Never treat these as a single-owner
# parent zone or accept them as a registrable customer domain.
_EXTRA_SHARED_SUFFIXES = frozenset({
    # Free / dynamic DNS services where unrelated users register subdomains
    "mooo.com", "us.to", "uk.to", "crabdance.com", "chickenkiller.com",
    "strangled.net", "ignorelist.com", "jumpingcrab.com", "twilightparadox.com",
    "no-ip.org", "no-ip.biz", "no-ip.info", "hopto.org", "zapto.org",
    "sytes.net", "ddns.net", "myftp.org", "servehttp.com", "servegame.com",
    "dynu.net", "dynu.com", "duckdns.org", "freedns.afraid.org",
    "is-a.dev", "js.org", "pp.ua", "eu.org", "cloudns.nz", "cloudns.ch",
    "cloudns.be", "cloudns.org", "cloudns.asia",
    # Cloud / PaaS hosting suffixes (including multi-label cloud regions)
    "cloudapp.azure.com", "azurewebsites.net", "azurestaticapps.net",
    "azurecontainerapps.io", "cloudfront.net", "amazonaws.com",
    "s3.amazonaws.com", "elb.amazonaws.com", "amplifyapp.com",
    "vercel.app", "netlify.app", "pages.dev", "workers.dev", "r2.dev",
    "github.io", "gitlab.io", "herokuapp.com", "onrender.com", "fly.dev",
    "web.app", "firebaseapp.com", "appspot.com", "run.app", "koyeb.app",
    "webflow.io", "framer.app", "deno.dev", "supabase.co",
    "pythonanywhere.com", "railway.app", "up.railway.app",
    "repl.co", "replit.app", "glitch.me", "surge.sh",
    "myshopify.com", "squarespace.com", "wixsite.com", "wordpress.com",
    "blogspot.com", "ngrok.io", "ngrok.app", "ngrok-free.app",
    "trycloudflare.com", "ondigitalocean.app",
})

# Wildcard multi-label cloud suffixes where `<region>.<suffix>` is also shared
# (s3.<region>.amazonaws.com and execute-api.<region>.amazonaws.com are already
# covered by Mozilla PSL; legacy `<bucket>.s3.amazonaws.com` and
# `<app>.ondigitalocean.app` use the exact suffix set above).
_EXTRA_WILDCARD_SUFFIXES = frozenset({
    "cloudapp.azure.com",
    "elb.amazonaws.com",
    "compute.amazonaws.com",
})

_DOH_ENDPOINTS = (
    "https://cloudflare-dns.com/dns-query",
    "https://dns.google/resolve",
)

# Minimum core hex/token length required before matching any DNS TXT value.
_MIN_RAW_TOKEN_LEN = 12


def generate_verification_token() -> str:
    """Generate a unique 128-bit verification token for domain ownership proof."""
    return f"cyphward-verify-{secrets.token_hex(16)}"


def _matches_extra_shared_suffix(domain: str) -> Optional[str]:
    """Return the matched shared/dynamic suffix if `domain` is under one, else None."""
    labels = [p for p in domain.split(".") if p]
    # Check wildcard regional cloud suffixes first: <anything>.<wildcard_suffix>
    for wild in _EXTRA_WILDCARD_SUFFIXES:
        w_labels = wild.split(".")
        need = len(w_labels) + 1
        if len(labels) >= need and labels[-len(w_labels):] == w_labels:
            return ".".join(labels[-need:])
    # Check exact shared suffixes (longest match first)
    for n in range(min(4, len(labels)), 1, -1):
        cand = ".".join(labels[-n:])
        if cand in _EXTRA_SHARED_SUFFIXES:
            return cand
    return None


def _effective_public_suffix_labels(clean: str) -> int:
    """Return the most restrictive (longest) public/shared suffix label count.

    Takes the maximum of Mozilla's Public Suffix List (ICANN + Private) and our
    extra shared/dynamic-DNS and wildcard cloud suffix list, so a broader entry
    (e.g. `amazonaws.com`) can never weaken a more specific PSL entry
    (e.g. `s3.us-east-1.amazonaws.com`).
    """
    labels = [p for p in clean.split(".") if p]
    if not labels:
        return 0
    best = 1
    if _PSL is not None:
        psl_suffix = _PSL.publicsuffix(clean)
        if psl_suffix:
            best = max(best, len([p for p in psl_suffix.split(".") if p]))
    extra = _matches_extra_shared_suffix(clean)
    if extra:
        best = max(best, len([p for p in extra.split(".") if p]))
    return best


def is_public_suffix(domain: str) -> bool:
    """True when `domain` itself is a TLD, public suffix, or shared hosting suffix."""
    clean = (domain or "").strip().lower().rstrip(".")
    labels = [p for p in clean.split(".") if p]
    if len(labels) < 2:
        return True
    return len(labels) <= _effective_public_suffix_labels(clean)


def registrable_parent_zone(domain: str) -> Optional[str]:
    """Return the registrable parent zone when `domain` is a subdomain, else None.

    Uses the Mozilla Public Suffix List (ICANN + Private sections) plus extra
    shared/dynamic DNS and regional cloud suffix guards. Never returns a TLD,
    public suffix, or shared hosting/dynamic DNS domain.
    """
    clean = (domain or "").strip().lower().rstrip(".")
    labels = [part for part in clean.split(".") if part]
    if len(labels) < 3:
        return None
    suffix_labels = _effective_public_suffix_labels(clean)
    root_labels = suffix_labels + 1
    if len(labels) <= root_labels:
        return None
    return ".".join(labels[-root_labels:])


def _clean_txt_value(raw: str) -> str:
    val = (raw or "").strip()
    if not val:
        return ""
    # Join RFC 1035 multi-chunk TXT strings returned by DoH (e.g. '"part1" "part2"').
    if val.startswith('"') and val.endswith('"'):
        val = re.sub(r'"\s+"', "", val[1:-1])
    return val.strip().strip("\"'")


def _query_dnspython(host: str) -> List[str]:
    if not dns:
        return []
    found: List[str] = []
    try:
        resolver = dns.resolver.Resolver()
        resolver.timeout = 2.5
        resolver.lifetime = 3.0
        # Use absolute FQDN + search=False so container search domains (ndots)
        # never hijack lookups or burn the resolver timeout.
        fqdn = host if host.endswith(".") else f"{host}."
        answers = resolver.resolve(fqdn, "TXT", search=False)
        for rdata in answers:
            # Join all character-strings within a single TXT rdata record.
            joined = b"".join(rdata.strings).decode("utf-8", errors="ignore")
            txt = _clean_txt_value(joined)
            if txt and txt not in found:
                found.append(txt)
    except Exception:
        pass
    return found


async def _query_doh(client: httpx.AsyncClient, url: str, host: str) -> List[str]:
    found: List[str] = []
    try:
        resp = await client.get(
            url,
            params={"name": host, "type": "TXT"},
            headers={"accept": "application/dns-json"},
        )
        if resp.status_code == 200:
            data = resp.json()
            for ans in data.get("Answer", []):
                # Strictly accept TXT records (DNS type 16); never treat CNAME
                # targets (type 5) or other record types as TXT values.
                if ans.get("type") != 16:
                    continue
                txt = _clean_txt_value(str(ans.get("data", "")))
                if txt and txt not in found:
                    found.append(txt)
    except Exception:
        pass
    return found


async def _lookup_host_txt(client: httpx.AsyncClient, host: str) -> Tuple[str, List[str]]:
    tasks = [
        asyncio.to_thread(_query_dnspython, host),
        *(_query_doh(client, url, host) for url in _DOH_ENDPOINTS),
    ]
    results = await asyncio.gather(*tasks, return_exceptions=True)
    merged: List[str] = []
    for res in results:
        if isinstance(res, list):
            for txt in res:
                if txt and txt not in merged:
                    merged.append(txt)
    return host, merged


def _build_candidate_hosts(domain: str) -> List[str]:
    hosts: List[str] = []
    if domain.startswith("_cyphward."):
        hosts.append(domain)
        return hosts

    # 1. Recommended record name first (fastest happy path)
    hosts.append(f"_cyphward.{domain}")
    # 2. Apex / direct TXT record
    hosts.append(domain)

    parent = registrable_parent_zone(domain)
    if parent:
        # 3. For explicit `www.<registrable-domain>` only, accept proof on the
        #    registrable parent zone (`_cyphward.<parent>`). Restricting parent-
        #    zone fallback to `www.` prevents cross-tenant subdomain hijacking
        #    even on newly created/unlisted multi-tenant or dynamic-DNS domains.
        if domain == f"www.{parent}":
            hosts.append(f"_cyphward.{parent}")
        # 4. Registrar panels (e.g. Namecheap) append the parent zone to whatever
        #    is pasted in Host — pasting `_cyphward.www.example.com` produces
        #    `_cyphward.www.example.com.example.com` (preserves subdomain labels).
        hosts.append(f"_cyphward.{domain}.{parent}")

    # 5. Double-appended root zone paste (`_cyphward.<domain>.<domain>`)
    hosts.append(f"_cyphward.{domain}.{domain}")

    deduped: List[str] = []
    for h in hosts:
        if h not in deduped:
            deduped.append(h)
    return deduped


def _extract_raw_token(expected_token: str) -> str:
    val = (expected_token or "").strip()
    for prefix in ("cyphward-verification=", "cyphward-verify=", "cyphward="):
        if val.lower().startswith(prefix):
            val = val[len(prefix):]
    if val.lower().startswith("cyphward-verify-"):
        val = val[len("cyphward-verify-"):]
    return val.strip()


def _matches_token(record: str, expected_token: str, raw_token: str) -> bool:
    r_clean = (record or "").strip()
    expected = (expected_token or "").strip()
    raw = (raw_token or "").strip()
    # Fail closed on empty or short tokens (prevents "" in r_clean matching SPF).
    if not r_clean or not expected or len(raw) < _MIN_RAW_TOKEN_LEN:
        return False

    tokens_to_match = [expected]
    if raw not in tokens_to_match:
        tokens_to_match.append(raw)

    for tok in tokens_to_match:
        pattern = rf"(?:^|[\s;])(?:cyphward(?:-verification|-verify)?=)?{re.escape(tok)}(?:$|[\s;])"
        if re.search(pattern, r_clean, flags=re.IGNORECASE):
            return True
    return False


async def verify_domain_dns_txt(domain: str, expected_token: str) -> Dict[str, object]:
    """
    Verify ownership of a domain by querying its DNS TXT records.
    Checks `_cyphward.{domain}`, apex `{domain}`, `_cyphward.{parent}` strictly
    for `www.{parent}` on PSL-verified registrable domains, and common registrar
    double-appended host mistakes.
    Uses dnspython (off the event loop) plus Cloudflare & Google DoH fallbacks.
    """
    domain = (domain or "").strip().lower()
    if "://" in domain:
        domain = domain.split("://", 1)[1]
    domain = domain.split("/")[0].split("?")[0].split("#")[0].split(":")[0].rstrip(".")

    expected_token = (expected_token or "").strip()
    raw_token = _extract_raw_token(expected_token)

    # Fail closed before any network call if the expected token is missing/weak.
    if not domain or not expected_token or len(raw_token) < _MIN_RAW_TOKEN_LEN:
        return {
            "domain": domain,
            "verified": False,
            "expected_token": expected_token,
            "matched_host": None,
            "matched_record": None,
            "hosts_checked": [],
            "txt_records_observed": [],
        }

    hosts_to_query = _build_candidate_hosts(domain)
    records_found: List[str] = []
    hosts_checked: List[str] = []
    is_verified = False
    matched_record: Optional[str] = None
    matched_host: Optional[str] = None

    async with httpx.AsyncClient(timeout=4.0) as client:
        # Check the primary expected host first for fast verification on the happy path.
        primary_host = hosts_to_query[0]
        hosts_checked.append(primary_host)
        _, primary_records = await _lookup_host_txt(client, primary_host)
        for txt in primary_records:
            if txt not in records_found:
                records_found.append(txt)
            if not is_verified and _matches_token(txt, expected_token, raw_token):
                is_verified = True
                matched_record = txt.strip()
                matched_host = primary_host

        # Only fan out to fallback hosts if the primary host didn't match.
        if not is_verified and len(hosts_to_query) > 1:
            fallback_hosts = hosts_to_query[1:]
            hosts_checked.extend(fallback_hosts)
            results = await asyncio.gather(
                *(_lookup_host_txt(client, h) for h in fallback_hosts)
            )
            for host, host_records in results:
                for txt in host_records:
                    if txt not in records_found:
                        records_found.append(txt)
                    if not is_verified and _matches_token(txt, expected_token, raw_token):
                        is_verified = True
                        matched_record = txt.strip()
                        matched_host = host

    return {
        "domain": domain,
        "verified": is_verified,
        "expected_token": expected_token,
        "matched_host": matched_host,
        "matched_record": matched_record,
        "hosts_checked": hosts_checked,
        "txt_records_observed": records_found,
    }
