# Internal Security dashboard and platform title — design

Date: 2026-12-07 · Status: approved by the owner ("go with B", "proceed")

## Intent

The Network Scanner page works, but it reads as a sensor-management console, not a security view.
After the owner's first real scan (1 router found, DNS and HTTP open, no issues) the page looked
empty, almost like a failure, even though the scan did its job. The owner wants:

1. The page redesigned around the question a customer actually has: *how safe is my internal
   network right now?*
2. The page renamed to **Internal Security**, so it sits naturally next to the existing
   **Cloud Security** page.
3. The platform's public title and description updated so Google shows what Cyphward really
   does today: **end-to-end security and compliance, internal and external** (external attack
   surface, internal networks, cloud accounts, NDPA compliance).

## Goals

- A summary that states the result in words, including the clean case ("No issues found across
  254 addresses and 35 ports"), so an empty findings list never looks like a broken page.
- The running scan (live progress from #85) is prominent while a scan runs.
- Customers can see what was found on their network (devices and open services), not only issues.
- Sensor install and enrollment stop dominating the page once a sensor exists.
- Rename everywhere the customer sees it; old links keep working.
- New public title and description across `<title>`, meta description, Open Graph, Twitter and
  JSON-LD.

## Non-goals

- No change to Cloud Security (option C, merging both into one hub, was rejected).
- No change to scanning, sensor or check behaviour, and no new security checks.
- No landing-page hero or marketing copy rewrite beyond the title/description metadata.
- No rename of API paths (`/api/v1/network-scanner/...`), database tables, the `cyphward-sensor`
  binary, or installer URLs. Those stay as they are; only what customers read changes.

## Anti-goals (would make this a failure even if it works)

- The word **"evidence"** in the new title or description (owner's explicit instruction).
- Any compliance claim: the product rule bans "compliant", "certified", "certification",
  "guarantee", "satisfies", "meets the requirement" and similar. "Security and compliance" as a
  description of what the platform does is fine; promising customers they become compliant is not.
- A clean scan that still looks empty or broken.
- Breaking existing bookmarks, the ⌘K palette, mobile menu, or the scan/finding drawers.

## Approaches considered

- **A. Rename and polish** — same three tabs, new name, visual tidy-up. Fast, but keeps the
  "empty page after a clean scan" problem. Rejected.
- **B. Outcome-first redesign — chosen by the owner.** Summary strip and live scan panel on top;
  tabs for Issues, Devices & services, Scan history, Sensors & setup, Checks. Split the
  2,724-line `NetworkScanner.tsx` into components.
- **C. One "Internal Security" hub that also absorbs Cloud Security.** Moves a working page and
  doubles the change. Rejected.

## Design (decided)

### Naming and routes
- Display name **Internal Security** in: sidebar (`Sidebar.tsx`), mobile menu
  (`MobileMenuSheet.tsx`), ⌘K palette (`CommandPalette.tsx`), route label map (`App.tsx`),
  loading skeleton (`RouteSkeleton.tsx`), page titles (`seo.ts`: "Internal Security — Cyphward"),
  plan feature text (`publicPlans.ts`, e.g. "Internal Security: up to 2 customer-controlled
  network sensors").
- New route `/internal-security`. `/network-scanner` redirects to it (client-side
  `<Navigate replace>`), keeping query strings/tab state. Update `hosts.ts` app-route list,
  route loaders and skeleton mapping for the new path; keep the old path in `hosts.ts` so the
  redirect is served by the app host.
- Inside the page, "sensor" stays the word for the installed agent (it is what the binary and
  installers call it).

### Page layout (top to bottom)

```
INTERNAL SECURITY                                            [Run scan ▾]
Internal network security for offices and servers, run by sensors you control.

┌ Sensors ─────┬ Last scan ─────┬ Devices ───┬ Open services ┬ Open issues ┐
│ 1 of 1 online│ 2h ago · clean │ 1          │ 2             │ 0           │
└──────────────┴────────────────┴────────────┴───────────────┴─────────────┘
┌ Live scan (only while a scan is queued/running) ─────────────────────────┐
│ ● ARCH_LINUX · 192.168.0.0/24 · Probing ports  ████████░░ 72%            │
│ 31 devices responded · 4 open services · 0 issues so far   [Event log ▸] │
└──────────────────────────────────────────────────────────────────────────┘
┌ Latest result (when no scan is running) ─────────────────────────────────┐
│ ✓ No issues found across 254 addresses and 35 ports on 192.168.0.0/24.   │
│   1 device with 2 open services. Completed 2h ago by ARCH_LINUX.         │
└──────────────────────────────────────────────────────────────────────────┘
 Issues | Devices & services | Scan history | Sensors & setup | Checks
```

- **Summary strip** (5 tiles): sensors online / total; last scan time and outcome (clean, N issues,
  failed, cancelled); devices found; open services; open issues (by severity on hover/expand).
  Device and service counts are the sums of each active sensor's latest *completed* run counters
  (`hosts_discovered`, `open_ports_count`), never the length of the stored host list.
  **Open issues** is the org's open findings (`finding_counts.open_findings`), the true current
  state, not the latest run's findings.
- **Live scan panel**: shown while any run is queued or running; one row per active run, with
  phase, percent, counters and an expandable event log (reuse the #85 progress rendering). Polling
  stays as merged in #85 (3s running, 10s queued).
- **Latest result card**: when nothing is running, one line per active sensor describing that
  sensor's newest *finished* run (completed, failed or cancelled), using the run's own counters
  (addresses = `hosts_targeted`, ports = `effective_ports.length`, ranges = `effective_cidrs`):
  - completed, run found 0 issues and the org has 0 open issues: "No issues found across 254
    addresses and 35 ports on 192.168.0.0/24."
  - completed, run found 0 but older issues remain open: "This scan found no new issues across …;
    N issues from earlier scans are still open."
  - completed with findings: "Found N issues (x critical, y high) across …".
  - failed/cancelled: says so plainly with the error message, plus "Last completed scan: <date>"
    when the sensor has an earlier completed run.
  The card never claims the network is safe; it reports what the scan observed.
- **Run scan** button in the header (dropdown when more than one active sensor), replacing the
  per-row action as the primary entry point; per-sensor run actions remain in Sensors & setup.
- **First-run state** (no sensors yet): the page leads with the existing install/enrollment flow
  (one-line installer, OS picker), framed as "Set up your first sensor", and the summary strip is
  hidden.

### Tabs
1. **Issues** (default when any open issue exists): the existing findings table, filters and
   finding drawer, unchanged in behaviour.
2. **Devices & services** (default when there are no open issues but a completed run exists):
   one row per device: IP, hostname, open services (`port/service`), sensor, last seen in run.
   Expand a row for banners. Source: `/inventory` `latest_completed_run.hosts`. When
   `hosts_truncated`, show "Showing N of M devices from this scan".
3. **Scan history**: the existing runs table and run drawer, moved out of the Sensors tab.
4. **Sensors & setup**: sensors table (status, version, allowed ranges, last seen, actions),
   "Add sensor" with the existing enrollment wizard and install commands.
5. **Checks**: the existing check catalog.

The selected tab is kept in the URL (`?tab=`); this is new (today the tab lives only in component
state). Default tab: Issues when open issues exist; otherwise Devices & services when a completed
run exists; otherwise Sensors & setup.

### Backend: inventory endpoint
- `GET /api/v1/network-scanner/inventory` (same auth, role and kill-switch rules as `/overview`).
  Read-only, no migration. Response: `{"sensors": [...]}`, one entry per non-revoked sensor:
  - `sensor_id`, `sensor_name`
  - `latest_finished_run`: run summary (id, status, completed_at, hosts_targeted,
    hosts_discovered, open_ports_count, effective_cidrs, effective_ports, findings_summary,
    error_message) of the newest run with status completed/failed/cancelled, or null.
  - `latest_completed_run`: the same summary for the newest *completed* run plus `hosts` (its
    `hosts_snapshot`) and `hosts_truncated` (true when the stored host list is shorter than
    `hosts_discovered`), or null.
- Tests: unit (auth, shape) and Postgres (org isolation, revoked sensors excluded, failed newer
  run vs older completed run picked correctly, truncation flag).
- `/overview` is unchanged; the page uses `/overview` for sensors, live runs and
  `finding_counts`, and `/inventory` for results, devices and services.

### Code structure
- Split `frontend/src/pages/NetworkScanner.tsx` into `frontend/src/pages/internal-security/`:
  page shell + data hooks, `SummaryStrip`, `LiveScanPanel`, `LatestResultCard`, `IssuesTab`,
  `DevicesTab`, `ScanHistoryTab`, `SensorsSetupTab`, `ChecksTab`, plus the existing drawers and
  enrollment wizard moved, not rewritten. Behaviour of moved parts must not change.
- Keep existing design tokens, skeleton system and motion tokens (#71); light and dark modes.

### Platform title and description
- `<title>`, `og:title`, `twitter:title`, `seo.ts` `SITE_TITLE`:
  **"Cyphward — End-to-End Security and Compliance for Nigerian Businesses"**
- Meta, Open Graph and Twitter description:
  **"Find and fix weaknesses across your external attack surface, internal networks and cloud
  accounts, and manage NDPA compliance, in one platform."**
- JSON-LD `description` fields in `index.html` (Organization and SoftwareApplication) updated to
  the same message (no "evidence"). The SoftwareApplication description keeps its existing caveat
  "Requirement references are pending professional review."
- Wording note: "manage NDPA compliance" (an activity), never a claim that customers become
  compliant. Final description: "Find and fix weaknesses across your external attack surface,
  internal networks and cloud accounts, and manage NDPA compliance, in one platform."
- Keep `seo.ts` and `index.html` in sync (comment in `seo.ts` requires it); prerender picks it up.

## Verification

- Frontend type-check and build; existing UI scripts that touch this page updated and passing;
  a new check script that loads the page with mocked API data and asserts: renamed headings,
  `/network-scanner` redirect, clean-result sentence, live panel only while running, devices tab
  rows, first-run state.
- Banned-phrase check extended to the new title, description and page copy (no "evidence" in the
  title/description; none of the banned compliance words anywhere new).
- Backend unit + Postgres tests for `/devices`.
- Usual process: one PR, independent review, green CI, merge, fork sync for Vercel; API
  auto-deploys. No migration and no sensor release needed.

## Left to the builder

- Exact visual styling of tiles, cards and the devices table within the existing design system.
- Component boundaries beyond the list above, hook names, and test-script structure.
- Wording of empty states other than the clean-result sentence and title/description above
  (must respect the anti-goals).

## Builder-check calls (made by Claude, within the approved design)

- "Issues" semantics, multi-sensor result lines, counters-over-snapshot, and `?tab=` as new
  behaviour: decided as written above.
- Endpoint named `/inventory` (not `/devices`) because it also carries run results.
- Public description uses "manage NDPA compliance" instead of "run NDPA compliance"; the JSON-LD
  review caveat stays.
