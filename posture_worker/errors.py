"""Structured, sanitized collector errors (never carry credentials or raw tracebacks)."""
import re

from backend.app.posture.contracts import contains_control_chars

_CODE_RE = re.compile(r"^[a-z0-9_]{2,64}\Z")


def sanitize_error_summary(text: str, fallback: str = "Collection failed.") -> str:
    cleaned = " ".join((text or "").split())
    if not cleaned:
        cleaned = fallback
    # Strip any Unicode Cc control characters so Core's RunFailurePayload never rejects it.
    cleaned = "".join(ch for ch in cleaned if not contains_control_chars(ch))
    cleaned = cleaned.strip() or fallback
    return cleaned[:290]


class CollectorError(Exception):
    """Expected operational or authentication failure during a posture run."""

    def __init__(self, error_code: str, summary: str, *, permanent: bool = False):
        code = error_code if _CODE_RE.match(error_code or "") else "collector_error"
        self.error_code = code
        self.summary = sanitize_error_summary(summary)
        self.permanent = permanent
        super().__init__(f"{self.error_code}: {self.summary}")
