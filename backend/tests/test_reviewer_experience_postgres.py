"""Reviewer experience (C6 follow-up) against the real, migrated test database.

Covers: the reviewer type on a grant; the invitation email (once on grant, re-send rate limited, nothing on revoke or
expiry, escaped, grant id only in the link); the public accept lookup (organisation name, type and end date only, the
same 404 for everything else); the reviewer's firm name and licence number (own grant only, edits audited, an earlier
licence check stops counting); the licence check (platform owner only, through the owner console, typed confirmation,
audited, withdrawable; refused for the customer owner and the reviewer by the API and by the trigger); the exact labels
in /comply and in new packs, with old snapshots and packs unchanged; the combined save (one transaction, idempotent,
append-only, audited); the reviewer projection hiding other reviewers' details; the owner console list and its filters;
the migration's privileges after Supabase-style default grants; and the wording of every new string.

The existing C6 suite (test_compliance_reviewer_postgres.py) still runs unchanged in substance alongside this one.
"""
import json
import os
import pathlib
import re
import secrets
from types import SimpleNamespace
from uuid import uuid4

import psycopg
import pytest
from fastapi.testclient import TestClient
from psycopg.rows import dict_row

from backend.app.api import compliance_reviewer as api
from backend.app.api import owner_reviewers
from backend.app.compliance import practitioner, reviewer, reviewer_invite, reviewer_licence
from backend.app.core import owner as owner_mod
from backend.app.core.config import EMAIL_SENDERS
from backend.app.core.rate_limit import reset_bucket
from backend.app.main import app
from backend.tests.test_compliance_reviewer_postgres import (  # noqa: F401 (fixtures and helpers)
    BANNED, KEY, _admin, _audit, _h, _unverified_key, rw,
)
from backend.tests.test_scan_admission_postgres import disposable_postgres_url  # noqa: F401 (fixture)
from backend.tests.test_snapshots_postgres import _assessed_org, world  # noqa: F401 (fixtures)

BASE = "/api/v1/compliance/reviewer-grants"
RB = "/api/v1/compliance/reviewer"
OWNER = "/api/v1/owner/reviewer-grants"
CONSOLE = {"Origin": "http://testserver"}
AS_GIVEN = "As provided by the reviewer. Not checked by Cyphward."
CHECKED_PREFIX = "Licence number checked by Cyphward against the NDPC published list on "
LICENCE = "NDPC/DPCO/2024-117"
FIRM = "Adeyemi & Co. Data Protection"
MIGRATION = pathlib.Path(__file__).resolve().parents[2] / "supabase/migrations/20261108100000_reviewer_experience.sql"
REVOKE_FIX = pathlib.Path(__file__).resolve().parents[2] / "supabase/migrations/20261019200001_compliance_reviewer_revoke.sql"
# Claim words the new copy must never use (copy rule 10 and decision 4), beyond the shared list.
CLAIM_WORDS = BANNED + ("approved", "verified", "licensed by cyphward", "licensed-by-cyphward", "compliance score")


@pytest.fixture(autouse=True)
def _current_schema(disposable_postgres_url):  # noqa: F811
    """Another test may re-run an older migration that drops this one's column grants; start from the current set."""
    with _admin() as conn:
        conn.execute(MIGRATION.read_text())


@pytest.fixture
def mail(monkeypatch):
    sent = []

    async def capture(to_email, subject, html, text):
        sent.append(SimpleNamespace(to=to_email, subject=subject, html=html, text=text))
        return True

    monkeypatch.setattr(reviewer_invite, "deliver", capture)
    return sent


def _grant(rw, org, owner, email, kind="dpco_practitioner", **kw):
    body = {"email": email, "days": kw.pop("days", 30), "purpose": kw.pop("purpose", "DPCO readiness review"),
            "reviewer_type": kind, **kw}
    return rw.w.client.post(BASE, json=body, headers=_h(rw, owner, org))


def _active(rw, kind="dpco_practitioner", name="Reviewed Org"):
    org, owner = rw.setup_org(name=name)
    uid, email = rw.make_user()
    resp = _grant(rw, org, owner, email, kind)
    assert resp.status_code == 201, resp.text
    return SimpleNamespace(org=org, owner=owner, uid=uid, email=email, grant_id=resp.json()["grant"]["id"])


def _details(rw, a, firm=FIRM, licence=LICENCE):
    body = {"firm_name": firm, **({"licence_number": licence} if licence is not None else {})}
    return rw.w.client.put(f"{RB}/details", json=body, headers=_h(rw, a.uid, a.org))


def _record(rw, a, key=KEY, **body):
    return rw.w.client.post(f"{RB}/requirements/{key}/record", json={"outcome": "reviewed", **body},
                            headers=_h(rw, a.uid, a.org))


def _app_tx(rw, statements):
    """Run statements in ONE transaction as the application role (to set a session variable for the trigger)."""
    with psycopg.connect(rw.w.url, row_factory=dict_row) as conn:
        with conn.transaction():
            for sql, params in statements:
                conn.execute(sql, params)


def _owner_console(rw, live=True):
    """A platform owner with a console session (cookie), as the owner console signs in."""
    uid, email = rw.make_user(email=f"po-{uuid4().hex[:8]}@cyphward.test", name="Platform Owner")
    token = secrets.token_urlsafe(32)
    with _admin() as conn:
        conn.execute("INSERT INTO platform_owners (user_id, note) VALUES (%s, 'reviewer experience test')", (uid,))
        sid = conn.execute(
            "INSERT INTO owner_sessions (user_id, token_hash, expires_at, purpose, revoked_at) "
            "VALUES (%s, %s, now() + interval '1 hour', 'console', %s) RETURNING id",
            (uid, owner_mod._hash(token), None if live else "2026-01-01")).fetchone()["id"]
    client = TestClient(app)
    cookie = {"Cookie": f"{owner_mod.COOKIE_NAME}={token}"}
    return SimpleNamespace(uid=uid, email=email, sid=str(sid), client=client, cookie=cookie,
                           get=lambda path, **kw: client.get(path, headers=cookie, **kw),
                           post=lambda path, body, origin=True: client.post(path, json=body, headers={**cookie, **(CONSOLE if origin else {})}))


def _check(po, grant_id, typed=LICENCE, note="Looked up on the NDPC published DPCO list today"):
    return po.post(f"{OWNER}/{grant_id}/licence-check", {"confirm_licence_number": typed, "note": note})


def _withdraw(po, grant_id, typed=LICENCE, reason="Listing no longer shows this number"):
    return po.post(f"{OWNER}/{grant_id}/licence-check/withdraw", {"confirm_licence_number": typed, "reason": reason})


def _flat_pack(rw, owner, org, pack_id):
    html = rw.w.client.get(f"/api/v1/packs/{pack_id}/html", headers=_h(rw, owner, org)).text
    return " ".join(re.sub(r"<[^>]+>", " ", html).split())


# ── Grant: reviewer type ──────────────────────────────────────────────────


def test_a_grant_records_the_reviewer_type_the_owner_chose(rw, mail):
    org, owner = rw.setup_org()
    _, dpo = rw.make_user()
    _, practitioner_mail = rw.make_user()
    first = _grant(rw, org, owner, dpo, "outsourced_dpo")
    second = _grant(rw, org, owner, practitioner_mail, "dpco_practitioner")
    assert first.status_code == second.status_code == 201
    assert first.json()["grant"]["reviewer_type"] == "outsourced_dpo"
    assert first.json()["grant"]["reviewer_type_label"] == "Outsourced DPO"
    rows = {r["reviewer_email"]: r["reviewer_type"] for r in rw.w.rows(
        "SELECT reviewer_email, reviewer_type FROM compliance_reviewer_grants WHERE org_id = %s", (org,))}
    assert rows == {dpo: "outsourced_dpo", practitioner_mail: "dpco_practitioner"}
    assert _grant(rw, org, owner, "x@dpco.test", "lawyer").status_code == 422
    # An older client that sends no type gets the only kind there was before.
    legacy = rw.w.client.post(BASE, json={"email": "old@dpco.test", "purpose": "p"}, headers=_h(rw, owner, org))
    assert legacy.status_code == 201 and legacy.json()["grant"]["reviewer_type"] == "dpco_practitioner"
    audit = _audit(rw, org, "compliance.reviewer.granted")
    assert {a["metadata"]["reviewer_type"] for a in audit} == {"outsourced_dpo", "dpco_practitioner"}
    # Every card key is present for every grant (null when it does not apply).
    cards = rw.listing(org, owner).json()["grants"]
    assert len({frozenset(c) for c in cards}) == 1
    card = next(c for c in cards if c["reviewer_email"] == dpo)
    assert card["status"] == "pending" and card["days_left"] == 30 and card["expiring_soon"] is False
    assert card["progress"] == {"reviewed": 0, "clause_checks": 0} and card["firm_name"] is None


def test_the_reviewer_type_cannot_change_after_the_grant(rw):
    a = _active(rw)
    with pytest.raises(psycopg.errors.InsufficientPrivilege):  # no column privilege at all
        rw.w.as_app("UPDATE compliance_reviewer_grants SET reviewer_type = 'outsourced_dpo' WHERE id = %s", (a.grant_id,))
    with _admin() as conn, pytest.raises(psycopg.errors.CheckViolation):  # and the trigger, even for a superuser
        conn.execute("UPDATE compliance_reviewer_grants SET reviewer_type = 'outsourced_dpo' WHERE id = %s", (a.grant_id,))


# ── Invitation email ──────────────────────────────────────────────────────


def test_the_invitation_is_sent_once_on_grant_from_info_with_the_grant_id_only(rw, mail):
    org, owner = rw.setup_org(name="Acme <b>Traders</b> & Sons")
    rw.w.setup.execute("UPDATE profiles SET full_name = 'Olu Owner' WHERE id = %s", (owner,))
    rw.w.setup.commit()
    _, email = rw.make_user()
    resp = _grant(rw, org, owner, email, "outsourced_dpo", days=14)
    gid = resp.json()["grant"]["id"]
    assert len(mail) == 1
    msg = mail[0]
    assert msg.to == email
    assert EMAIL_SENDERS[reviewer_invite.SENDER_KIND][1] == "info@cyphward.com"
    links = re.findall(r'href="([^"]+)"', msg.html)
    accept = [u for u in links if "/reviews/accept" in u]
    assert accept == [reviewer_invite.accept_url(gid)] and accept[0].endswith(f"/reviews/accept?grant={gid}")
    assert "token" not in accept[0] and accept[0].count("=") == 1
    # Who invited, which organisation, the type and the end date; HTML escaped.
    assert "Olu Owner" in msg.text and "Acme <b>Traders</b> & Sons" in msg.text and "Outsourced DPO" in msg.text
    assert "Acme &lt;b&gt;Traders&lt;/b&gt; &amp; Sons" in msg.html and "<b>Traders</b>" not in msg.html
    ends = rw.w.rows("SELECT expires_at FROM compliance_reviewer_grants WHERE id = %s", (gid,))[0]["expires_at"]
    assert reviewer_invite._end_day(ends) in msg.text and reviewer_invite._end_day(ends) in msg.html
    assert "\n" not in msg.subject and "Olu" in msg.subject
    for blob in (msg.subject, msg.html.lower(), msg.text.lower()):
        for word in CLAIM_WORDS:
            assert word not in blob.lower(), word
    sent = _audit(rw, org, "compliance.reviewer.invitation_sent")
    assert len(sent) == 1 and sent[0]["metadata"] == {"grant_id": gid, "resend": False, "delivered": True}
    assert rw.listing(org, owner).json()["grants"][0]["invitation"]["sent_count"] == 1


def test_an_inviter_name_that_states_a_conclusion_is_not_copied_into_the_email(rw, mail):
    org, owner = rw.setup_org()
    rw.w.setup.execute("UPDATE profiles SET full_name = 'Certified Compliant Officer' WHERE id = %s", (owner,))
    rw.w.setup.commit()
    _grant(rw, org, owner, "named@dpco.test", kind="outsourced_dpo")
    assert "certified" not in mail[0].html.lower() and "compliant" not in mail[0].text.lower()
    assert "The organisation's owner" in mail[0].text
    assert not mail[0].subject.startswith("The "), mail[0].subject
    assert mail[0].subject.startswith("You have been asked to review ")
    assert "as an Outsourced DPO" in mail[0].text and "as a Outsourced DPO" not in mail[0].text


def test_resend_is_owner_only_rate_limited_and_nothing_is_sent_on_revoke_or_expiry(rw, mail):
    a = _active(rw)
    admin = rw.w.make_person(a.org, "admin")
    path = f"{BASE}/{a.grant_id}/resend"
    reset_bucket(f"reviewer-invite-resend:{a.grant_id}")
    reset_bucket(f"reviewer-invite-resend-org:{a.org}")
    assert rw.w.client.post(path, headers=_h(rw, admin, a.org)).status_code == 403
    assert rw.w.client.post(path, headers=_h(rw, a.uid, a.org)).status_code == 403  # the reviewer
    codes = [rw.w.client.post(path, headers=_h(rw, a.owner, a.org)).status_code for _ in range(4)]
    assert codes == [202, 202, 202, 429]
    assert len(mail) == 4  # the grant's own email and three re-sends
    resent = _audit(rw, a.org, "compliance.reviewer.invitation_sent")
    assert [r["metadata"]["resend"] for r in resent] == [False, True, True, True]
    other_org, other_owner = rw.setup_org()
    assert rw.w.client.post(path, headers=_h(rw, other_owner, other_org)).status_code == 404
    reset_bucket(f"reviewer-invite-resend:{a.grant_id}")
    assert rw.w.client.post(f"{BASE}/{a.grant_id}/revoke", headers=_h(rw, a.owner, a.org)).status_code == 200
    assert len(mail) == 4, "revoking sends nothing"
    assert rw.w.client.post(path, headers=_h(rw, a.owner, a.org)).status_code == 409
    b = _active(rw)
    rw.age(b.grant_id)
    before = len(mail)
    assert rw.w.client.post(f"{BASE}/{b.grant_id}/resend", headers=_h(rw, b.owner, b.org)).status_code == 409
    assert len(mail) == before, "an expired grant sends nothing"
    reset_bucket(f"reviewer-invite-resend:{a.grant_id}")
    reset_bucket(f"reviewer-invite-resend-org:{a.org}")


def test_a_grant_that_ends_before_the_email_goes_sends_nothing(rw, mail):
    import asyncio
    a = _active(rw)
    rw.w.client.post(f"{BASE}/{a.grant_id}/revoke", headers=_h(rw, a.owner, a.org))
    assert asyncio.run(reviewer_invite.send(a.grant_id, a.owner, True)) == {"sent": False}
    assert len(mail) == 1


# ── Public accept page lookup ─────────────────────────────────────────────


def _inv_bucket(addr="testclient"):
    import hashlib
    return f"reviewer-invitation-view:{hashlib.sha256(addr.encode('utf-8')).hexdigest()[:24]}"


def test_the_accept_lookup_shows_only_name_type_and_end_date_and_the_same_404_otherwise(rw, mail):
    a = _active(rw, "outsourced_dpo", name="Visible Org Ltd")
    anon = TestClient(app)
    reset_bucket(_inv_bucket())
    reset_bucket("reviewer-invitation-view:global")
    resp = anon.get(f"{RB}/invitations/{a.grant_id}")
    assert resp.status_code == 200
    inv = resp.json()["invitation"]
    assert set(inv) == {"organisation_name", "reviewer_type", "reviewer_type_label", "expires_at"}
    assert inv["organisation_name"] == "Visible Org Ltd" and inv["reviewer_type_label"] == "Outsourced DPO"
    assert a.email not in resp.text and "@" not in resp.text and "DPCO readiness review" not in resp.text
    gone = {anon.get(f"{RB}/invitations/{gid}").content for gid in (str(uuid4()), "not-a-uuid")}
    rw.w.client.post(f"{BASE}/{a.grant_id}/revoke", headers=_h(rw, a.owner, a.org))
    gone.add(anon.get(f"{RB}/invitations/{a.grant_id}").content)
    b = _active(rw)
    rw.age(b.grant_id)
    gone.add(anon.get(f"{RB}/invitations/{b.grant_id}").content)
    c = _active(rw)
    rw.w.setup.execute("UPDATE organizations SET plan = 'starter' WHERE id = %s", (c.org,))
    rw.w.setup.commit()
    gone.add(anon.get(f"{RB}/invitations/{c.grant_id}").content)
    d = _active(rw)
    with _admin() as conn:
        conn.execute("INSERT INTO organization_suspensions (org_id, status, deleted_at) VALUES (%s, 'deleted', now()) "
                     "ON CONFLICT (org_id) DO UPDATE SET status = 'deleted', deleted_at = now()", (d.org,))
    gone.add(anon.get(f"{RB}/invitations/{d.grant_id}").content)
    assert len(gone) == 1 and b"Organization" not in gone.pop()
    reset_bucket(_inv_bucket())
    reset_bucket("reviewer-invitation-view:global")


def test_the_accept_lookup_is_rate_limited(rw):
    a = _active(rw)
    anon = TestClient(app)
    reset_bucket(_inv_bucket("203.0.113.9"))
    reset_bucket("reviewer-invitation-view:global")
    # Spoofing the leftmost X-Forwarded-For hop cannot bypass the limit: the rightmost proxy hop is bucketed.
    codes = [anon.get(f"{RB}/invitations/{a.grant_id}",
                      headers={"X-Forwarded-For": f"198.51.100.{i}, 203.0.113.9"}).status_code for i in range(61)]
    reset_bucket(_inv_bucket("203.0.113.9"))
    reset_bucket("reviewer-invitation-view:global")
    assert codes[:60] == [200] * 60 and codes[60] == 429


# ── Reviewer details ──────────────────────────────────────────────────────


def test_the_reviewer_gives_details_on_their_own_grant_once_and_edits_are_audited(rw):
    a = _active(rw)
    overview = rw.w.client.get(f"{RB}/overview", headers=_h(rw, a.uid, a.org)).json()
    assert overview["grant"]["details_required"] is True and overview["grant"]["licence_number_asked"] is True
    assert rw.w.client.get(f"{RB}/grants", headers=_h(rw, a.uid, a.org)).json()["grants"][0]["details_required"] is True
    resp = _details(rw, a)
    assert resp.status_code == 200, resp.text
    assert resp.json()["changed"] is True and resp.json()["details"]["label"] == AS_GIVEN
    again = _details(rw, a)
    assert again.json()["changed"] is False  # the same values: nothing changes, nothing is audited
    edited = _details(rw, a, licence="NDPC/DPCO/2024-118")
    assert edited.json()["changed"] is True
    provided = _audit(rw, a.org, "compliance.reviewer.details_provided")
    updated = _audit(rw, a.org, "compliance.reviewer.details_updated")
    assert len(provided) == 1 and provided[0]["metadata"]["licence_number"] == LICENCE and str(provided[0]["user_id"]) == a.uid
    assert len(updated) == 1 and updated[0]["metadata"]["previous"] == {"firm_name": FIRM, "licence_number": LICENCE}
    row = rw.w.rows("SELECT firm_name, licence_number FROM compliance_reviewer_grants WHERE id = %s", (a.grant_id,))[0]
    assert row == {"firm_name": FIRM, "licence_number": "NDPC/DPCO/2024-118"}
    overview = rw.w.client.get(f"{RB}/overview", headers=_h(rw, a.uid, a.org)).json()
    assert overview["grant"]["details_required"] is False and overview["grant"]["details"]["firm_name"] == FIRM


@pytest.mark.parametrize("kind,body", [
    ("dpco_practitioner", {"firm_name": FIRM}),                                   # licence number missing
    ("dpco_practitioner", {"firm_name": FIRM, "licence_number": "AB"}),           # too short
    ("dpco_practitioner", {"firm_name": FIRM, "licence_number": "X" * 41}),       # too long
    ("dpco_practitioner", {"firm_name": FIRM, "licence_number": "NDPC#2024"}),    # character not allowed
    ("dpco_practitioner", {"firm_name": FIRM, "licence_number": "-2024"}),        # must start with a letter or digit
    ("dpco_practitioner", {"firm_name": FIRM, "licence_number": "CERTIFIED-2024"}),
    ("dpco_practitioner", {"firm_name": "A", "licence_number": LICENCE}),
    ("dpco_practitioner", {"firm_name": "Firm <script>", "licence_number": LICENCE}),
    ("dpco_practitioner", {"firm_name": "Certified Compliance Ltd", "licence_number": LICENCE}),
    ("dpco_practitioner", {"firm_name": "x" * 121, "licence_number": LICENCE}),
    ("dpco_practitioner", {"firm_name": FIRM, "licence_number": LICENCE, "licence_check_at": "2026-01-01"}),
    ("outsourced_dpo", {"firm_name": FIRM, "licence_number": LICENCE}),          # no licence for an outsourced DPO
])
def test_invalid_details_are_refused_and_store_nothing(rw, kind, body):
    a = _active(rw, kind)
    resp = rw.w.client.put(f"{RB}/details", json=body, headers=_h(rw, a.uid, a.org))
    assert resp.status_code == 422, resp.text
    assert rw.w.rows("SELECT firm_name FROM compliance_reviewer_grants WHERE id = %s", (a.grant_id,))[0]["firm_name"] is None


def test_an_outsourced_dpo_gives_a_firm_name_only(rw):
    a = _active(rw, "outsourced_dpo")
    resp = _details(rw, a, firm="Lagos Privacy Partners (LPP)", licence=None)
    assert resp.status_code == 200 and resp.json()["details"]["licence_number"] is None


def test_details_can_be_set_only_by_the_reviewer_on_their_own_active_grant(rw):
    a = _active(rw)
    stranger, _ = rw.make_user()
    other_org, other_owner = rw.setup_org()
    body = {"firm_name": FIRM, "licence_number": LICENCE}
    for who, org in ((stranger, a.org), (a.owner, a.org), (a.uid, other_org), (other_owner, a.org)):
        assert rw.w.client.put(f"{RB}/details", json=body, headers=_h(rw, who, org)).status_code == 403
    # A database write without the reviewer named in the transaction, or naming someone else, is refused.
    for setting in (None, a.owner, stranger, "not-a-uuid"):
        stmts = ([("SELECT set_config('cyphward.reviewer_user_id', %s, true)", (setting,))] if setting else [])
        stmts.append(("UPDATE compliance_reviewer_grants SET firm_name = 'Sneaky Ltd', details_provided_at = clock_timestamp() "
                      "WHERE id = %s", (a.grant_id,)))
        with pytest.raises(psycopg.errors.CheckViolation):
            _app_tx(rw, stmts)
    # Not on an insert either (the organisation owner holds INSERT on grants).
    with pytest.raises(psycopg.errors.CheckViolation):
        rw.w.as_app("INSERT INTO compliance_reviewer_grants (org_id, reviewer_email, purpose, granted_by, expires_at, firm_name, "
                    "details_provided_at) VALUES (%s, 'ins@dpco.test', 'p', %s, now() + interval '5 days', 'X Ltd', now())",
                    (a.org, a.owner))
    rw.w.client.post(f"{BASE}/{a.grant_id}/revoke", headers=_h(rw, a.owner, a.org))
    assert _details(rw, a).status_code == 403
    with pytest.raises(psycopg.errors.CheckViolation):  # a revoked grant takes no details, even naming the reviewer
        _app_tx(rw, [("SELECT set_config('cyphward.reviewer_user_id', %s, true)", (a.uid,)),
                     ("UPDATE compliance_reviewer_grants SET firm_name = 'Late Ltd', details_provided_at = clock_timestamp() "
                      "WHERE id = %s", (a.grant_id,))])


def test_details_pause_while_the_organisation_is_suspended(rw):
    a = _active(rw)
    with _admin() as conn:
        conn.execute("INSERT INTO organization_suspensions (org_id, status) VALUES (%s, 'suspended') "
                     "ON CONFLICT (org_id) DO UPDATE SET status = 'suspended'", (a.org,))
    resp = _details(rw, a)
    assert resp.status_code == 403 and resp.json()["detail"]["code"] == "organization_suspended"
    assert _record(rw, a).status_code == 403


# ── Licence check: platform owner only ────────────────────────────────────


def test_the_platform_owner_records_and_withdraws_a_licence_check_and_the_label_follows(rw):
    a = _active(rw)
    assert _details(rw, a).status_code == 200
    assert _record(rw, a, outcome="reviewed_with_comments", comment="Read the clause and the guidance").status_code == 201
    po = _owner_console(rw)
    listed = po.get(OWNER, params={"q": a.email}).json()["items"]
    assert [i["check_state"] for i in listed] == ["not_checked"] and listed[0]["licence_number"] == LICENCE

    def label():
        shown = rw.w.client.get(f"/api/v1/compliance/requirements/{KEY}", headers=_h(rw, a.owner, a.org)).json()
        return shown["practitioner_review"]["reviewer_details"]["label"]

    assert label() == AS_GIVEN
    # Console session AND console Origin; the typed licence number must match.
    assert po.post(f"{OWNER}/{a.grant_id}/licence-check", {"confirm_licence_number": LICENCE, "note": "Seen on the list"},
                   origin=False).status_code == 403
    assert _check(po, a.grant_id, typed="NDPC/DPCO/2024-999").status_code == 409
    assert _check(po, a.grant_id, note="Approved, all good").status_code == 422
    assert label() == AS_GIVEN
    resp = _check(po, a.grant_id)
    assert resp.status_code == 200, resp.text
    day = rw.w.rows("SELECT to_char(licence_check_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS d FROM compliance_reviewer_grants "
                    "WHERE id = %s", (a.grant_id,))[0]["d"]
    assert label() == f"{CHECKED_PREFIX}{day}"
    assert resp.json()["customer_label"] == f"{CHECKED_PREFIX}{day}"
    row = rw.w.rows("SELECT licence_check_by, licence_check_note FROM compliance_reviewer_grants WHERE id = %s", (a.grant_id,))[0]
    assert str(row["licence_check_by"]) == po.uid and row["licence_check_note"] == "Looked up on the NDPC published DPCO list today"
    assert _check(po, a.grant_id).status_code == 409  # already in force
    assert [i["check_state"] for i in po.get(OWNER, params={"check": "checked", "q": a.email}).json()["items"]] == ["checked"]
    # The reviewer changes their licence number: the earlier check stops counting at once.
    assert _details(rw, a, licence="NDPC/DPCO/2025-001").status_code == 200
    assert label() == AS_GIVEN
    assert po.get(OWNER, params={"q": a.email}).json()["items"][0]["check_state"] == "outdated"
    assert _check(po, a.grant_id, typed="NDPC/DPCO/2025-001").status_code == 200
    assert label().startswith(CHECKED_PREFIX)
    # Withdrawn: back to "as provided", once only.
    assert _withdraw(po, a.grant_id, typed="NDPC/DPCO/2025-001").status_code == 200
    assert label() == AS_GIVEN
    assert _withdraw(po, a.grant_id, typed="NDPC/DPCO/2025-001").status_code == 409
    with _admin() as conn:
        audit = conn.execute("SELECT action, outcome FROM owner_audit WHERE actor_user_id = %s ORDER BY created_at",
                             (po.uid,)).fetchall()
    actions = [(r["action"], r["outcome"]) for r in audit if r["action"].startswith("owner.action.reviewer")]
    assert actions == [("owner.action.reviewer_licence_check", "rejected"),
                       ("owner.action.reviewer_licence_check", "success"),
                       ("owner.action.reviewer_licence_check", "rejected"),
                       ("owner.action.reviewer_licence_check", "success"),
                       ("owner.action.reviewer_licence_check_withdrawn", "success"),
                       ("owner.action.reviewer_licence_check_withdrawn", "rejected")]
    assert any(r["action"] == "owner.view.reviewer_grants" for r in audit)
    customer_log = rw.w.rows("SELECT action, user_id, metadata FROM audit_log WHERE org_id = %s AND action LIKE "
                             "'compliance.reviewer.licence_check%%' ORDER BY created_at", (a.org,))
    assert [r["action"] for r in customer_log] == ["compliance.reviewer.licence_check_recorded"] * 2 + \
        ["compliance.reviewer.licence_check_withdrawn"]
    assert all(r["user_id"] is None and r["metadata"]["by"] == "cyphward" for r in customer_log)


def test_a_grant_without_a_licence_number_cannot_be_checked(rw):
    a = _active(rw, "outsourced_dpo")
    _details(rw, a, firm="Lagos Privacy Partners", licence=None)
    po = _owner_console(rw)
    assert _check(po, a.grant_id, typed="anything").status_code == 409
    assert po.get(OWNER, params={"q": a.email}).json()["items"][0]["check_state"] == "not_applicable"


def test_the_customer_owner_and_the_reviewer_cannot_set_a_licence_check(rw):
    a = _active(rw)
    _details(rw, a)
    # No customer route takes the columns, and no customer session opens an owner-console route.
    assert rw.w.client.post(BASE, json={"email": "z@dpco.test", "purpose": "p", "licence_check_at": "2026-01-01"},
                            headers=_h(rw, a.owner, a.org)).status_code == 422
    assert rw.w.client.put(f"{RB}/details", json={"firm_name": FIRM, "licence_number": LICENCE, "licence_check_note": "x"},
                           headers=_h(rw, a.uid, a.org)).status_code == 422
    for who in (a.owner, a.uid):
        h = _h(rw, who, a.org)
        assert rw.w.client.post(f"{OWNER}/{a.grant_id}/licence-check", json={"confirm_licence_number": LICENCE, "note": "Seen it"},
                                headers={**h, **CONSOLE}).status_code == 401
        assert rw.w.client.get(OWNER, headers=h).status_code == 401
    # The trigger: no console session named, a made-up one, a revoked one, or a live one for someone else.
    po = _owner_console(rw)
    dead = _owner_console(rw, live=False)
    update = ("UPDATE compliance_reviewer_grants SET licence_check_at = clock_timestamp(), licence_check_by = %s, "
              "licence_check_note = 'Looked it up' WHERE id = %s")
    for session, by in ((None, a.owner), (str(uuid4()), a.owner), (dead.sid, dead.uid), (po.sid, a.owner), ("x", po.uid)):
        stmts = ([("SELECT set_config('cyphward.owner_console_session', %s, true)", (session,))] if session else [])
        with pytest.raises(psycopg.errors.CheckViolation):
            _app_tx(rw, stmts + [(update, (by, a.grant_id))])
    with pytest.raises(psycopg.errors.CheckViolation):  # nor on insert
        rw.w.as_app("INSERT INTO compliance_reviewer_grants (org_id, reviewer_email, purpose, granted_by, expires_at, "
                    "licence_check_at) VALUES (%s, 'ins2@dpco.test', 'p', %s, now() + interval '5 days', now())", (a.org, a.owner))
    # Details and a check never move together, even from a console session.
    with pytest.raises(psycopg.errors.CheckViolation):
        _app_tx(rw, [("SELECT set_config('cyphward.owner_console_session', %s, true)", (po.sid,)),
                     ("SELECT set_config('cyphward.reviewer_user_id', %s, true)", (a.uid,)),
                     ("UPDATE compliance_reviewer_grants SET licence_check_at = clock_timestamp(), licence_check_by = %s, "
                      "licence_check_note = 'Looked it up', firm_name = 'Other Ltd', details_provided_at = clock_timestamp() "
                      "WHERE id = %s", (po.uid, a.grant_id))])
    assert rw.w.rows("SELECT licence_check_at FROM compliance_reviewer_grants WHERE id = %s", (a.grant_id,))[0]["licence_check_at"] is None
    # The owner console path itself passes the same trigger.
    assert _check(po, a.grant_id).status_code == 200
    # Direct SQL cannot clear licence_check_by without an owner-console session (only cascaded profile delete may).
    with pytest.raises(psycopg.errors.CheckViolation):
        rw.w.as_app("UPDATE compliance_reviewer_grants SET licence_check_by = NULL WHERE id = %s", (a.grant_id,))
    # Malformed 36-char UUID raises CheckViolation cleanly, never an unhandled 22P02 cast error.
    with pytest.raises(psycopg.errors.CheckViolation):
        _app_tx(rw, [("SELECT set_config('cyphward.owner_console_session', %s, true)", ("-" * 36,)),
                     (update, (po.uid, a.grant_id))])
    # Combined revoke + details update in raw SQL is refused by the guard trigger.
    with pytest.raises(psycopg.errors.CheckViolation):
        _app_tx(rw, [("SELECT set_config('cyphward.reviewer_user_id', %s, true)", (a.uid,)),
                     ("UPDATE compliance_reviewer_grants SET revoked_at = clock_timestamp(), firm_name = 'Sneak Ltd', "
                      "details_provided_at = clock_timestamp() + interval '1 second' WHERE id = %s", (a.grant_id,))])
    # A soft-deleted organisation is excluded from the owner console list and refused by licence-check actions.
    with _admin() as conn:
        conn.execute("INSERT INTO organization_suspensions (org_id, status, deleted_at) VALUES (%s, 'deleted', now()) "
                     "ON CONFLICT (org_id) DO UPDATE SET status = 'deleted', deleted_at = now()", (a.org,))
    assert po.get(OWNER, params={"q": a.email}).json()["items"] == []
    assert _withdraw(po, a.grant_id).status_code == 409


def test_the_owner_console_list_filters(rw):
    tag = uuid4().hex[:6]
    a = _active(rw, name=f"Filter Org {tag}")
    b = _active(rw, "outsourced_dpo", name=f"Filter Org {tag} B")
    _details(rw, a)
    po = _owner_console(rw)
    _check(po, a.grant_id)

    def ids(**params):
        return {i["id"] for i in po.get(OWNER, params={"q": f"Filter Org {tag}", **params}).json()["items"]}

    assert ids() == {a.grant_id, b.grant_id}
    assert ids(type="outsourced_dpo") == {b.grant_id} and ids(type="dpco_practitioner") == {a.grant_id}
    assert ids(check="checked") == {a.grant_id} and ids(check="not_applicable") == {b.grant_id}
    rw.w.client.post(f"{BASE}/{b.grant_id}/revoke", headers=_h(rw, b.owner, b.org))
    assert ids(status="revoked") == {b.grant_id} and ids(status="active") == {a.grant_id}
    assert ids(q_extra="ignored") == {a.grant_id, b.grant_id}
    item = po.get(OWNER, params={"q": a.email}).json()["items"][0]
    assert item["firm_name"] == FIRM and item["licence_check_by"] == po.email and item["customer_label"].startswith(CHECKED_PREFIX)
    assert TestClient(app).get(OWNER).status_code == 401


# ── Labels in /comply, snapshots and packs ────────────────────────────────


def test_new_packs_and_snapshots_carry_the_details_with_the_exact_label_and_old_ones_never_change(rw, mail):
    org, owner, *_ = _assessed_org(rw.w)
    uid, email = rw.make_user()
    gid = _grant(rw, org, owner, email).json()["grant"]["id"]
    a = SimpleNamespace(uid=uid, org=org, owner=owner, grant_id=gid, email=email)
    key = _unverified_key()
    # A review before any details: the pack and snapshot are exactly as before this feature.
    assert _record(rw, a, key).status_code == 201
    old = rw.w.client.post("/api/v1/packs", json={}, headers=_h(rw, owner, org)).json()["pack"]
    old_snapshot = rw.w.rows("SELECT content, content_sha256 FROM assessment_snapshots WHERE id = %s", (old["snapshot_id"],))[0]
    assert "reviewer_details" not in json.dumps(old_snapshot["content"])
    old_html = rw.w.client.get(f"/api/v1/packs/{old['id']}/html", headers=_h(rw, owner, org)).content
    old_pdf = rw.w.client.get(f"/api/v1/packs/{old['id']}/pdf", headers=_h(rw, owner, org)).content
    assert "Reviewer details" not in _flat_pack(rw, owner, org, old["id"])
    # Details given: /comply shows them with the exact label.
    assert _details(rw, a).status_code == 200
    shown = rw.w.client.get(f"/api/v1/compliance/requirements/{key}", headers=_h(rw, owner, org)).json()
    details = shown["practitioner_review"]["reviewer_details"]
    assert details == {"reviewer_type": "dpco_practitioner", "reviewer_type_label": "DPCO practitioner", "firm_name": FIRM,
                       "licence_number": LICENCE, "licence_checked": False, "licence_checked_on": None, "label": AS_GIVEN}
    assert shown["practitioner_review"]["label"].startswith("Practitioner review recorded by")  # the label itself is unchanged
    new = rw.w.client.post("/api/v1/packs", json={}, headers=_h(rw, owner, org)).json()["pack"]
    snap = rw.w.rows("SELECT content FROM assessment_snapshots WHERE id = %s", (new["snapshot_id"],))[0]["content"]
    entry = next(r for r in snap["compliance"]["requirements"] if r["key"] == key)
    assert entry["practitioner_review"]["reviewer_details"]["label"] == AS_GIVEN and snap["schema_version"] == 1
    text = _flat_pack(rw, owner, org, new["id"])
    assert (f"Reviewer details: DPCO practitioner, firm: {FIRM}, NDPC licence number: {LICENCE}. {AS_GIVEN}"
            .replace("&", "&amp;") in text or
            f"Reviewer details: DPCO practitioner, firm: {FIRM}, NDPC licence number: {LICENCE}. {AS_GIVEN}" in text)
    for word in BANNED:  # the pack's own older text says "none verified" for domains; the new line is checked below
        assert word not in text.lower(), word
    line = practitioner.details_line(entry["practitioner_review"]["reviewer_details"]).lower()
    for word in CLAIM_WORDS:
        assert word not in line, word
    assert ".." not in practitioner.details_line({"reviewer_type_label": "Outsourced DPO", "firm_name": "Adeyemi & Co.",
                                                "licence_number": None, "label": AS_GIVEN})
    assert rw.w.client.get(f"/api/v1/packs/{new['id']}/pdf", headers=_h(rw, owner, org)).content.startswith(b"%PDF")
    # The licence check reaches the next pack, with its date.
    po = _owner_console(rw)
    assert _check(po, gid).status_code == 200
    checked = rw.w.client.post("/api/v1/packs", json={}, headers=_h(rw, owner, org)).json()["pack"]
    assert CHECKED_PREFIX in _flat_pack(rw, owner, org, checked["id"])
    # Nothing issued earlier moved, and a pack from the old snapshot shows what that snapshot froze.
    assert rw.w.rows("SELECT content, content_sha256 FROM assessment_snapshots WHERE id = %s", (old["snapshot_id"],))[0] == old_snapshot
    assert rw.w.client.get(f"/api/v1/packs/{old['id']}/html", headers=_h(rw, owner, org)).content == old_html
    assert rw.w.client.get(f"/api/v1/packs/{old['id']}/pdf", headers=_h(rw, owner, org)).content == old_pdf
    from_old = rw.w.client.post("/api/v1/packs", json={"snapshot_id": old["snapshot_id"]}, headers=_h(rw, owner, org)).json()["pack"]
    assert "Reviewer details" not in _flat_pack(rw, owner, org, from_old["id"])


def test_a_reviewer_never_sees_another_reviewers_details(rw):
    a = _active(rw)
    _details(rw, a, firm="Hidden Firm Partners", licence="HIDDEN-LICENCE-7")
    assert _record(rw, a).status_code == 201
    uid, email = rw.make_user()
    assert _grant(rw, a.org, a.owner, email).status_code == 201
    b = SimpleNamespace(uid=uid, org=a.org)
    for path in ("/overview", f"/requirements/{KEY}"):
        text = rw.w.client.get(f"{RB}{path}", headers=_h(rw, b.uid, b.org)).text
        assert "Hidden Firm Partners" not in text and "HIDDEN-LICENCE-7" not in text and "reviewer_details" not in text
    # The owner of the organisation does see them.
    assert "Hidden Firm Partners" in rw.w.client.get(f"/api/v1/compliance/requirements/{KEY}", headers=_h(rw, a.owner, a.org)).text


# ── Combined save ─────────────────────────────────────────────────────────


def test_the_combined_save_writes_review_and_clause_in_one_transaction_and_is_idempotent(rw):
    a = _active(rw)
    body = {"outcome": "reviewed_with_comments", "comment": "Read the clause and the guidance", "clause": {"verified": True},
            "request_key": "combined-key-0001"}
    first = _record(rw, a, **body)
    assert first.status_code == 201, first.text
    out = first.json()
    assert out["practitioner_review"]["outcome"] == "reviewed_with_comments" and out["clause_review"]["verified"] is True
    again = _record(rw, a, **body)
    assert again.status_code == 201 and again.json() == out
    assert len(rw.w.rows("SELECT 1 FROM compliance_practitioner_reviews WHERE org_id = %s", (a.org,))) == 1
    assert len(rw.w.rows("SELECT 1 FROM compliance_clause_verifications WHERE org_id = %s", (a.org,))) == 1
    reviews, clauses = _audit(rw, a.org, "compliance.reviewer.review_recorded"), _audit(rw, a.org, "compliance.reviewer.clause_recorded")
    assert len(reviews) == len(clauses) == 1 and reviews[0]["metadata"]["combined"] is True and clauses[0]["metadata"]["combined"] is True
    assert "Read the clause" not in json.dumps(reviews + clauses, default=str)  # no free text in the audit
    # A replay that differs in any part is refused, and writes nothing.
    for changed in ({**body, "clause": None}, {**body, "clause": {"verified": False}}, {**body, "comment": "Other text"},
                    {**body, "outcome": "reviewed", "comment": None}):
        assert _record(rw, a, **changed).status_code == 422
    plain = _record(rw, a, request_key="combined-key-0002")
    assert plain.status_code == 201 and plain.json()["clause_review"] is None
    assert _record(rw, a, request_key="combined-key-0002", clause={"verified": True}).status_code == 422
    assert len(rw.w.rows("SELECT 1 FROM compliance_clause_verifications WHERE org_id = %s", (a.org,))) == 1
    # Comments are required for "Reviewed, with comments"; banned wording is refused; append-only stays.
    assert _record(rw, a, outcome="reviewed_with_comments").status_code == 422
    assert _record(rw, a, outcome="reviewed_with_comments", comment="Fully compliant").status_code == 422
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        rw.w.as_app("UPDATE compliance_clause_verifications SET verified = false WHERE org_id = %s", (a.org,))
    # The workspace's progress counts what this grant recorded.
    progress = rw.w.client.get(f"{RB}/overview", headers=_h(rw, a.uid, a.org)).json()["progress"]
    assert progress == {"reviewed_keys": [KEY], "clause_keys": [KEY]}
    card = rw.listing(a.org, a.owner).json()["grants"][0]
    assert card["progress"] == {"reviewed": 1, "clause_checks": 1} and card["last_activity_at"]
    # After revocation, even a retry is refused.
    rw.w.client.post(f"{BASE}/{a.grant_id}/revoke", headers=_h(rw, a.owner, a.org))
    assert _record(rw, a, **body).status_code == 403


def test_a_failed_clause_audit_rolls_the_review_back_too(rw):
    a = _active(rw)
    with _admin() as conn:
        conn.execute("CREATE OR REPLACE FUNCTION rx_fail_clause_audit() RETURNS trigger AS $$ BEGIN "
                     "IF NEW.action = 'compliance.reviewer.clause_recorded' THEN RAISE EXCEPTION 'boom'; END IF; "
                     "RETURN NEW; END $$ LANGUAGE plpgsql")
        conn.execute("CREATE TRIGGER rx_fail_clause_audit BEFORE INSERT ON audit_log FOR EACH ROW "
                     "EXECUTE FUNCTION rx_fail_clause_audit()")
    try:
        client = TestClient(app, raise_server_exceptions=False)
        resp = client.post(f"{RB}/requirements/{KEY}/record", json={"outcome": "reviewed", "clause": {"verified": True}},
                           headers=_h(rw, a.uid, a.org))
        assert resp.status_code >= 500
    finally:
        with _admin() as conn:
            conn.execute("DROP TRIGGER rx_fail_clause_audit ON audit_log")
            conn.execute("DROP FUNCTION rx_fail_clause_audit()")
    assert rw.w.rows("SELECT 1 FROM compliance_practitioner_reviews WHERE org_id = %s", (a.org,)) == []
    assert rw.w.rows("SELECT 1 FROM compliance_clause_verifications WHERE org_id = %s", (a.org,)) == []
    assert _audit(rw, a.org, "compliance.reviewer.review_recorded") == []


def test_the_combined_save_keeps_the_takeover_rule(rw, monkeypatch):
    """A context that passed the access check cannot write once its session is gone (same as a single write)."""
    a = _active(rw)
    ctx = {"grant_id": a.grant_id, "org_id": a.org, "user_id": a.uid, "email": a.email, "full_name": "Dr Ada",
           "session_id": str(uuid4())}
    with pytest.raises(reviewer.NoAccess):
        reviewer.record_combined(ctx, KEY, "reviewed", None, True)
    assert rw.w.rows("SELECT 1 FROM compliance_practitioner_reviews WHERE org_id = %s", (a.org,)) == []


def test_my_grants_carry_type_days_left_and_whether_details_are_needed(rw):
    a = _active(rw, "outsourced_dpo")
    mine = rw.w.client.get(f"{RB}/grants", headers=_h(rw, a.uid, a.org)).json()["grants"][0]
    assert mine["grant_id"] == a.grant_id and mine["reviewer_type_label"] == "Outsourced DPO"
    assert mine["days_left"] == 30 and mine["details_required"] is True
    assert set(mine) >= {"org_id", "org_name", "purpose", "expires_at"}


# ── Migration ─────────────────────────────────────────────────────────────


def _acl(conn):
    rows = conn.execute(
        "SELECT NULL::text AS col, CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE r.rolname END AS role, a.privilege_type AS priv "
        "FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a LEFT JOIN pg_roles r ON r.oid = a.grantee "
        "WHERE c.oid = 'compliance_reviewer_grants'::regclass "
        "UNION ALL SELECT att.attname, CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE r.rolname END, a.privilege_type "
        "FROM pg_attribute att CROSS JOIN LATERAL aclexplode(att.attacl) a LEFT JOIN pg_roles r ON r.oid = a.grantee "
        "WHERE att.attrelid = 'compliance_reviewer_grants'::regclass AND att.attacl IS NOT NULL").fetchall()
    return sorted(((r["col"], r["role"], r["priv"]) for r in rows if r["role"] not in ("postgres",)
                   and not (r["col"] is None and r["role"] == conn.info.user)), key=str)


APP_UPDATE_COLUMNS = {"revoked_at", "revoked_by", "firm_name", "licence_number", "details_provided_at", "licence_check_at",
                      "licence_check_by", "licence_check_note", "licence_check_withdrawn_at"}


def test_the_migration_acls_after_supabase_default_grants_and_it_is_idempotent(rw):
    with _admin() as conn:
        conn.execute("GRANT ALL ON compliance_reviewer_grants TO anon, authenticated, PUBLIC, cyphward_app")
        conn.execute("GRANT UPDATE (purpose, expires_at, reviewer_type) ON compliance_reviewer_grants TO anon, authenticated, cyphward_app")
        assert any(r[1] == "anon" for r in _acl(conn))
        for sql in (REVOKE_FIX.read_text(), MIGRATION.read_text(), MIGRATION.read_text()):
            conn.execute(sql)
        after = _acl(conn)
        assert [r for r in after if r[1] in ("anon", "authenticated", "PUBLIC")] == []
        app_rows = [r for r in after if r[1] == "cyphward_app"]
        assert sorted(app_rows, key=str) == sorted([(None, "cyphward_app", "INSERT"), (None, "cyphward_app", "SELECT")] +
                                          [(c, "cyphward_app", "UPDATE") for c in APP_UPDATE_COLUMNS], key=str)
        for role in ("anon", "authenticated", "public"):
            for priv in ("SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"):
                assert not conn.execute("SELECT has_table_privilege(%s, 'compliance_reviewer_grants', %s) AS ok",
                                        (role, priv)).fetchone()["ok"], (role, priv)
        for column in ("reviewer_type", "purpose", "expires_at", "reviewer_email", "org_id", "granted_by"):
            assert not conn.execute("SELECT has_column_privilege('cyphward_app', 'compliance_reviewer_grants', %s, 'UPDATE') AS ok",
                                    (column,)).fetchone()["ok"], column
        assert not conn.execute("SELECT has_table_privilege('cyphward_app', 'compliance_reviewer_grants', 'DELETE') AS ok").fetchone()["ok"]
        # Additive: every new column is nullable with no default, so no table rewrite and old rows read NULL.
        cols = conn.execute(
            "SELECT column_name, is_nullable, column_default FROM information_schema.columns "
            "WHERE table_name = 'compliance_reviewer_grants' AND column_name = ANY(%s)",
            (["reviewer_type"] + sorted(APP_UPDATE_COLUMNS - {"revoked_at", "revoked_by"}),)).fetchall()
        assert len(cols) == 8 and all(c["is_nullable"] == "YES" and c["column_default"] is None for c in cols)
    text = MIGRATION.read_text()
    assert "SET LOCAL lock_timeout = '5s'" in text and "SET LOCAL statement_timeout = '60s'" in text


def test_a_grant_made_before_the_migration_still_works_without_a_type(rw):
    org, owner = rw.setup_org()
    uid, email = rw.make_user()
    rw.w.as_app("INSERT INTO compliance_reviewer_grants (org_id, reviewer_email, purpose, granted_by, expires_at) "
                "VALUES (%s, %s, 'Old grant', %s, now() + interval '10 days')", (org, email, owner))
    a = SimpleNamespace(uid=uid, org=org)
    overview = rw.w.client.get(f"{RB}/overview", headers=_h(rw, uid, org))
    assert overview.status_code == 200 and overview.json()["grant"]["reviewer_type"] is None
    assert _record(rw, a).status_code == 201
    assert _details(rw, a, firm="Old Firm Ltd", licence=None).status_code == 200
    assert _details(rw, a, firm="Old Firm Ltd", licence=LICENCE).status_code == 422  # no licence without the type


# ── Words ─────────────────────────────────────────────────────────────────


def test_every_new_string_avoids_claim_words(rw, mail):
    strings = [practitioner.DETAILS_AS_PROVIDED, practitioner.LICENCE_CHECKED, practitioner.FIRM_WITHHELD,
               practitioner.LICENCE_WITHHELD, *practitioner.REVIEWER_TYPES.values(),
               api.INVITATION_GONE, api.NOTE, api.GROWTH_DETAIL, reviewer.SAME_KEY_DIFFERENT,
               *reviewer_licence.REVIEWED_DETAILS, *reviewer_licence.CHECK_LABELS.values(),
               reviewer.__doc__, reviewer_licence.__doc__, reviewer_invite.__doc__, owner_reviewers.__doc__]
    subject, html, text = reviewer_invite.build("Acme Traders", "Olu Owner", "ada@practice.test", "DPCO practitioner",
                                                __import__("datetime").datetime(2026, 12, 8, tzinfo=__import__("datetime").timezone.utc),
                                                "https://app.cyphward.com/reviews/accept?grant=x")
    strings += [subject, html, text]
    for exc_text in ("Choose DPCO practitioner or Outsourced DPO.", "Add a comment, or choose Reviewed."):
        strings.append(exc_text)
    for s in strings:
        lowered = (s or "").lower()
        for word in CLAIM_WORDS:
            # The module docstrings name the rule they enforce; only user-facing strings are held to it there.
            if s in (reviewer.__doc__, reviewer_licence.__doc__, reviewer_invite.__doc__, owner_reviewers.__doc__) and word in ("verified",):
                continue
            assert word not in lowered, (word, s[:80])
    for value in (practitioner.DETAILS_AS_PROVIDED, practitioner.LICENCE_CHECKED.format(day="2026-11-08")):
        for word in ("verified", "certified", "licensed", "approved", "compliant"):
            assert word not in value.lower()
    assert practitioner.DETAILS_AS_PROVIDED == "As provided by the reviewer. Not checked by Cyphward."
    assert practitioner.LICENCE_CHECKED.format(day="2026-11-08") == \
        "Licence number checked by Cyphward against the NDPC published list on 2026-11-08"
