"""Reviewer invitation email (reviewer experience).

Sent from info@cyphward.com, in the same branded style as the other transactional emails, when an owner grants
reviewer access, and again when the owner asks for it to be re-sent (rate limited by the API). Revoking a grant or
its expiry sends nothing.

The link carries the grant id only: /reviews/accept?grant=<id>. It grants nothing. The page shows the organisation's
name, the reviewer type and the end date, and access still needs a sign-in with the exact email address the grant
names, confirmed by a code (compliance/reviewer.py checks it on every request).

Everything a person typed is HTML-escaped and kept to one line. The inviter's display name is also screened for
wording that states a conclusion (it is replaced, never copied); the organisation's own name is printed as it is.
"""
import logging
import re
from datetime import datetime
from html import escape
from typing import Any, Dict, Optional, Tuple
from zoneinfo import ZoneInfo

from psycopg.types.json import Jsonb

from backend.app.compliance import practitioner
from backend.app.core.config import BREVO_API_KEY, BREVO_SMTP_LOGIN, FRONTEND_URL
from backend.app.core.database import execute_one

logger = logging.getLogger("cyphward.reviewer.invite")

ACTION = "compliance.reviewer.invitation_sent"
SENDER_KIND = "general"  # info@cyphward.com
ZONE = "Africa/Lagos"
_LINE = re.compile(r"[\x00-\x1f\x7f-\x9f  ]")


def _one_line(value: Optional[str], fallback: str, limit: int = 120, screen: bool = True) -> str:
    text = " ".join(_LINE.sub(" ", value or "").split())[:limit].strip()
    if not text or (screen and practitioner.violation(text)):
        return fallback
    return text


def accept_url(grant_id: str) -> str:
    return f"{FRONTEND_URL}/reviews/accept?grant={grant_id}"


def _end_day(expires_at: datetime, zone: str = ZONE) -> str:
    try:
        local = expires_at.astimezone(ZoneInfo(zone))
    except Exception:
        local = expires_at
    return f"{local.day} {local.strftime('%B %Y')}"


def _article(label: str) -> str:
    return "an" if label[:1].lower() in "aeiou" else "a"


def build(org_name: str, inviter_name: str, reviewer_email: str, type_label: str, expires_at: datetime,
          link: str, zone: str = ZONE) -> Tuple[str, str, str]:
    """(subject, html, text). Inputs are screened here, so callers pass the stored values."""
    org = _one_line(org_name, "An organisation", screen=False)  # the organisation's own name, escaped, never reworded
    fallback_inviter = "The organisation's owner"
    inviter = _one_line(inviter_name, fallback_inviter, 80)
    kind = type_label or "reviewer"
    article = _article(kind)
    ends = _end_day(expires_at, zone)
    raw_subject = (f"You have been asked to review {org} on Cyphward" if inviter == fallback_inviter
                   else f"{inviter.split(' ')[0]} asked you to review {org} on Cyphward")
    subject = _one_line(raw_subject, "You have been asked to review an organisation on Cyphward", 150, screen=False)
    e_org, e_inviter, e_email, e_kind, e_link = (escape(org), escape(inviter), escape(reviewer_email), escape(kind), escape(link, quote=True))
    html = f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light only">
  <meta name="supported-color-schemes" content="light">
  <meta name="format-detection" content="telephone=no">
  <title>Reviewer invitation</title>
  <style>
    html {{ color-scheme: only light; -webkit-color-scheme: only light; }}
    body {{ margin: 0; padding: 0; background-color: #F3F1EC; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color-scheme: only light; -webkit-text-size-adjust: 100%; }}
    table {{ border-collapse: collapse; }}
  </style>
</head>
<body style="margin: 0; padding: 24px 0; background-color: #F3F1EC; color: #1F1A14; color-scheme: only light; -webkit-text-size-adjust: 100%;" bgcolor="#F3F1EC">
  <div style="display:none; max-height:0; overflow:hidden; font-size:1px; line-height:1px; color:#F3F1EC;">
    {e_inviter} asked you to review {e_org} on Cyphward until {ends}.
  </div>
  <center>
    <table cellpadding="0" cellspacing="0" border="0" width="100%" bgcolor="#FFFFFF" style="max-width: 520px; margin: 0 auto; background-color: #FFFFFF; border: 1px solid #E6E2DA; border-radius: 12px; overflow: hidden; box-shadow: 0 8px 30px rgba(31,26,20,0.08);">
      <tr>
        <td style="height: 4px; background: linear-gradient(90deg, #B33614, #E5532B, #FF8F6B, #E5532B); font-size: 0; line-height: 0;">&nbsp;</td>
      </tr>
      <tr>
        <td style="padding: 26px 28px 30px;">
          <div style="font-size: 11px; letter-spacing: 1.6px; text-transform: uppercase; color: #8A8377; font-weight: 700; margin-bottom: 16px;">
            CYPH<span style="color: #E5532B;">WARD</span> &middot; REVIEWER INVITATION
          </div>
          <div style="font-size: 20px; font-weight: 700; color: #16130F; letter-spacing: -0.3px; margin-bottom: 10px;">
            You have been asked to review {e_org}.
          </div>
          <div style="font-size: 14px; color: #3A352D; line-height: 1.65; margin-bottom: 14px;">
            <strong>{e_inviter}</strong> gave you reviewer access to <strong>{e_org}</strong> on Cyphward as {article}
            <strong>{e_kind}</strong>. You can read the organisation's readiness evidence and record your review notes
            until <strong>{ends}</strong>.
          </div>
          <div style="padding: 12px 14px; background-color: #FFF7F2; border: 1px solid #F0C9B4; border-radius: 8px; font-size: 13px; color: #5D564B; line-height: 1.55; margin-bottom: 16px;">
            Reviewer access is read-only. Your notes do not change any status. {e_org} can end the access at any time.
          </div>
          <div style="font-size: 14px; color: #3A352D; line-height: 1.65; margin-bottom: 20px;">
            Open the invitation, then sign in or create a Cyphward account with <strong>{e_email}</strong>.
            Access works only with this exact email address, once you have confirmed it with the code we send.
          </div>
          <div style="text-align: center; margin: 4px 0 8px;">
            <a href="{e_link}" style="display: inline-block; background-color: #E5532B; color: #FFFFFF; font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace; font-size: 13px; font-weight: 700; letter-spacing: 1.2px; text-transform: uppercase; text-decoration: none; border-radius: 8px; padding: 14px 26px;">Open invitation</a>
          </div>
        </td>
      </tr>
      <tr>
        <td style="padding: 12px 28px; background-color: #FAF9F6; border-top: 1px solid #EFECE5; font-size: 11px; color: #8A8377; line-height: 1.6;">
          You received this because {e_inviter} named <strong>{e_email}</strong> as a reviewer for {e_org}.
          If you were not expecting it, you can ignore this email. Sent by Cyphward from info@cyphward.com.<br />
          <a href="https://cyphward.com/" target="_blank" style="color: #C2410C; text-decoration: underline;">cyphward.com</a>
        </td>
      </tr>
    </table>
  </center>
</body>
</html>
"""
    text = (
        f"{inviter} gave you reviewer access to {org} on Cyphward as {article} {kind}.\n\n"
        f"You can read the organisation's readiness evidence and record your review notes until {ends}.\n"
        f"Reviewer access is read-only. Your notes do not change any status. {org} can end the access at any time.\n\n"
        f"Open the invitation, then sign in or create a Cyphward account with {reviewer_email}. Access works only with "
        "this exact email address, once you have confirmed it with the code we send.\n\n"
        f"Open the invitation: {link}\n\n"
        f"You received this because {inviter} named {reviewer_email} as a reviewer for {org}. If you were not expecting "
        "it, you can ignore this email.\n\n"
        "— Cyphward (info@cyphward.com)\n"
    )
    return subject, html, text


def mail_configured() -> bool:
    return bool(BREVO_API_KEY or BREVO_SMTP_LOGIN)


async def deliver(to_email: str, subject: str, html: str, text: str) -> bool:
    """One send through the shared mailer. Replaced in tests."""
    if not mail_configured():
        logger.info("reviewer invitation not sent: email delivery is not configured")
        return False
    from backend.app.services.mailer import send_email_async
    result = await send_email_async(to_email, subject, html, text, kind=SENDER_KIND, allow_campaign_fallback=False)
    return bool(result and result.get("success"))


async def send(grant_id: str, actor_id: str, resend: bool = False) -> Dict[str, Any]:
    """Send the invitation for an active grant (after the grant's own transaction committed) and audit the attempt,
    without any free text. A grant that ended in the meantime gets nothing."""
    row = execute_one(
        "SELECT g.id, g.org_id, g.reviewer_email, g.reviewer_type, g.expires_at, o.name AS org_name, "
        "coalesce(o.display_timezone, %s) AS zone, (SELECT coalesce(nullif(trim(full_name), ''), split_part(email, '@', 1)) "
        "FROM profiles WHERE id = %s) AS inviter FROM compliance_reviewer_grants g JOIN organizations o ON o.id = g.org_id "
        "WHERE g.id = %s AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()", (ZONE, actor_id, grant_id))
    if not row:
        return {"sent": False}
    subject, html, text = build(row["org_name"], row["inviter"] or "", row["reviewer_email"],
                                practitioner.REVIEWER_TYPES.get(row["reviewer_type"] or "", "reviewer"),
                                row["expires_at"], accept_url(str(row["id"])), row["zone"] or ZONE)
    delivered = False
    try:
        delivered = await deliver(row["reviewer_email"], subject, html, text)
    except Exception:
        logger.exception("reviewer invitation for grant %s failed", grant_id)
    try:
        execute_one(
            "INSERT INTO audit_log (org_id, user_id, action, resource_type, resource_id, metadata) "
            "VALUES (%s, %s, %s, 'reviewer_grant', %s, %s) RETURNING id",
            (str(row["org_id"]), actor_id, ACTION, str(row["id"]),
             Jsonb({"grant_id": str(row["id"]), "resend": resend, "delivered": delivered})))
    except Exception:
        logger.warning("reviewer invitation audit failed for grant %s", grant_id, exc_info=True)
    return {"sent": delivered}
