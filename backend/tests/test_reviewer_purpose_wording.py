"""The owner's reviewer-grant purpose may name "compliance" (why access is given); conclusions are still refused."""
import pytest

from backend.app.compliance import practitioner, reviewer

ALLOW = reviewer.PURPOSE_ALLOWED_WORDS


@pytest.mark.parametrize("text", [
    "Annual NDPA compliance review",
    "Compliance audit for 2026",
    "DPO review of our compliance documents",
    "NDPA-compliance review",
])
def test_purposes_naming_compliance_are_accepted(text):
    assert practitioner.violation(text, ALLOW) is None
    assert practitioner.clean_text(text, "Purpose", reviewer.PURPOSE_MAX, required=True, allow=ALLOW) == text


@pytest.mark.parametrize("text", [
    "Confirm we are compliant", "fully compliant", "Check the compliance score", "We found partial compliance",
    "noncompliance review", "compl iance review", "c0mpliant now", "The organisation complies with section 25",
    "certified readiness",
])
def test_conclusions_are_still_refused_in_the_purpose(text):
    assert practitioner.violation(text, ALLOW)
    with pytest.raises(practitioner.TextError):
        practitioner.clean_text(text, "Purpose", reviewer.PURPOSE_MAX, required=True, allow=ALLOW)


def test_other_fields_stay_strict_about_compliance():
    assert practitioner.violation("Annual NDPA compliance review")  # no allowance: reviewer notes, clause notes
    assert practitioner.safe_text("NDPA compliance review") == practitioner.WITHHELD


@pytest.mark.parametrize("text, shown", [
    ("Confirm we are compliant", "'compliant'"),
    ("Check the compliance score", "'compliance score'"),
    ("c0mpliant now", "'c0mpliant'"),
])
def test_the_refusal_names_the_words_as_typed(text, shown):
    with pytest.raises(practitioner.TextError) as exc:
        practitioner.clean_text(text, "Purpose", reviewer.PURPOSE_MAX, required=True, allow=ALLOW)
    assert shown in str(exc.value)
    assert "compiian" not in str(exc.value)
