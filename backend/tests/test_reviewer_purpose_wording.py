"""The owner's reviewer-grant purpose may name "compliance" as an activity; every conclusion is still refused."""
import pytest

from backend.app.compliance import practitioner, reviewer


def _purpose(text):
    return practitioner.clean_text(text, "Purpose", reviewer.PURPOSE_MAX, required=True, compliance_activity=True)


@pytest.mark.parametrize("text", [
    "Annual NDPA compliance review",
    "Compliance audit for 2026",
    "DPO review of our compliance documents",
    "NDPA-compliance review",
    "Quarterly compliance check",
    "Review our compliance programme",
])
def test_purposes_naming_compliance_as_an_activity_are_accepted(text):
    assert practitioner.violation(text, compliance_activity=True) is None
    assert _purpose(text) == text


@pytest.mark.parametrize("text", [
    # conclusions and qualified uses of the word itself
    "full compliance", "in compliance", "in full compliance with NDPA", "compliance with s.25", "compliance achieved",
    "compliance confirmed", "compliance verified", "compliance attained", "compliance passed", "100% compliance",
    "NDPA compliance: 100%", "compliance: yes", "Compliance ✅", "compliance ready", "compliance-ready",
    "NDPA compliance met today", "non-compliance review", "non compliance found", "full compliance review",
    "100% compliance review", "in compliance review", "compliance review met",
    # phrases and disguises that were always refused
    "Confirm we are compliant", "fully compliant", "Check the compliance score", "We found partial compliance",
    "noncompliance review", "compl iance review", "c0mpliant now", "The organisation complies with section 25",
    "certified readiness",
])
def test_conclusions_are_still_refused_in_the_purpose(text):
    assert practitioner.violation(text, compliance_activity=True)
    with pytest.raises(practitioner.TextError):
        _purpose(text)


def test_every_other_field_stays_strict_about_compliance():
    assert practitioner.violation("Annual NDPA compliance review")  # reviewer notes, clause notes, names, firms
    assert practitioner.safe_text("NDPA compliance review") == practitioner.WITHHELD


@pytest.mark.parametrize("text, shown", [
    ("Confirm we are compliant", "'compliant'"),
    ("Check the compliance score", "'compliance score'"),
    ("c0mpliant now", "'c0mpliant'"),
    ("Something was met", "'met'"),
    ("comp liance review", "'comp liance'"),
])
def test_the_refusal_names_the_words_as_typed(text, shown):
    with pytest.raises(practitioner.TextError) as exc:
        _purpose(text)
    assert shown in str(exc.value)
    assert "compiian" not in str(exc.value) and "compiiance" not in str(exc.value)
