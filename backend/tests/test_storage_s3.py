"""S3 evidence storage, exercised against botocore's Stubber: real request building and validation, no network."""
import io
from datetime import datetime, timezone
from urllib.parse import parse_qs, urlparse

import pytest
from botocore.response import StreamingBody
from botocore.stub import Stubber

BUCKET = "cyphward-evidence-files-test"


@pytest.fixture
def s3(monkeypatch):
    # Fake credentials only: never the machine's own profile, and the Stubber refuses any real request.
    for name in ("AWS_PROFILE", "AWS_SESSION_TOKEN", "AWS_SECURITY_TOKEN"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "AKIATESTTESTTESTTEST")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "test-secret")
    monkeypatch.setenv("AWS_CONFIG_FILE", "/dev/null")
    monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", "/dev/null")
    from backend.app.storage.s3 import S3Storage

    storage = S3Storage(BUCKET)
    with Stubber(storage.client) as stub:
        yield storage, stub
        stub.assert_no_pending_responses()


class _CountingRaw(io.BytesIO):
    reads = 0

    def read(self, *args):
        type(self).reads += 1
        return super().read(*args)


def test_put_never_overwrites(s3):
    from backend.app.storage import StorageError

    storage, stub = s3
    expected = {"Bucket": BUCKET, "Key": "org/1/a.pdf", "Body": b"data", "ContentType": "application/pdf",
                "CacheControl": "no-store", "IfNoneMatch": "*"}
    stub.add_response("put_object", {}, expected)
    storage.put("org/1/a.pdf", b"data", "application/pdf")

    stub.add_client_error("put_object", service_error_code="PreconditionFailed", http_status_code=412,
                          expected_params=expected)
    with pytest.raises(StorageError):
        storage.put("org/1/a.pdf", b"data", "application/pdf")


def test_get_reads_bytes_and_enforces_limit(s3):
    from backend.app.storage import StorageError, StorageObjectNotFound

    storage, stub = s3
    stub.add_response("get_object", {"Body": StreamingBody(io.BytesIO(b"hello"), 5), "ContentLength": 5},
                      {"Bucket": BUCKET, "Key": "org/1/a.txt"})
    assert storage.get("org/1/a.txt", max_bytes=5) == b"hello"

    _CountingRaw.reads = 0
    stub.add_response("get_object", {"Body": StreamingBody(_CountingRaw(b"123456"), 6), "ContentLength": 6},
                      {"Bucket": BUCKET, "Key": "org/1/big.txt"})
    with pytest.raises(StorageError):
        storage.get("org/1/big.txt", max_bytes=5)
    assert _CountingRaw.reads == 0

    stub.add_client_error("get_object", service_error_code="NoSuchKey", http_status_code=404,
                          expected_params={"Bucket": BUCKET, "Key": "org/1/gone.txt"})
    with pytest.raises(StorageObjectNotFound):
        storage.get("org/1/gone.txt", max_bytes=5)


def test_get_without_a_length_still_stops_past_the_limit(s3):
    from backend.app.storage import StorageError

    storage, stub = s3
    stub.add_response("get_object", {"Body": StreamingBody(io.BytesIO(b"123456"), 6)},
                      {"Bucket": BUCKET, "Key": "org/1/big.txt"})
    with pytest.raises(StorageError):
        storage.get("org/1/big.txt", max_bytes=5)


def test_delete_missing_is_not_an_error(s3):
    storage, stub = s3
    stub.add_response("delete_object", {}, {"Bucket": BUCKET, "Key": "org/1/a.pdf"})
    storage.delete("org/1/a.pdf")
    stub.add_client_error("delete_object", service_error_code="NoSuchKey", http_status_code=404,
                          expected_params={"Bucket": BUCKET, "Key": "org/1/gone.pdf"})
    storage.delete("org/1/gone.pdf")


def test_list_objects_is_folder_scoped_and_paginates(s3):
    from backend.app.storage import StoredObject

    storage, stub = s3
    t1 = datetime(2026, 12, 1, 10, 0, tzinfo=timezone.utc)
    t2 = datetime(2026, 12, 2, 10, 0, tzinfo=timezone.utc)
    stub.add_response("list_objects_v2",
                      {"Contents": [{"Key": "org/1/a", "LastModified": t1}], "IsTruncated": True,
                       "NextContinuationToken": "page-2"},
                      {"Bucket": BUCKET, "Prefix": "org/1/"})
    stub.add_response("list_objects_v2",
                      {"Contents": [{"Key": "org/1/b", "LastModified": t2}], "IsTruncated": False},
                      {"Bucket": BUCKET, "Prefix": "org/1/", "ContinuationToken": "page-2"})
    assert storage.list_objects("org/1") == [StoredObject("org/1/a", t1.timestamp()),
                                              StoredObject("org/1/b", t2.timestamp())]


def test_delete_prefix_batches_and_reports_errors(s3):
    from backend.app.storage import StorageError

    storage, stub = s3
    now = datetime(2026, 12, 1, tzinfo=timezone.utc)
    keys = ["org/1/a", "org/1/b", "org/1/c"]
    listing = {"Contents": [{"Key": k, "LastModified": now} for k in keys], "IsTruncated": False}
    delete = {"Bucket": BUCKET, "Delete": {"Objects": [{"Key": k} for k in keys], "Quiet": True}}

    stub.add_response("list_objects_v2", listing, {"Bucket": BUCKET, "Prefix": "org/1/"})
    stub.add_response("delete_objects", {}, delete)
    assert storage.delete_prefix("org/1/") == 3

    stub.add_response("list_objects_v2", listing, {"Bucket": BUCKET, "Prefix": "org/1/"})
    stub.add_response("delete_objects", {"Errors": [{"Key": "org/1/b", "Code": "AccessDenied",
                                                     "Message": "secret-body"}]}, delete)
    with pytest.raises(StorageError) as raised:
        storage.delete_prefix("org/1/")
    assert "secret-body" not in str(raised.value)


def test_signed_url_is_regional_and_names_the_download(s3):
    storage, stub = s3
    stub.add_response("head_object", {"ContentLength": 4}, {"Bucket": BUCKET, "Key": "org/1/a.pdf"})
    url = storage.create_signed_url("org/1/a.pdf", 60, 'Résumé "x".pdf')
    parsed = urlparse(url)
    query = parse_qs(parsed.query)
    assert parsed.scheme == "https"
    assert parsed.hostname == f"{BUCKET}.s3.af-south-1.amazonaws.com"
    assert parsed.path == "/org/1/a.pdf"
    assert query["X-Amz-Expires"] == ["60"]
    assert query["response-content-disposition"] == [
        "attachment; filename=\"R_sum_ _x_.pdf\"; filename*=UTF-8''R%C3%A9sum%C3%A9%20%22x%22.pdf"]


def test_signed_url_fallback_strips_control_characters(s3):
    storage, stub = s3
    stub.add_response("head_object", {"ContentLength": 4}, {"Bucket": BUCKET, "Key": "org/1/a.pdf"})
    url = storage.create_signed_url("org/1/a.pdf", 60, "a\r\nb\\c.pdf")
    disposition = parse_qs(urlparse(url).query)["response-content-disposition"][0]
    assert disposition.startswith('attachment; filename="a__b_c.pdf"; ')
    assert "\r" not in disposition and "\n" not in disposition


def test_signed_url_for_a_missing_file_is_not_found(s3):
    # The download route answers "not in storage" (api/compliance.py) only if signing reports the missing object.
    from backend.app.storage import StorageObjectNotFound

    storage, stub = s3
    stub.add_client_error("head_object", service_error_code="404", http_status_code=404,
                          expected_params={"Bucket": BUCKET, "Key": "org/1/gone.pdf"})
    with pytest.raises(StorageObjectNotFound):
        storage.create_signed_url("org/1/gone.pdf", 60, "gone.pdf")


@pytest.mark.parametrize("prefix", ["", "/", "  "])
def test_delete_prefix_refuses_the_whole_bucket(s3, monkeypatch, prefix):
    from backend.app.storage import StorageError

    storage, _ = s3
    monkeypatch.setattr(storage, "_call", lambda *a, **k: pytest.fail("S3 was called"))  # BaseException: not swallowed
    with pytest.raises(StorageError):
        storage.delete_prefix(prefix)


def test_errors_never_leak_response_text(s3, caplog):
    from backend.app.storage import StorageError

    storage, stub = s3
    stub.add_client_error("put_object", service_error_code="AccessDenied", service_message="secret-body",
                          http_status_code=403)
    with pytest.raises(StorageError) as raised:
        storage.put("org/1/a.pdf", b"data", "application/pdf")
    assert "secret-body" not in str(raised.value)
    assert raised.value.__cause__ is None and raised.value.__suppress_context__  # no chained AWS error in tracebacks
    assert "secret-body" not in caplog.text


def test_get_storage_selects_backend(monkeypatch):
    from backend.app import storage as file_storage
    from backend.app.storage import StorageNotConfigured, SupabaseStorage
    from backend.app.storage.s3 import S3Storage

    file_storage.set_storage(None)
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "AKIATESTTESTTESTTEST")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "test-secret")

    monkeypatch.setenv("SUPABASE_URL", "https://proj.example.test")
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", "service-key")
    monkeypatch.delenv("EVIDENCE_STORAGE_BACKEND", raising=False)
    assert isinstance(file_storage.get_storage(), SupabaseStorage)

    monkeypatch.setenv("EVIDENCE_STORAGE_BACKEND", "s3")
    monkeypatch.setenv("EVIDENCE_S3_BUCKET", "b")
    chosen = file_storage.get_storage()
    assert isinstance(chosen, S3Storage) and chosen.bucket == "b"

    monkeypatch.setenv("EVIDENCE_STORAGE_BACKEND", "ftp")
    with pytest.raises(StorageNotConfigured):
        file_storage.get_storage()

    monkeypatch.setenv("EVIDENCE_STORAGE_BACKEND", "s3")
    monkeypatch.delenv("EVIDENCE_S3_BUCKET")
    with pytest.raises(StorageNotConfigured):
        file_storage.get_storage()
