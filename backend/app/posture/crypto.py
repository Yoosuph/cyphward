"""Asymmetric sealed-envelope encryption for internal posture secrets.

Design (bank / regulated-enterprise threat model):
- The public API (`cyphward-api`) holds ONLY the public sealing key
  (`POSTURE_SEAL_PUBLIC_KEY`). It can seal a customer's Microsoft 365 client
  secret on write, and can NEVER decrypt any stored secret.
- Only the isolated outbound-only posture collector worker holds the private
  unsealing key(s) (`POSTURE_SEAL_PRIVATE_KEYS`), with key-id (`kid`) lookup
  for zero-downtime key rotation.
- Cipher suite: Ephemeral X25519 ECDH + HKDF-SHA256 + AES-256-GCM.
- Tenant binding: AEAD Associated Data binds every ciphertext to
  `(kid, org_id, connection_id, provider)`, so transplanting a ciphertext to
  another organisation, connection row, provider, or key id fails authentication
  (`InvalidTag`).
- AWS connections never use this module: AWS uses cross-account AssumeRole with
  a server-generated ExternalId and stores zero customer secrets.
"""
import base64
import os
import re
import secrets
import unicodedata
from typing import Dict, Optional, Tuple
from uuid import UUID

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

ENVELOPE_PREFIX = "cw-seal-v1"
_KID_RE = re.compile(r"^[A-Za-z0-9_-]{1,32}\Z")
_B64U_RE = re.compile(r"^[A-Za-z0-9_-]+\Z")
_PROVIDER_RE = re.compile(r"^[a-z0-9_]{2,32}\Z")
_HKDF_INFO = b"cyphward-posture-seal-v1"
_NONCE_BYTES = 12
_X25519_KEY_BYTES = 32
_ZERO_SHARED_SECRET = b"\x00" * _X25519_KEY_BYTES


class PostureCryptoNotConfigured(RuntimeError):
    """Raised when the sealing/unsealing key is missing or malformed (fail closed)."""


class PostureSealError(ValueError):
    """Raised when an envelope is malformed, uses an unknown kid, or fails AEAD verification."""


def _b64u_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def _b64u_decode(text: str) -> bytes:
    """Strict canonical unpadded base64url decoder (rejects stray chars, whitespace, non-zero trailing bits)."""
    if not isinstance(text, str) or not text or not _B64U_RE.match(text):
        raise PostureSealError("Invalid base64url encoding in sealed secret.")
    padded = text + "=" * (-len(text) % 4)
    try:
        decoded = base64.urlsafe_b64decode(padded.encode("ascii"))
    except Exception as exc:
        raise PostureSealError("Invalid base64url encoding in sealed secret.") from exc
    if _b64u_encode(decoded) != text:
        raise PostureSealError("Non-canonical base64url encoding in sealed secret.")
    return decoded


def _norm_aad_id(value: str, label: str) -> str:
    raw = str(value or "").strip()
    if not raw or ":" in raw or any(unicodedata.category(ch) == "Cc" for ch in raw):
        raise PostureSealError(f"Invalid {label} for sealed secret AAD.")
    try:
        return str(UUID(raw))
    except ValueError:
        return raw


def _aad(kid: str, org_id: str, connection_id: str, provider: str) -> bytes:
    if not _KID_RE.match(kid or ""):
        raise PostureSealError("Invalid kid for sealed secret AAD.")
    prov = (provider or "").strip()
    if not _PROVIDER_RE.match(prov):
        raise PostureSealError("Invalid provider for sealed secret AAD.")
    org = _norm_aad_id(org_id, "org_id")
    cid = _norm_aad_id(connection_id, "connection_id")
    return f"{ENVELOPE_PREFIX}:{kid}:{org}:{cid}:{prov}".encode("utf-8")


def _parse_key_spec(spec: str) -> Tuple[str, bytes]:
    raw = (spec or "").strip()
    if ":" not in raw:
        raise PostureCryptoNotConfigured("Sealing key must have format '<kid>:<base64url-32-bytes>'.")
    kid, b64_key = raw.split(":", 1)
    kid = kid.strip()
    if not _KID_RE.match(kid):
        raise PostureCryptoNotConfigured("Invalid sealing key id.")
    try:
        key_bytes = _b64u_decode(b64_key.strip())
    except PostureSealError as exc:
        raise PostureCryptoNotConfigured("Invalid base64url key material.") from exc
    if len(key_bytes) != _X25519_KEY_BYTES:
        raise PostureCryptoNotConfigured("X25519 key material must be exactly 32 bytes.")
    return kid, key_bytes


def generate_keypair(kid: str = "k1") -> Tuple[str, str]:
    """Generate a fresh `(public_key_spec, private_key_spec)` pair for setup or rotation."""
    if not isinstance(kid, str) or not _KID_RE.match(kid):
        raise ValueError("kid must match ^[A-Za-z0-9_-]{1,32}$")
    priv = X25519PrivateKey.generate()
    pub_bytes = priv.public_key().public_bytes(
        encoding=serialization.Encoding.Raw, format=serialization.PublicFormat.Raw
    )
    priv_bytes = priv.private_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PrivateFormat.Raw,
        encryption_algorithm=serialization.NoEncryption(),
    )
    return f"{kid}:{_b64u_encode(pub_bytes)}", f"{kid}:{_b64u_encode(priv_bytes)}"


def _derive_aes_key(shared_secret: bytes, eph_pub_bytes: bytes, recip_pub_bytes: bytes) -> bytes:
    return HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=eph_pub_bytes + recip_pub_bytes,
        info=_HKDF_INFO,
    ).derive(shared_secret)


def seal_secret(
    plaintext: str,
    *,
    org_id: str,
    connection_id: str,
    provider: str,
    public_key_spec: Optional[str] = None,
) -> str:
    """Seal a secret using the configured public X25519 key; bound to kid + tenant + connection via AAD."""
    if not isinstance(plaintext, str) or not plaintext:
        raise ValueError("Secret must be a non-empty string.")
    spec = public_key_spec if public_key_spec is not None else os.getenv("POSTURE_SEAL_PUBLIC_KEY", "")
    if not spec.strip():
        raise PostureCryptoNotConfigured("POSTURE_SEAL_PUBLIC_KEY is not configured.")
    kid, recip_pub_bytes = _parse_key_spec(spec)
    try:
        recip_pub = X25519PublicKey.from_public_bytes(recip_pub_bytes)
        eph_priv = X25519PrivateKey.generate()
        eph_pub_bytes = eph_priv.public_key().public_bytes(
            encoding=serialization.Encoding.Raw, format=serialization.PublicFormat.Raw
        )
        shared = eph_priv.exchange(recip_pub)
    except ValueError as exc:
        raise PostureCryptoNotConfigured("POSTURE_SEAL_PUBLIC_KEY is an invalid X25519 public key.") from exc
    if secrets.compare_digest(shared, _ZERO_SHARED_SECRET):
        raise PostureCryptoNotConfigured("POSTURE_SEAL_PUBLIC_KEY produced a degenerate X25519 shared secret.")

    aes_key = _derive_aes_key(shared, eph_pub_bytes, recip_pub_bytes)
    nonce = secrets.token_bytes(_NONCE_BYTES)
    ct = AESGCM(aes_key).encrypt(nonce, plaintext.encode("utf-8"), _aad(kid, org_id, connection_id, provider))
    return f"{ENVELOPE_PREFIX}:{kid}:{_b64u_encode(eph_pub_bytes + nonce + ct)}"


def _parse_private_keys(spec: str) -> Dict[str, bytes]:
    keys: Dict[str, bytes] = {}
    for entry in (spec or "").split(","):
        entry = entry.strip()
        if not entry:
            continue
        kid, key_bytes = _parse_key_spec(entry)
        if kid in keys:
            raise PostureCryptoNotConfigured(f"Duplicate sealing key id '{kid}' in POSTURE_SEAL_PRIVATE_KEYS.")
        keys[kid] = key_bytes
    if not keys:
        raise PostureCryptoNotConfigured("POSTURE_SEAL_PRIVATE_KEYS is not configured.")
    return keys


def unseal_secret(
    envelope: str,
    *,
    org_id: str,
    connection_id: str,
    provider: str,
    private_keys_spec: Optional[str] = None,
) -> str:
    """Unseal a ciphertext envelope on the isolated posture worker."""
    if not isinstance(envelope, str):
        raise PostureSealError("Invalid sealed secret.")
    parts = envelope.split(":")
    if len(parts) != 3 or parts[0] != ENVELOPE_PREFIX or not _KID_RE.match(parts[1]):
        raise PostureSealError("Malformed sealed secret envelope.")
    kid, payload_b64 = parts[1], parts[2]
    raw = _b64u_decode(payload_b64)
    min_len = _X25519_KEY_BYTES + _NONCE_BYTES + 16
    if len(raw) < min_len:
        raise PostureSealError("Truncated sealed secret envelope.")

    spec = private_keys_spec if private_keys_spec is not None else os.getenv("POSTURE_SEAL_PRIVATE_KEYS", "")
    key_map = _parse_private_keys(spec)
    priv_bytes = key_map.get(kid)
    if priv_bytes is None:
        raise PostureSealError(f"Unknown sealing key id '{kid}'.")

    recip_priv = X25519PrivateKey.from_private_bytes(priv_bytes)
    recip_pub_bytes = recip_priv.public_key().public_bytes(
        encoding=serialization.Encoding.Raw, format=serialization.PublicFormat.Raw
    )
    eph_pub_bytes = raw[:_X25519_KEY_BYTES]
    nonce = raw[_X25519_KEY_BYTES:_X25519_KEY_BYTES + _NONCE_BYTES]
    ct = raw[_X25519_KEY_BYTES + _NONCE_BYTES:]

    try:
        shared = recip_priv.exchange(X25519PublicKey.from_public_bytes(eph_pub_bytes))
        if secrets.compare_digest(shared, _ZERO_SHARED_SECRET):
            raise PostureSealError("Degenerate X25519 shared secret.")
        aes_key = _derive_aes_key(shared, eph_pub_bytes, recip_pub_bytes)
        plaintext = AESGCM(aes_key).decrypt(nonce, ct, _aad(kid, org_id, connection_id, provider))
    except (InvalidTag, ValueError) as exc:
        raise PostureSealError("Sealed secret authentication failed.") from exc
    return plaintext.decode("utf-8")


def secret_hint(plaintext: str) -> str:
    """Return a safe masked suffix hint (never leaks short secrets)."""
    cleaned = (plaintext or "").strip()
    if len(cleaned) < 8:
        return "****"
    return f"…{cleaned[-4:]}"
