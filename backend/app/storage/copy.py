"""Copy evidence files between storage backends, verifying every object by SHA-256 after it lands.

Used once, to move the files from Supabase Storage to S3:

    python -m backend.app.storage.copy --to-s3-bucket NAME [--prefix org/<id>/]

The source is the Supabase settings in the environment; the target bucket uses the instance role. Safe to rerun:
an object already in the target with the same bytes is skipped, one with different bytes stops the copy. Prints
only paths and counts, never a key or a URL.
"""
import argparse
import hashlib
import mimetypes
import sys
from dataclasses import dataclass, field
from typing import List, Optional

from backend.app.compliance.evidence_files import MAX_BYTES
from backend.app.storage.base import Storage, StorageError
from backend.app.storage.s3 import DEFAULT_REGION, S3Storage
from backend.app.storage.supabase import SupabaseStorage


@dataclass
class CopyReport:
    copied: List[str] = field(default_factory=list)
    already_present: List[str] = field(default_factory=list)


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def copy_objects(source: Storage, target: Storage, *, prefix: str = "", max_bytes: int = MAX_BYTES) -> CopyReport:
    report = CopyReport()
    existing = {o.path for o in target.list_objects(prefix)}
    for obj in sorted(source.list_objects(prefix), key=lambda o: o.path):
        data = source.get(obj.path, max_bytes)
        digest = _sha256(data)
        if obj.path in existing:
            if _sha256(target.get(obj.path, max_bytes)) != digest:
                raise StorageError(f"{obj.path} is already in the target with different content.")
            report.already_present.append(obj.path)
            continue
        content_type = mimetypes.guess_type(obj.path)[0] or "application/octet-stream"
        target.put(obj.path, data, content_type)
        if _sha256(target.get(obj.path, max_bytes)) != digest:
            raise StorageError(f"{obj.path} did not read back intact from the target.")
        report.copied.append(obj.path)
    return report


def main(argv: Optional[List[str]] = None) -> int:
    import os

    parser = argparse.ArgumentParser(description="Copy evidence files from Supabase Storage to an S3 bucket.")
    parser.add_argument("--to-s3-bucket", required=True)
    parser.add_argument("--prefix", default="")
    args = parser.parse_args(argv)
    region = (os.environ.get("AWS_REGION") or "").strip() or DEFAULT_REGION
    try:
        report = copy_objects(SupabaseStorage.from_env(), S3Storage(args.to_s3_bucket, region=region),
                              prefix=args.prefix)
    except StorageError as exc:
        print(f"copy failed: {exc}", file=sys.stderr)
        return 1
    for path in report.copied:
        print(f"copied {path}")
    for path in report.already_present:
        print(f"present {path}")
    print(f"copied {len(report.copied)}, already present {len(report.already_present)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
