"""The reviewer-grant purpose keeps the strict wording rule, and a refusal tells the owner what to write instead."""
import pytest

from backend.app.compliance import practitioner, reviewer


def _purpose(text):
    return practitioner.clean_text(text, "Purpose", reviewer.PURPOSE_MAX, required=True, guidance=reviewer.PURPOSE_GUIDANCE)


@pytest.mark.parametrize("text", ["Annual NDPA readiness review", "Review of our privacy notice and records",
                                  "DPO review of our data protection documents", "Quarterly audit of NDPA obligations"])
def test_ordinary_purposes_are_accepted(text):
    assert _purpose(text) == text


@pytest.mark.parametrize("text", [
    "Annual NDPA compliance review", "full compliance", "in compliance with NDPA", "95% compliance review",
    "compliance audit passed", "compliance check ✅", "Confirm we are compliant", "Check the compliance score",
    "non-compliance review", "c0mpliant now", "certified readiness",
])
def test_compliance_wording_is_refused_with_a_usable_message(text):
    with pytest.raises(practitioner.TextError) as exc:
        _purpose(text)
    message = str(exc.value)
    assert message.startswith("The purpose can't include '")
    assert "Annual NDPA readiness review" in message  # an example that is accepted
    assert "compiian" not in message and "compiiance" not in message  # never the folded spelling
    assert _purpose("Annual NDPA readiness review")


@pytest.mark.parametrize("text, shown", [
    ("Annual NDPA compliance review", "'compliance'"),
    ("Confirm we are compliant", "'compliant'"),
    ("Check the compliance score", "'compliance score'"),
    ("c0mpliant now", "'c0mpliant'"),
    ("Something was met", "'met'"),
    ("comp liance review", "'comp liance'"),
    ("c.o.m.p.l.i.a.n.t", "'c.o.m.p.l.i.a.n.t'"),
    ("comp-liant review", "'comp-liant'"),
])
def test_the_refusal_names_the_words_as_typed(text, shown):
    with pytest.raises(practitioner.TextError) as exc:
        _purpose(text)
    assert shown in str(exc.value)


def test_review_notes_keep_their_own_message():
    with pytest.raises(practitioner.TextError) as exc:
        practitioner.clean_text("They are compliant", "Comment", required=True)
    assert str(exc.value).startswith("Describe what you reviewed") and "'compliant'" in str(exc.value)
