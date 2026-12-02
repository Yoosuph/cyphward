"""Verification that demo login is completely removed and legacy demo tokens fail closed."""
import time
from datetime import datetime, timedelta, timezone
from uuid import uuid4

import jwt
import pytest
from fastapi import HTTPException

from backend.app.core import auth as core_auth
from backend.app.core import sessions
from backend.app.core.config import AUTH_JWT_SECRET
from backend.app.core.security import hash_opaque_token
from conftest import ALICE, ORG_A


def test_demo_login_routes_are_removed_even_if_env_is_set(client, monkeypatch):
    monkeypatch.setenv("DEMO_LOGIN_ENABLED", "true")
    monkeypatch.setenv("DEMO_LOGIN_USER_ID", ALICE)
    monkeypatch.setenv("DEMO_LOGIN_ORG_ID", ORG_A)
    monkeypatch.setenv("DEMO_LOGIN_EMAIL", "alice@acme.ng")
    assert client.get("/api/v1/auth/demo-login").status_code == 404
    assert client.post("/api/v1/auth/demo-login", json={}).status_code == 404


def test_legacy_demo_access_jwt_is_permanently_rejected(client, store):
    """A previously issued signed JWT carrying demo_org_id must never be accepted
    as a full account session, even when sub and sid point at an active user."""
    sid = store.create_session(ALICE)
    now = int(time.time())
    base_claims = {
        "typ": core_auth.ACCESS_TOKEN_TYPE,
        "sub": ALICE,
        "sid": sid,
        "email": "alice@acme.ng",
        "full_name": "Alice",
        "iat": now,
        "exp": now + 3600,
    }
    # Sanity check: the same live session without demo_org_id authenticates normally.
    normal_jwt = jwt.encode(base_claims, AUTH_JWT_SECRET, algorithm="HS256")
    assert client.get("/api/v1/auth/bootstrap", headers={"Authorization": f"Bearer {normal_jwt}"}).status_code == 200

    # Adding demo_org_id (even null or a valid UUID) must fail closed with 401.
    for value in (ORG_A, None, "not-a-uuid"):
        legacy_demo_jwt = jwt.encode({**base_claims, "demo_org_id": value}, AUTH_JWT_SECRET, algorithm="HS256")
        with pytest.raises(HTTPException) as exc:
            core_auth._verify_token(legacy_demo_jwt)
        assert exc.value.status_code == 401
        resp = client.get("/api/v1/auth/bootstrap", headers={"Authorization": f"Bearer {legacy_demo_jwt}"})
        assert resp.status_code == 401
        resp_orgs = client.get("/api/v1/organizations", headers={"Authorization": f"Bearer {legacy_demo_jwt}"})
        assert resp_orgs.status_code == 401


def test_legacy_demo_refresh_token_cannot_rotate(client, store):
    """A previously issued cw-demo-v1:... refresh token must never rotate into
    a normal session, even if its hash is still stored in auth_sessions."""
    legacy_refresh = f"{sessions.DEMO_REFRESH_PREFIX}{ORG_A}:{'a' * 40}"
    now = datetime.now(timezone.utc)
    store.sessions.append({
        "id": str(uuid4()),
        "user_id": ALICE,
        "refresh_token_hash": hash_opaque_token(legacy_refresh),
        "otc_hash": None,
        "otc_expires_at": None,
        "created_at": now,
        "expires_at": now + timedelta(days=30),
        "revoked_at": None,
        "last_used_at": None,
    })
    assert sessions.rotate_refresh_token(legacy_refresh) is None

    resp = client.post("/api/v1/auth/refresh", json={"refresh_token": legacy_refresh})
    assert resp.status_code == 401

    # Sanity check: a normal refresh token on the same user rotates normally.
    normal_refresh = "normal-refresh-" + "b" * 40
    store.sessions.append({
        "id": str(uuid4()),
        "user_id": ALICE,
        "refresh_token_hash": hash_opaque_token(normal_refresh),
        "otc_hash": None,
        "otc_expires_at": None,
        "created_at": now,
        "expires_at": now + timedelta(days=30),
        "revoked_at": None,
        "last_used_at": None,
    })
    ok = client.post("/api/v1/auth/refresh", json={"refresh_token": normal_refresh})
    assert ok.status_code == 200
    assert "demo_session" not in ok.json()["user"]
