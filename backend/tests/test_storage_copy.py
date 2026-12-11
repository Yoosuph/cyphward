"""Copying evidence files between storage backends (Supabase → S3 at the move), verified by SHA-256."""
import hashlib

import pytest

from backend.app.storage import StorageError
from backend.app.storage.memory import MemoryStorage

FILES = {"org/1/a": b"alpha", "org/1/b": b"bravo", "org/2/c": b"charlie"}


def _source():
    source = MemoryStorage()
    for path, data in FILES.items():
        source.put(path, data, "application/pdf")
    return source


def _digest(storage, path):
    return hashlib.sha256(storage.get(path, 1024)).hexdigest()


def test_copies_every_object_byte_for_byte():
    from backend.app.storage.copy import copy_objects

    source, target = _source(), MemoryStorage()
    report = copy_objects(source, target, max_bytes=1024)
    assert sorted(report.copied) == sorted(FILES) and report.already_present == []
    assert {p: _digest(target, p) for p in FILES} == {p: hashlib.sha256(d).hexdigest() for p, d in FILES.items()}


def test_rerun_skips_identical_objects():
    from backend.app.storage.copy import copy_objects

    source, target = _source(), MemoryStorage()
    copy_objects(source, target, max_bytes=1024)
    again = copy_objects(source, target, max_bytes=1024)
    assert again.copied == [] and sorted(again.already_present) == sorted(FILES)


def test_conflicting_object_stops_the_copy():
    from backend.app.storage.copy import copy_objects

    source, target = _source(), MemoryStorage()
    target.put("org/1/b", b"different", "application/pdf")
    with pytest.raises(StorageError) as raised:
        copy_objects(source, target, max_bytes=1024)
    assert "org/1/b" in str(raised.value)
    assert target.get("org/1/b", 1024) == b"different"


def test_prefix_limits_the_copy():
    from backend.app.storage.copy import copy_objects

    source, target = _source(), MemoryStorage()
    report = copy_objects(source, target, prefix="org/2/", max_bytes=1024)
    assert report.copied == ["org/2/c"]
    assert [o.path for o in target.list_objects("")] == ["org/2/c"]


def test_a_copy_that_does_not_read_back_intact_fails():
    from backend.app.storage.copy import copy_objects

    class Corrupting(MemoryStorage):
        def put(self, path, data, content_type):
            super().put(path, data[::-1], content_type)

    with pytest.raises(StorageError) as raised:
        copy_objects(_source(), Corrupting(), max_bytes=1024)
    assert "org/1/a" in str(raised.value)


def test_cli_prints_counts_and_paths_only(monkeypatch, capsys):
    from backend.app.storage import copy as copy_module

    source, target = _source(), MemoryStorage()
    made = {}
    monkeypatch.setattr(copy_module.SupabaseStorage, "from_env", classmethod(lambda cls: source))
    monkeypatch.setattr(copy_module, "S3Storage", lambda bucket, region: made.setdefault((bucket, region), target))
    monkeypatch.setenv("AWS_REGION", "af-south-1")
    assert copy_module.main(["--to-s3-bucket", "cyphward-evidence-files-x"]) == 0
    out = capsys.readouterr().out
    assert made == {("cyphward-evidence-files-x", "af-south-1"): target}
    assert out.strip().splitlines()[-1] == "copied 3, already present 0"
    assert all(line.split(" ", 1)[0] in {"copied", "present"} for line in out.strip().splitlines())
