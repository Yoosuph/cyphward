"""File storage for evidence files: `get_storage()` is the one way in; tests install a MemoryStorage.

EVIDENCE_STORAGE_BACKEND chooses the backend: unset or `supabase` (SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY), or
`s3` (EVIDENCE_S3_BUCKET, optional AWS_REGION, credentials from the instance role)."""
from typing import Optional

from backend.app.storage.base import Storage, StorageError, StorageNotConfigured, StorageObjectNotFound, StoredObject
from backend.app.storage.supabase import BUCKET, SupabaseStorage

_override: Optional[Storage] = None
_cached: Optional[tuple] = None


def set_storage(storage: Optional[Storage]) -> None:
    """Install (or clear, with None) the storage every call uses. Tests install the in-memory fake."""
    global _override
    _override = storage


def get_storage() -> Storage:
    global _cached
    if _override is not None:
        return _override
    import os
    backend = (os.environ.get("EVIDENCE_STORAGE_BACKEND") or "").strip().lower()
    marker = (backend, os.environ.get("EVIDENCE_S3_BUCKET"), os.environ.get("AWS_REGION"),
              os.environ.get("SUPABASE_URL"), os.environ.get("SUPABASE_SERVICE_ROLE_KEY"))
    if _cached is None or _cached[0] != marker:
        if backend in ("", "supabase"):
            chosen: Storage = SupabaseStorage.from_env()
        elif backend == "s3":
            from backend.app.storage.s3 import S3Storage  # boto3 loads only when S3 is chosen
            chosen = S3Storage.from_env()
        else:
            raise StorageNotConfigured("File storage is not configured on this server.")
        _cached = (marker, chosen)
    return _cached[1]


def uploads_enabled() -> bool:
    """The operator's switch for new uploads (EVIDENCE_UPLOADS_ENABLED, off unless true/1/on/yes). Separate from the
    storage settings, so uploads can be turned off without touching downloads, removal or closing a workspace."""
    import os
    return (os.environ.get("EVIDENCE_UPLOADS_ENABLED") or "").strip().lower() in {"1", "true", "on", "yes"}


def is_configured() -> bool:
    try:
        get_storage()
        return True
    except StorageNotConfigured:
        return False


__all__ = ["BUCKET", "Storage", "StorageError", "StorageNotConfigured", "StorageObjectNotFound", "StoredObject",
           "SupabaseStorage", "get_storage", "is_configured", "set_storage", "uploads_enabled"]
