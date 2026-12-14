# Overview: balanced areas, unified attention, no reload flash

Approved by the owner on 2026-12-14. The approved canvas is "Cyphward Overview redesign" (claude.ai artifact, version 1797260796-a492). It replaces the PR #101 Overview layout.

## Why
External security dominated the Overview: the score and the issue tiles all came from the external scan. Internal, cloud and compliance sat lower down. The owner wants every area weighted equally and the urgent items to stand out, whichever area they come from. They also want the page to stop showing the loading skeleton on every visit, a more compact layout, and components with some depth.

## What the person sees (desktop and mobile)
1. **Head.** The organisation name, then a status line: "N things need attention" (N counts critical and high items across all areas), or "Nothing urgent right now". Below that: number of verified domains · updated <age>. Buttons: Refresh, Board report, Start scan (existing behaviour).
2. **Next step strip** (the existing `computeNextStep`). It gets an icon-only ✕ labelled "Dismiss next step". A dismissed step stays hidden, per user and organisation, until a step with a different key appears.
3. **Four equal area cards**, each linking to its page: External `/findings`, Internal `/internal-security`, Cloud `/cloud-security`, Compliance `/compliance`. They sit in one row on desktop and a 2×2 grid on mobile. Every card has a mono eyebrow, a status pill, one main figure and one line of context. Card states:
   - **ready:** shows the area's real figures.
   - **not set up:** for example, no sensor yet or no cloud account connected. Shows a call to action.
   - **locked by plan:** faded, with one line, "On Scale" or "On Growth".
   - **loading:** a placeholder while the area's data is fetched.
4. **Needs attention.** The top 5 items across all areas, worst first. Each row shows a severity pill (CRIT, HIGH, MED, LOW, or GAP for compliance), a title, a detail line and an area tag, and links to that area's page. Below the list: "Showing 5 of N".
5. **Recent activity.** Up to 5 items, newest first, drawn from:
   - external scans, with a progress bar while a scan is running;
   - cloud collection per connection;
   - internal sensor runs.
6. **Depth.** Cards get layered shadows tinted with the ink colour, and the area cards sit one level higher. The Start scan button has a raised look and meter tracks are inset. Light and dark themes both use the existing CSS variables.

## Rulings (where the canvas used mock data)
- **No audit-return due date.** No data source computes one, and the statutory date has moved before. The Compliance card shows "N need evidence", plus the reviewer line ("Your DPCO until <date>") when there is an active grant.
- **No sparkline.** Per-domain scan scores can't be compared with the organisation score, and there is no score-history read. The External card shows the score with the 7-day trend delta (▲/▼ N since <date>).
- **Compliance has no severity.** Compliance rows show a "GAP" pill. They rank after critical and high security items and before medium ones.
- **No audit-log rows in Recent activity.** The audit actions aren't curated for customer display yet, so "DPCO reviewed…" items are deferred.
- **"View all N open items" is not a link,** because no single page lists every area's items. It is plain text, "Showing 5 of N"; the area cards are the way in.

## Data
- **External items:** `overview.factors` (negative factors). The backend adds `severity` and `finding_id` to each factor (additive). The frontend falls back to deriving severity from the impact weight (60/20/5/1).
- **Cloud items:** `posture.checks` where `status === 'fail'`.
- **Internal items:** `GET /network-scanner/findings?status=open&limit=5`, fetched only when the network module is entitled. The server already sorts it by severity.
- **Compliance items:** `with_evidence = present + gap` (backend `compliance/mapping.py`), so it is not good news. Rows are unlocked groups with `counts.gap > 0` (GAP, worst ratio first), then, ranked last, groups with only questions to answer (TO DO). The card shows `present` of applicable, a GAPS pill when any gap is recorded, and "Not a legal verdict".
- **Headline totals:** the headline and "Showing 5 of N" count from each area's full counts (`overview.counts`, `network.summary`, failing cloud checks, compliance rows), because score factors are capped at 6 and internal findings are fetched 5 at a time.
- **Loading:** cache the main overview payload under `overview:data`. With a cached copy the page renders at once and refreshes quietly in the background, with no skeleton and no fade. The skeleton still shows when no cached copy exists, for example on the first visit or after any write request clears the cache.

## Non-goals
No new pages, no score-history endpoint, no audit-log curation, and no changes to the scan, board-report or tour flows.

## Approaches considered
- **A, chosen: build the lists in the browser** from endpoints the page already calls, plus one small internal-findings read. This needs a tiny additive backend change (severity and id on factors). It's cheap and testable as pure functions.
- **B: a new backend `/overview/attention` endpoint.** It would centralise the logic, but it's a larger change and duplicates per-area reads the page already makes.
