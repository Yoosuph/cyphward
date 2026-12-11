"""The RDS certificate bundle the API verifies its database connection against (sslmode=verify-full)."""
from datetime import datetime, timezone
from pathlib import Path

from cryptography import x509

BUNDLE = Path(__file__).resolve().parents[1] / "certs" / "rds-af-south-1-bundle.pem"


def test_bundle_holds_only_amazon_rds_af_south_1_cas():
    certs = x509.load_pem_x509_certificates(BUNDLE.read_bytes())
    assert len(certs) >= 1
    for cert in certs:
        assert "Amazon RDS af-south-1" in cert.subject.rfc4514_string()
        assert cert.extensions.get_extension_for_class(x509.BasicConstraints).value.ca is True
        assert cert.not_valid_after_utc > datetime(2030, 1, 1, tzinfo=timezone.utc)
