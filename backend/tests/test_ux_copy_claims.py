"""The UX overhaul's copy never states a verdict (docs/ux-2026-10-19).

The strings live in the frontend, so this reads the source of the screens and shared components the overhaul
touched and refuses the full list of banned phrases. The browser suites check the rendered text too; this catches
copy that is only shown in a state the suites do not reach.
"""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2] / "frontend" / "src"

BANNED = (
    "compliant", "certified", "certification", "satisfies", "satisfied", "passes audit", "pass the audit",
    "compliance score", "fully meets", "meets the requirement", "is met", "partial compliance", "fully compliant",
    "is compliant", "satisfy ndpa", "adequate", "adequacy", "guarantee",
)

FILES = (
    "pages/Compliance.tsx",
    "pages/compliance/Documents.tsx",
    "pages/compliance/Incidents.tsx",
    "pages/compliance/Packs.tsx",
    "pages/compliance/Questionnaire.tsx",
    "pages/compliance/shared.tsx",
    # Evidence files: the upload drop zone, its states and the preview dialog (docs/evidence-preview-2026-11-07).
    "pages/compliance/EvidenceFiles.tsx",
    "pages/compliance/EvidencePdfPreview.tsx",
    "pages/compliance/EvidencePreview.tsx",
    "pages/compliance/evidenceUpload.ts",
    "pages/Reports.tsx",
    "pages/Scans.tsx",
    "pages/Domains.tsx",
    "components/Toast.tsx",
    "components/ConfirmDialog.tsx",
    "components/ui/Dialog.tsx",
    "components/ui/ConfirmDialog.tsx",
    "components/ui/DateTimeField.tsx",
    "components/ui/StatePanels.tsx",
    "lib/datetime.ts",
    "components/NewsletterSubscribe.tsx",
    "pages/Newsletter.tsx",
    "pages/NewsletterResult.tsx",
    "lib/newsletter.ts",
    "pages/Privacy.tsx",
    # Owner console (docs/admin-2026-10-29): every screen and the shared list pieces.
    "owner/OwnerApp.tsx",
    "owner/actions.tsx",
    "owner/analyticsView.tsx",
    "owner/logsView.tsx",
    "owner/newsletterView.tsx",
    "owner/opsViews.tsx",
    "owner/ownerApi.ts",
    "owner/peopleViews.tsx",
    "owner/shell.tsx",
    "owner/table.tsx",
    "owner/ui.tsx",
    # Admin phase 2: the suspension banner and its wording, and every page that gates a write button.
    "lib/suspension.ts",
    "lib/useOrgSuspended.ts",
    "components/SuspendedBanner.tsx",
    "pages/Overview.tsx",
    "pages/Settings.tsx",
    "pages/Findings.tsx",
    "pages/Remediation.tsx",
    # Notifications phase 1: the bell, its panel, the settings section and their wording.
    "components/NotificationBell.tsx",
    "components/NotificationSettings.tsx",
    "lib/notifications.ts",
    "components/Topbar.tsx",
    # Notifications on phones: the sheet, swipe to clear and the Clear button (docs/notifications-mobile-2026-11-01).
    "components/NotificationRow.tsx",
    # Reviewer experience (docs/reviewer-experience-2026-11-08): accept page, workspace, owner cards and licence checks.
    "pages/ReviewAccept.tsx",
    "pages/Reviews.tsx",
    "pages/compliance/ReviewerAccess.tsx",
    "components/WorkspaceSwitch.tsx",
    "lib/reviewIntent.ts",
    "lib/reviewerGrants.ts",
    "owner/reviewersView.tsx",
)


def test_files_exist():
    missing = [f for f in FILES if not (ROOT / f).is_file()]
    assert not missing, f"update the list: {missing}"


def test_overhaul_copy_has_no_banned_phrases():
    hits = []
    for name in FILES:
        text = (ROOT / name).read_text(encoding="utf-8").lower()
        for phrase in BANNED:
            if phrase in text:
                hits.append(f"{name}: {phrase}")
    assert not hits, "verdict language in UI copy: " + "; ".join(hits)
