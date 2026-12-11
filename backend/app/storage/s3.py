"""Amazon S3 storage for evidence files (boto3), authenticated by the API instance's IAM role.

Selected with EVIDENCE_STORAGE_BACKEND=s3 and EVIDENCE_S3_BUCKET. No keys live in the environment: boto3 takes
short-lived credentials from the instance metadata service. Errors are fixed text plus the AWS error code, never
a response body, header, key or URL.

Signed URLs are SigV4 presigned GETs on the regional virtual-hosted endpoint, carrying the download name as a
`response-content-disposition` override, so the browser saves the file under its original name.
"""
import logging
import os
import re
from typing import Any, Dict, List, Optional
from urllib.parse import quote

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

from backend.app.storage.base import StorageError, StorageNotConfigured, StorageObjectNotFound, StoredObject

logger = logging.getLogger("cyphward.storage")

DEFAULT_REGION = "af-south-1"
MAX_LIST_OBJECTS = 100_000  # a runaway listing stops here instead of looping
DELETE_BATCH = 1000  # the S3 DeleteObjects limit
_MISSING = {"NoSuchKey", "NotFound", "404"}
_OVERWRITE = {"PreconditionFailed", "ConditionalRequestConflict"}
_SAFE_CODE = re.compile(r"^[A-Za-z0-9.]{1,64}$")


def content_disposition(download_name: str) -> str:
    """`attachment` with an ASCII fallback name (quotes, backslashes, control and non-ASCII characters become `_`)
    and the exact name in RFC 5987 form."""
    fallback = "".join(c if 32 <= ord(c) < 127 and c not in '"\\' else "_" for c in download_name)
    return f"attachment; filename=\"{fallback}\"; filename*=UTF-8''{quote(download_name, safe='')}"


def _code(exc: ClientError) -> str:
    code = str((exc.response.get("Error") or {}).get("Code") or "")
    return code if _SAFE_CODE.match(code) else "an error"


def _status(exc: ClientError) -> Optional[int]:
    return (exc.response.get("ResponseMetadata") or {}).get("HTTPStatusCode")


class S3Storage:
    def __init__(self, bucket: str, *, client: Any = None, region: str = DEFAULT_REGION) -> None:
        if not bucket:
            raise StorageNotConfigured("File storage is not configured on this server.")
        self.bucket = bucket
        self.client = client if client is not None else boto3.session.Session().client("s3", config=Config(
            region_name=region, signature_version="s3v4", s3={"addressing_style": "virtual"},
            connect_timeout=5, read_timeout=30, retries={"max_attempts": 3, "mode": "standard"}))

    @classmethod
    def from_env(cls) -> "S3Storage":
        bucket = (os.environ.get("EVIDENCE_S3_BUCKET") or "").strip()
        if not bucket:
            raise StorageNotConfigured("File storage is not configured on this server.")
        region = (os.environ.get("AWS_REGION") or "").strip() or DEFAULT_REGION
        return cls(bucket, region=region)

    # ── plumbing ──────────────────────────────────────────────────────────────

    def _call(self, operation: str, *, missing: str = "error", **params: Any) -> Optional[Dict[str, Any]]:
        """Run one S3 call. `missing`: "error" (a missing key is a plain failure), "not_found" (raise
        StorageObjectNotFound) or "ignore" (return None)."""
        try:
            return getattr(self.client, operation)(**params)
        except ClientError as exc:
            code = _code(exc)
            if missing != "error" and (code in _MISSING or _status(exc) == 404):
                if missing == "ignore":
                    return None
                raise StorageObjectNotFound("The file is not in storage.") from None
            logger.warning("storage %s answered %s", operation, code)
            if code in _OVERWRITE:
                raise StorageError("The storage service refused to overwrite an object.") from None
            raise StorageError(f"The storage service answered {code}.") from None
        except BotoCoreError as exc:
            logger.warning("storage %s failed (%s)", operation, type(exc).__name__)
            raise StorageError("The storage service could not be reached.") from None

    # ── interface ─────────────────────────────────────────────────────────────

    def put(self, path: str, data: bytes, content_type: str) -> None:
        self._call("put_object", Bucket=self.bucket, Key=path, Body=data, ContentType=content_type,
                   CacheControl="no-store", IfNoneMatch="*")

    def create_signed_url(self, path: str, expires_in: int, download_name: str) -> str:
        # Signing alone never contacts S3; check the object exists so a missing file is reported, as callers expect.
        self._call("head_object", missing="not_found", Bucket=self.bucket, Key=path)
        try:
            return self.client.generate_presigned_url("get_object", ExpiresIn=int(expires_in), Params={
                "Bucket": self.bucket, "Key": path, "ResponseContentDisposition": content_disposition(download_name)})
        except (BotoCoreError, ClientError) as exc:
            logger.warning("storage presign failed (%s)", type(exc).__name__)
            raise StorageError("The storage service could not create a link.") from None

    def get(self, path: str, max_bytes: int) -> bytes:
        response = self._call("get_object", missing="not_found", Bucket=self.bucket, Key=path)
        body = response["Body"]
        try:
            length = response.get("ContentLength")
            if length is not None and length > max_bytes:
                raise StorageError("The stored file is larger than expected.")
            data = body.read(max_bytes + 1)
        except (BotoCoreError, OSError) as exc:
            logger.warning("storage GET read failed (%s)", type(exc).__name__)
            raise StorageError("The storage service could not be reached.") from None
        finally:
            body.close()
        if len(data) > max_bytes:
            raise StorageError("The stored file is larger than expected.")
        return data

    def delete(self, path: str) -> None:
        self._call("delete_object", missing="ignore", Bucket=self.bucket, Key=path)

    def list_objects(self, prefix: str) -> List[StoredObject]:
        """Every object under the folder `prefix` (`org/1` never matches `org/10/...`)."""
        folder = prefix.strip("/")
        params: Dict[str, Any] = {"Bucket": self.bucket}
        if folder:
            params["Prefix"] = f"{folder}/"
        found: List[StoredObject] = []
        token: Optional[str] = None
        while True:
            response = self._call("list_objects_v2", **(dict(params, ContinuationToken=token) if token else params))
            for item in response.get("Contents") or []:
                modified = item.get("LastModified")
                found.append(StoredObject(item["Key"], modified.timestamp() if modified else None))
            if len(found) > MAX_LIST_OBJECTS:
                raise StorageError("The storage listing is too large to process.")
            if not response.get("IsTruncated"):
                return found
            token = response.get("NextContinuationToken")
            if not token:
                raise StorageError("The storage service returned an unexpected listing.")

    def delete_prefix(self, prefix: str) -> int:
        if not prefix.strip().strip("/"):
            raise StorageError("Refusing to delete every file in storage.")
        objects = self.list_objects(prefix)
        removed = 0
        for i in range(0, len(objects), DELETE_BATCH):
            keys = [o.path for o in objects[i:i + DELETE_BATCH]]
            response = self._call("delete_objects", Bucket=self.bucket,
                                  Delete={"Objects": [{"Key": k} for k in keys], "Quiet": True})
            errors = response.get("Errors") or []
            if errors:
                first = str(errors[0].get("Code") or "")
                logger.warning("storage delete_objects left %d objects (%s)", len(errors),
                               first if _SAFE_CODE.match(first) else "an error")
                raise StorageError("The storage service could not delete every file.")
            removed += len(keys)
        return removed
