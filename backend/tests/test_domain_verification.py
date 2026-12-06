"""Tests for DNS TXT domain verification, PSL safety, TOCTOU guards, and cross-org uniqueness."""
import asyncio
import psycopg

from backend.app.scanner import domain_verifier
from backend.app.scanner.domain_verifier import (
    _build_candidate_hosts,
    _clean_txt_value,
    _matches_token,
    is_public_suffix,
    registrable_parent_zone,
    verify_domain_dns_txt,
)
from backend.tests.conftest import ADMI, CAROL, ORG_A, ORG_B


def _h(auth_headers, user_id, org_id):
    return {**auth_headers(user_id), "X-Organization-Id": org_id}


def test_registrable_parent_zone_and_public_suffixes():
    assert registrable_parent_zone("datagrid-ng.com") is None
    assert registrable_parent_zone("www.datagrid-ng.com") == "datagrid-ng.com"
    assert registrable_parent_zone("api.staging.datagrid-ng.com") == "datagrid-ng.com"

    # Multi-label African & international ccTLDs (via Mozilla PSL)
    assert registrable_parent_zone("acme.com.ng") is None
    assert registrable_parent_zone("www.acme.com.ng") == "acme.com.ng"
    assert registrable_parent_zone("bank.co.zm") is None
    assert registrable_parent_zone("www.bank.co.zm") == "bank.co.zm"
    assert registrable_parent_zone("portal.acme.co.uk") == "acme.co.uk"
    assert registrable_parent_zone("acme.co.uk") is None

    # Shared / dynamic DNS & 4-label regional cloud suffixes (review H4)
    assert registrable_parent_zone("my-app.vercel.app") is None
    assert registrable_parent_zone("www.my-app.vercel.app") == "my-app.vercel.app"
    assert registrable_parent_zone("victim.mooo.com") is None
    assert registrable_parent_zone("victim.is-a.dev") is None
    assert registrable_parent_zone("app.koyeb.app") is None
    assert registrable_parent_zone("myvm.eastus.cloudapp.azure.com") is None
    assert registrable_parent_zone("bucket.s3.us-east-1.amazonaws.com") is None
    assert registrable_parent_zone("app.eu-west-1.elb.amazonaws.com") is None
    assert registrable_parent_zone("org.github.io") is None

    # Bare public suffixes detected, while valid customer apps under them are allowed (review R2-M1)
    for suffix in ("com", "com.ng", "co.zm", "vercel.app", "mooo.com", "eastus.cloudapp.azure.com", "ondigitalocean.app", "s3.amazonaws.com"):
        assert is_public_suffix(suffix) is True
    for customer_domain in ("datagrid-ng.com", "bank.co.zm", "myapp.ondigitalocean.app", "bucket.s3.amazonaws.com"):
        assert is_public_suffix(customer_domain) is False
        assert registrable_parent_zone(customer_domain) is None


def test_candidate_hosts_restrict_parent_zone_to_www_only():
    # www.<registrable-domain> checks parent zone _cyphward.<parent>
    www_hosts = _build_candidate_hosts("www.datagrid-ng.com")
    assert www_hosts[0] == "_cyphward.www.datagrid-ng.com"
    assert "_cyphward.datagrid-ng.com" in www_hosts
    assert "_cyphward.www.datagrid-ng.com.datagrid-ng.com" in www_hosts

    # Non-www subdomain MUST NOT walk up to _cyphward.<parent> (prevents shared-domain hijack)
    sub_hosts = _build_candidate_hosts("portal.datagrid-ng.com")
    assert "_cyphward.portal.datagrid-ng.com" in sub_hosts
    assert "_cyphward.datagrid-ng.com" not in sub_hosts
    assert "_cyphward.portal.datagrid-ng.com.datagrid-ng.com" in sub_hosts

    # Shared / dynamic DNS victim subdomains NEVER query _cyphward.<shared-domain>
    for victim, bad_parent in (
        ("victim.mooo.com", "_cyphward.mooo.com"),
        ("victim.is-a.dev", "_cyphward.is-a.dev"),
        ("my-app.vercel.app", "_cyphward.vercel.app"),
        ("myvm.eastus.cloudapp.azure.com", "_cyphward.eastus.cloudapp.azure.com"),
        ("app.koyeb.app", "_cyphward.koyeb.app"),
    ):
        assert bad_parent not in _build_candidate_hosts(victim)


def test_empty_or_short_token_fails_closed():
    # Review H3: empty/short tokens must never match SPF or arbitrary TXT records.
    assert _matches_token("v=spf1 include:_spf.example.com ~all", "", "") is False
    assert _matches_token("v=spf1 include:_spf.example.com ~all", "   ", "") is False
    assert _matches_token("cyphward-verify-abc", "cyphward-verify-abc", "abc") is False
    assert _matches_token("cyphward-verification=cyphward-verify-8f7d522dcd97176f",
                          "cyphward-verify-8f7d522dcd97176f", "8f7d522dcd97176f") is True
    # Boundary check: must not match as part of a longer word/token
    assert _matches_token("cyphward-verification=cyphward-verify-8f7d522dcd97176fextra",
                          "cyphward-verify-8f7d522dcd97176f", "8f7d522dcd97176f") is False

    res = asyncio.run(verify_domain_dns_txt("example.com", ""))
    assert res["verified"] is False
    assert res["hosts_checked"] == []


def test_clean_txt_value_joins_rfc1035_quoted_chunks():
    raw = '"cyphward-verification=" "cyphward-verify-8f7d522dcd97176f"'
    assert _clean_txt_value(raw) == "cyphward-verification=cyphward-verify-8f7d522dcd97176f"


def test_verify_domain_dns_txt_accepts_parent_zone_and_ignores_cname(monkeypatch):
    token = "cyphward-verify-8f7d522dcd97176f"
    monkeypatch.setattr(domain_verifier, "_query_dnspython", lambda host: [])

    class FakeResp:
        def __init__(self, payload):
            self.status_code = 200
            self._payload = payload

        def json(self):
            return self._payload

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def get(self, url, params=None, headers=None):
            name = (params or {}).get("name")
            if name == "www.datagrid-ng.com":
                # CNAME (type 5) — must NOT appear in txt_records_observed
                return FakeResp({"Answer": [{"name": name, "type": 5, "data": "c39432f960a844b8.vercel-dns-017.com."}]})
            if name == "_cyphward.datagrid-ng.com" and "dns.google" in url:
                # Only Google DoH has it (simulating stale Cloudflare cache)
                return FakeResp({"Answer": [{"name": name, "type": 16, "data": f"cyphward-verification={token}"}]})
            return FakeResp({"Answer": []})

    monkeypatch.setattr(domain_verifier.httpx, "AsyncClient", FakeClient)

    result = asyncio.run(verify_domain_dns_txt("www.datagrid-ng.com", token))
    assert result["verified"] is True
    assert result["matched_host"] == "_cyphward.datagrid-ng.com"
    assert "c39432f960a844b8.vercel-dns-017.com." not in result["txt_records_observed"]
    assert "_cyphward.www.datagrid-ng.com" in result["hosts_checked"]


def test_unverified_pending_domain_in_other_org_does_not_block_real_owner(client, auth_headers, store, monkeypatch):
    store.domains.append({
        "id": "dom-abandoned",
        "org_id": ORG_B,
        "domain": "datagrid-ng.com",
        "verification_status": "pending",
        "verification_token": "cyphward-verify-old1111111111111",
        "revoked_at": None,
    })

    add_resp = client.post(
        "/api/v1/domains",
        json={"domain": "datagrid-ng.com"},
        headers=_h(auth_headers, ADMI, ORG_A),
    )
    assert add_resp.status_code == 200
    body = add_resp.json()
    dom_id = body["domain"]["id"]
    assert body["dns_instructions"]["host"] == "_cyphward"
    assert body["dns_instructions"]["zone"] == "datagrid-ng.com"

    async def fake_verify(domain, token):
        return {
            "domain": domain,
            "verified": True,
            "expected_token": token,
            "matched_host": f"_cyphward.{domain}",
            "matched_record": f"cyphward-verification={token}",
            "hosts_checked": [f"_cyphward.{domain}"],
            "txt_records_observed": [f"cyphward-verification={token}"],
        }

    monkeypatch.setattr("backend.app.api.domains.verify_domain_dns_txt", fake_verify)
    ver_resp = client.post(
        f"/api/v1/domains/{dom_id}/verify",
        headers=_h(auth_headers, ADMI, ORG_A),
    )
    assert ver_resp.status_code == 200
    assert ver_resp.json()["status"] == "verified"

    abandoned = next(d for d in store.domains if d["id"] == "dom-abandoned")
    assert abandoned["verification_status"] == "revoked"
    assert abandoned["revoked_at"] is not None

    # Org B can no longer verify its revoked row.
    revoked_resp = client.post(
        "/api/v1/domains/dom-abandoned/verify",
        headers=_h(auth_headers, CAROL, ORG_B),
    )
    assert revoked_resp.status_code == 409

    # Review M1: revoked domain does NOT consume Starter org's domain quota.
    store.organizations[ORG_B]["plan"] = "starter"
    store.domains = [d for d in store.domains if d["org_id"] != ORG_B or d["id"] == "dom-abandoned"]
    fresh_resp = client.post(
        "/api/v1/domains",
        json={"domain": "other-legit.example"},
        headers=_h(auth_headers, CAROL, ORG_B),
    )
    assert fresh_resp.status_code == 200


def test_toctou_slow_failed_verify_never_downgrades_or_resurrects(client, auth_headers, store, monkeypatch):
    # Review H1: if another request verifies or revokes the row during the DNS
    # await window, a slow failed lookup must NOT overwrite verification_status.
    store.domains.append({
        "id": "dom-toctou-v",
        "org_id": ORG_A,
        "domain": "race-down.example",
        "verification_status": "pending",
        "verification_token": "cyphward-verify-1111222233334444",
        "revoked_at": None,
    })

    async def slow_fail_while_verified(domain, token):
        row = next(d for d in store.domains if d["id"] == "dom-toctou-v")
        row["verification_status"] = "verified"
        return {"domain": domain, "verified": False, "hosts_checked": [f"_cyphward.{domain}"], "txt_records_observed": []}

    monkeypatch.setattr("backend.app.api.domains.verify_domain_dns_txt", slow_fail_while_verified)
    client.post("/api/v1/domains/dom-toctou-v/verify", headers=_h(auth_headers, ADMI, ORG_A))
    assert next(d for d in store.domains if d["id"] == "dom-toctou-v")["verification_status"] == "verified"

    # If revoked during a successful DNS await, verify must NOT resurrect it.
    store.domains.append({
        "id": "dom-toctou-r",
        "org_id": ORG_A,
        "domain": "race-rev.example",
        "verification_status": "pending",
        "verification_token": "cyphward-verify-5555666677778888",
        "revoked_at": None,
    })

    async def succeed_while_revoked(domain, token):
        row = next(d for d in store.domains if d["id"] == "dom-toctou-r")
        row["verification_status"] = "revoked"
        row["revoked_at"] = "2026-12-06T08:00:00Z"
        return {"domain": domain, "verified": True, "hosts_checked": [f"_cyphward.{domain}"], "txt_records_observed": [token]}

    monkeypatch.setattr("backend.app.api.domains.verify_domain_dns_txt", succeed_while_revoked)
    resp = client.post("/api/v1/domains/dom-toctou-r/verify", headers=_h(auth_headers, ADMI, ORG_A))
    assert resp.status_code == 409
    assert next(d for d in store.domains if d["id"] == "dom-toctou-r")["verification_status"] == "revoked"


def test_subdomain_add_returns_parent_zone_instructions_and_rejects_invalid(client, auth_headers):
    ok = client.post(
        "/api/v1/domains",
        json={"domain": "https://www.example.com/path?x=1#top"},
        headers=_h(auth_headers, ADMI, ORG_A),
    )
    assert ok.status_code == 200
    inst = ok.json()["dns_instructions"]
    assert inst["zone"] == "example.com"
    assert inst["host"] == "_cyphward.www"
    assert inst["full_name"] == "_cyphward.www.example.com"

    # Review M4: malformed labels, IPv4, numeric TLDs, Unicode homoglyphs, bare public suffixes
    for bad in (
        "..bad.com",
        "bad..com",
        "-bad.com",
        "bad-.com",
        "127.0.0.1",
        "169.254.169.254",
        "foo.123",
        "\u0435xample.com",  # Cyrillic 'е' homoglyph
        "com.ng",
        "vercel.app",
        "co.zm",
        "mooo.com",
    ):
        r = client.post("/api/v1/domains", json={"domain": bad}, headers=_h(auth_headers, ADMI, ORG_A))
        assert r.status_code == 400, f"Expected 400 for {bad!r}, got {r.status_code}"


def test_verify_serializes_with_advisory_lock_and_handles_unique_violation(client, auth_headers, store, monkeypatch):
    store.domains.append({
        "id": "dom-race",
        "org_id": ORG_A,
        "domain": "race.example.test",
        "verification_status": "pending",
        "verification_token": "cyphward-verify-1234567890abcdef",
        "revoked_at": None,
    })

    async def fake_verify(domain, token):
        return {"domain": domain, "verified": True, "expected_token": token,
                "matched_host": f"_cyphward.{domain}", "hosts_checked": [f"_cyphward.{domain}"],
                "txt_records_observed": [token]}

    monkeypatch.setattr("backend.app.api.domains.verify_domain_dns_txt", fake_verify)

    from contextlib import contextmanager
    import backend.app.core.database as db_mod

    orig_get_db = db_mod.get_db
    seen_advisory_lock = []

    @contextmanager
    def raising_db():
        with orig_get_db() as conn:
            orig_execute = conn.execute

            def execute_with_race(sql, params=()):
                if "pg_advisory_xact_lock" in sql:
                    seen_advisory_lock.append(params)
                if "UPDATE domains" in sql and "verification_status = 'verified'" in sql:
                    raise psycopg.errors.UniqueViolation("idx_domains_unique_verified_domain")
                return orig_execute(sql, params)

            conn.execute = execute_with_race
            yield conn

    monkeypatch.setattr(db_mod, "get_db", raising_db)
    resp = client.post("/api/v1/domains/dom-race/verify", headers=_h(auth_headers, ADMI, ORG_A))
    assert resp.status_code == 409
    assert "security@cyphward.com" in resp.json()["detail"]
    assert seen_advisory_lock == [("domain-verify:race.example.test",)]


def test_verify_rate_limit_blocks_dns_fanout_abuse(client, auth_headers, store, monkeypatch):
    # Review M6: verify endpoint enforces per-domain rate limit before DNS calls.
    store.domains.append({
        "id": "dom-rl",
        "org_id": ORG_A,
        "domain": "rl.example.test",
        "verification_status": "pending",
        "verification_token": "cyphward-verify-abcdef1234567890",
        "revoked_at": None,
    })
    calls = 0

    async def fake_verify(domain, token):
        nonlocal calls
        calls += 1
        return {"domain": domain, "verified": False, "hosts_checked": [f"_cyphward.{domain}"], "txt_records_observed": []}

    monkeypatch.setattr("backend.app.api.domains.verify_domain_dns_txt", fake_verify)
    headers = _h(auth_headers, ADMI, ORG_A)
    for _ in range(15):
        r = client.post("/api/v1/domains/dom-rl/verify", headers=headers)
        assert r.status_code == 200
    limited = client.post("/api/v1/domains/dom-rl/verify", headers=headers)
    assert limited.status_code == 429
    assert calls == 15
