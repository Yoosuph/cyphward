# Public site: end-to-end positioning, no "evidence" (design)

Status: builder check done (all four questions answered from the code; see Constraints). Approaches chosen by the owner (scope **A: website only**; home page **option 2: rebuild around the four areas**). This document needs the owner's approval before anything is built.

## Intent

The "End to End" advert (Instagram, TikTok, YouTube Shorts, Facebook Reels) says *"End-to-end security and compliance, inside and out"* and walks through four areas: **Outside** (domains), **Inside** (office network sensor), **Cloud** (AWS and Microsoft 365), and **Compliance** (NDPA readiness shared with your DPO). People who tap through land on cyphward.com. Today the site still tells the older story: external scans for "Nigerian software teams", built around "evidence". The hero reads "Find the weakness. Verify the fix. *Show the evidence.*" Internal Security is never mentioned, and Cloud gets one sentence. The site title and description were already changed to "End-to-End Security and Compliance for Nigerian Businesses" (#89). The visible copy has to match.

The owner has said plainly that they don't want "evidence" in the marketing copy.

## Goals

1. Rebuild the home page around the four areas, in the same order as the advert (structure below).
2. Remove the word "evidence" (case-insensitive) from the visible text of the public marketing pages: `/`, `/pricing`, `/about`, `/contact`, `/teams`, `/scanner` and `/health`. On most of those pages the only occurrences come from the shared footer.
3. Change the audience wording to **"Nigerian businesses"**, matching the site title.
4. Be honest about plans. Each area shows which plan includes it.

## Non-goals

- **No renames inside the app.** "Evidence packs", "evidence owners" and the "report/evidence units" allowance keep their names in the app, PDFs, emails and API. That can be a separate change later.
- No changes to `/terms` or `/privacy`. The legal text keeps its wording.
- No changes to prices, plans, limits or trial terms. No new routes.
- No changes to `seo.ts` or the `index.html` title, description or JSON-LD. They were updated in #89 and contain no "evidence".
- No new design system. Reuse the existing classes and components: `hero-sec`, `telemetry-pill`, `hero-h1`, `preview-card`, `panel`, `tag`, `eyebrow`, `sec-head`, `stat-matrix`, `teams-grid`, `calc-panel`, `ScoreRing`, `Meter`, `StrataField`, `usePageMotion` and `data-reveal`.

## Anti-goals (a failure even if it builds)

- **Any compliance claim.** None of these words or phrases may appear in new or changed copy: compliant, certified, certification, guarantee, guaranteed, satisfies, "fully meets", "is safe", "is secure", "100% secure". "Compliance" as the name of the area is fine.
- Implying that Starter or Growth includes Inside or Cloud.
- Losing the meaning of any legal caveat (see Constraints → caveats).
- Overclaiming the sensor or the cloud checks. The sensor's checks are unauthenticated and non-destructive. Cloud checks are read-only and never read customer data.
- Showing made-up numbers as if they were real. Every number in the preview card stays labelled as sample data.

## Constraints

### Product facts (source of truth for copy)

- **Outside (every plan):**
  - Ownership: the domain is verified with a DNS TXT record before any scan.
  - Email: published SPF and DMARC policies are checked. This does not test mail delivery.
  - Web and TLS: security headers (HSTS, CSP, clickjacking protection) and TLS certificate health.
  - Exposure: open TCP ports on the top 100 ports, and known-CVE template matches. Matches are reported; a clean result is not proof.
  - Exposure hygiene: server banners, stack disclosures and robots.txt leaks.
  - Schedule: verified domains are rechecked daily, within the scan allowance.
  - Scoring: a score out of 100 is shown only when coverage supports it.
- **When things run:** Outside runs on a schedule, rechecking verified domains every day at 06:00 UTC. Cloud checks and sensor scans **run when the user starts them** from the dashboard (cloud runs are `trigger_source="manual"`; the sensor polls for jobs). The copy must not suggest continuous or scheduled cloud or network monitoring: no "watch", "monitor 24/7" or "always on" for Cloud or Inside.
- **Inside (Scale: up to 2 sensors; Enterprise: up to 25):**
  - Sensors are customer-controlled, on Linux or Windows.
  - Install takes one command. Linux: `curl -fsSL https://cyphward.com/install-sensor.sh | sudo sh`. Windows (PowerShell): `irm https://cyphward.com/install-sensor.ps1 | iex`.
  - The bare installer only installs the binary. The workspace's Add Sensor wizard builds one full command that adds a one-time enrollment token, enrols the sensor, detects the LAN and starts the service. Wherever the website shows the install line, add the note: "Your workspace gives you the full command with a one-time enrollment token."
  - The sensor maps devices and services on the office network, live.
  - It has 12 built-in checks, all unauthenticated and non-destructive: no password guessing, no account lockouts. Categories come from `backend/app/network_scanner/contracts.py` `CHECK_CATALOG`: Active Directory (SMBv1 Protocol Enabled, SMB Signing Not Required, Anonymous or Cleartext LDAP Exposure), Remote access (Insecure Remote Administration), Exposed services (the five Unauthenticated services, Exposed Internal Admin Panels, Cleartext or Anonymous FTP), and Internal TLS (Weak Internal TLS or Expired Certificate). The full list:
    - SMBv1 Protocol Enabled
    - SMB Signing Not Required
    - Anonymous or Cleartext LDAP Exposure
    - Insecure Remote Administration (Telnet/WinRM/VNC/RDP-NLA)
    - Unauthenticated Redis
    - Unauthenticated Docker Daemon API
    - Unauthenticated MongoDB
    - Unauthenticated Elasticsearch / OpenSearch
    - Unauthenticated Memcached
    - Exposed Internal Admin Panels
    - Cleartext or Anonymous FTP
    - Weak Internal TLS or Expired Certificate
  - The product name is **Internal Security**.
- **Cloud (Scale: up to 5 accounts, extra accounts ₦25,000 per 30 days; Enterprise: up to 50):**
  - AWS: 11 read-only checks. Microsoft 365: 7 read-only checks.
  - There is no write access and no static AWS keys. AWS connects through `sts:AssumeRole` with a server-generated ExternalId.
  - Cyphward never reads S3 files, database rows, emails or documents.
  - The product name is **Cloud Security**. Real check titles that can appear in samples:
    - "AWS root account MFA enabled"
    - "No publicly accessible S3 buckets"
    - "Legacy authentication protocols blocked in Entra ID"
    - "All Microsoft 365 administrators have MFA registered"
- **Compliance (Growth and above; Starter gets a limited view of readiness counts and security measures):**
  - NDPA readiness, tracked by area. For samples, use the areas the advert showed: Lawful basis & consent, Security measures, Data protection officer, and Breach response (72h).
  - Questionnaires with owners and expiry reminders.
  - Incident records and reminders.
  - Document drafts with approval history.
  - Dated readiness packs built from frozen assessment snapshots.
  - Customer-granted, time-limited reviewer access for your DPO or a DPCO.
- **Fixing (every plan; team roles on Growth and above):**
  - Plain-English findings with remediation guidance.
  - Tasks with an owner.
  - Rechecks where supported. Incomplete checks stay inconclusive, and closing a task by hand is kept separate from a verified recheck.
  - Reports with scope and dates.
- **Trial:** 30 days, no card required. The visitor picks a plan and its limits apply. Paid continuation is arranged by hand.

### Replacement vocabulary (public pages only)

| Now | Becomes |
|---|---|
| Evidence packs / evidence packs | NDPA readiness packs (or "readiness packs" once the context is clear) |
| evidence owners | owners |
| report/evidence units, report/evidence allowance | report units, report allowance |
| Evidence-based scoring when coverage supports it | Scores only when coverage supports them |
| Evidence attached to findings | What was observed, attached to each finding |
| prepare evidence for customer security and data-protection reviews | prepare for customer security reviews and NDPA readiness |

### Caveats that must survive (reword "evidence" only)

- "Requirement references are pending professional review. *Readiness packs* support preparation; they are not legal advice, a compliance determination or a Compliance Audit Return. Ask a qualified adviser about applicability and filing."
- Footer: "Scan results are technical observations, not legal advice or a compliance determination."
- Pricing: "Requirement references remain pending professional review; packs support preparation and are not a compliance determination." (no change needed)
- Pricing scope: "Cyphward does not replace your mail provider, security adviser or licensed DPCO." (keep)

### Technical

- `frontend/scripts/check-commercial-flow.mjs` waits for `.hero-h1` and checks that its opacity reaches 1. Keep the `hero-h1` class on the new headline. The script also asserts strings this change removes (for example "Nigerian software teams", "evidence owners", "Find the weakness"). Update those assertions to the new copy; don't weaken what they check. It also checks for overflow at 320 px, which must still pass.
- `frontend/src/lib/publicPlans.ts` also feeds the onboarding plan picker inside the app, so its wording changes there too. That's accepted: it's the same sales copy.
- Pages are prerendered (`scripts/prerender.mjs`), so no `window`/`document` access at module level.
- Phone widths are 390 px and 320 px (the commercial-flow check tests 320 px). The preview tabs must wrap or scroll without overflowing. New interactive elements need a tap target of at least 44 px.
- Preview tabs follow the existing pattern: buttons with `aria-pressed`.

## Approaches considered

**Scope:**
- **A (picked): website only.** Rewrite the public pages and call the packs "NDPA readiness packs". The app keeps its names for now. Picked because the ads send people to the website now, and an app rename can be its own reviewed change.
- **B: website and app.** Rename everywhere, including PDFs, emails and billing labels. Consistent, but three to four times the work.
- **C: keep feature names on the website.** Remove "evidence" only from headlines. Smallest change, but the word stays on Pricing.

**Home page:**
- **1: keep the layout, swap the words.** The five-step Find-to-Export walkthrough only describes outside scans, so Inside and Cloud get squeezed in. The page wouldn't match the advert.
- **2 (picked): rebuild around the four areas.** The page mirrors the advert. The four areas replace both the five steps and the check table, so the page doesn't get longer.
- **3: four areas plus the full five steps.** Thorough, but long, and it covers the fix process twice.

## Design

### Home page (`frontend/src/pages/Landing.tsx`), top to bottom

1. **Hero**
   - Pill: `FOR NIGERIAN BUSINESSES · SECURITY & COMPLIANCE`
   - `h1.hero-h1`: "End-to-end security and compliance, *inside and out.*" The `<em>` keeps the accent style.
   - Description: "Cyphward checks your domains from the outside, maps your office network from the inside, runs read-only checks on your AWS and Microsoft 365 accounts, and tracks your NDPA readiness, all in one workspace."
   - CTAs: `START YOUR 30-DAY TRIAL` (unchanged) and `SEE HOW IT WORKS ↓`, which now goes to `#areas`.
   - Small print under the CTAs: "No card required. Plan limits apply. Internal Security and Cloud Security are on Scale. Paid continuation is arranged manually."
   - *Plan qualifiers (builder-check call):* the hero, the stat strip, the footer blurb and the About lede describe the whole platform without plan names. The honesty about plans lives in the hero small print above, the area panel tags, the closing banner and Pricing.
2. **Preview card** (labelled `EXAMPLE WORKSPACE · SAMPLE DATA`): four tabs, `OUTSIDE · INSIDE · CLOUD · COMPLIANCE`, replacing SCORE, FINDINGS and FIX GUIDES.
   - **Outside:** the existing score ring and breakdown. The builder may fold in one or two of the existing sample findings.
   - **Inside:** a small sample of the Internal Security view. Show a sensor name ("Office sensor"), a device count, and three or four device rows with IP addresses, a service, and a finding drawn from the 12 real check names (for example a printer with "Cleartext or Anonymous FTP"). Static, with no live animation needed.
   - **Cloud:** AWS and Microsoft 365 tiles, plus the four real check titles with PASS or REVIEW states.
   - **Compliance:** "NDPA readiness" bars for the four areas with sample counts (3/4, 5/6, 2/3, 1/3), plus one "NDPA readiness pack · PDF" row.
   - The footer strip stays: `SAMPLE DATA · YOUR WORKSPACE SHOWS YOUR OWN RESULTS` (now "results", not "scans").
3. **Stat strip** (`stat-matrix`, four cells). Suggested:
   - `4 AREAS`: outside, inside, cloud, compliance
   - `30 DAYS`: trial, no card required
   - `READ-ONLY`: cloud checks, no write access
   - `0–100`: score when coverage supports it

   The builder can polish the wording within the rules.
4. **The four areas** (`section#areas`): a 2×2 grid of panels on desktop, stacked on phones. Every area is visible without clicking. Each panel has:
   - an `id` for deep links: `outside`, `inside`, `cloud`, `compliance`
   - number and name (`01 OUTSIDE`)
   - plan tag: `EVERY PLAN`, `SCALE`, `SCALE`, `GROWTH`
   - a lucide icon
   - a one-line headline in the advert's voice:
     - Outside: "Check your domains from the outside."
     - Inside: "One command installs a sensor. Each scan maps your network live."
     - Cloud: "Run read-only checks on your AWS and Microsoft 365 accounts." (not "watch": cloud runs are started by the user)
     - Compliance: "Track your NDPA readiness and share it with your DPO."
   - three or four bullets from Product facts
   - one honest-limits line in small mono text, for example:
     - "Matches are reported; a clean run is not proof of absence."
     - "Unauthenticated, non-destructive checks only."
     - "Configuration only: never your files, rows or emails."
     - "Supports preparation; not legal advice."
   - Inside also shows the Linux install command in a small code line, with the enrollment-token note from Product facts.
   - Section header: eyebrow `END TO END`, h2 "Four areas, one workspace.", plus a short note.
5. **Fix loop** (`section#fix`): a compact strip under the header "Then fix what you find." with four steps: Find → Assign an owner → Follow the guide → Recheck. Each step gets one line. Add the caveat line "Incomplete checks stay inconclusive; closing a task by hand is kept separate from a verified recheck." No tabs.
6. **Compliance caveat**: the legal caveat paragraph (Constraints → caveats), shown as a small panel or footnote under the areas grid or under the fix loop, with a `SEE PLANS →` link to `/pricing`. The old separate `#compliance` section is removed, and its content moves into the Compliance panel plus this caveat.
7. **Teams**: unchanged.
8. **Closing banner**
   - Eyebrow: unchanged.
   - h2: "Start with one domain. Add your office and cloud when you're ready."
   - Body: same facts as now (create a workspace, verify a domain; plans Starter, Growth and Scale, with Internal Security and Cloud Security on Scale; quotas apply during the trial; payment confirmed manually).
   - CTAs: unchanged.

Removed from the home page: the `STEPS` five-step section (`#layers`) and the `CHECKS` table (`#checks`). Their accurate details move into the area panels. Old `/#layers` and `/#checks` links will land at the top of the page; that's accepted.

### Pricing (`Pricing.tsx`, `publicPlans.ts`)

- Title: "Start outside. *Add inside and cloud.*"
- Lede: mention Internal Security on Scale alongside Cloud Security, with the same prices.
- `SHARED_CHECKS` item 5: "Scores only when coverage supports them, with partial and unassessed results clearly labelled".
- Add an **Internal Security** section (`SCALE & ENTERPRISE · INTERNAL NETWORK SENSORS`, h2 "What Internal Security checks cover.") after the Cloud section, in the same `shared-checks` style. It has four items: the one-command Linux/Windows install (with the enrollment-token note), the 12 checks grouped by the four categories in Product facts, "unauthenticated and non-destructive", and "the sensor runs on your hardware, under your control".
- Scope paragraph: "Reports, assessment snapshots and readiness packs use the shared report allowance…"
- `publicPlans.ts`:
  - Starter: `30 report units per calendar month`.
  - Growth blurb: "For teams fixing external security issues and preparing for NDPA reviews." Points:
    - `300 report units per calendar month`
    - `NDPA questionnaires with owners and expiry reminders`
    - `Dated NDPA readiness packs and customer-granted reviewer access`
  - Scale blurb: "For fintechs and growing teams checking public domains, office networks, and AWS & Microsoft 365 accounts." Points:
    - `1,000 report units per calendar month`
    - `Cloud-observed NDPA controls included in readiness packs and reviewer views`
  - Enterprise: unchanged.

### About (`About.tsx`)

- Lede: "Cyphward Ltd helps Nigerian businesses find and fix security weaknesses across their domains, office networks and cloud accounts, and track their NDPA readiness. Domain ownership is verified before scanning, and cloud checks are read-only."
- `02 · METHOD`: the heading becomes "What we check". Keep the existing outside paragraph, then add one short paragraph on Internal Security (sensor, one command, unauthenticated checks) and one on Cloud Security (read-only AWS and Microsoft 365).
- `03 · AUDIENCE`: "A Nigerian business that wants a clear, honest picture of its security:" and the rest as now. Add that Scale includes Internal Security.
- The title, company record and profiles stay unchanged.

### Footer (`PublicFooter.tsx`)

- Blurb: "Built in Nigeria. End-to-end security and compliance for Nigerian businesses: your domains, office network and cloud accounts, plus NDPA readiness."
- `HOW IT WORKS` links: Outside (`#outside`), Inside (`#inside`), Cloud (`#cloud`), Compliance (`#compliance`), Fixing findings (`#fix`). Each uses the existing `anchorPrefix`.
- `REGULATORY CONTEXT`:
  - "NDPA 2023 (Nigeria)"
  - "Readiness tracking with source-labelled records"
  - "Requirement references pending professional review"
  - "Scan results are technical observations, not legal advice or a compliance determination."

## Acceptance checks

- After `npm run build` (which includes the prerender), the visible text of the prerendered `/`, `/pricing`, `/about`, `/contact`, `/teams`, `/scanner` and `/health` (tags stripped) contains **zero** "evidence".
- The banned-words grep (Anti-goals) finds nothing new in the changed files.
- `npx tsc --noEmit -p tsconfig.app.json` is clean, and `npm run build` succeeds.
- `npm run test:commercial-ui` still passes. If it can't run locally, say so.
- Screenshots of `/` (every preview tab) and `/pricing` at 1440×900 and 390×844 are reviewed. Nothing overflows, the tabs wrap, and the sample labels are visible.
- An independent review approves, CI is green, and after the deploy the counts above are re-checked on the live site.

## Left to the builder

- The visual treatment of the area panels and preview tabs, within the existing design language.
- Icon choice. Suggested: `Globe`, `Network`, `Cloud`, `ClipboardCheck`.
- Final wording of the stat strip, section notes and bullets, within the vocabulary, facts and banned-word rules.
- Whether the Outside preview tab shows the breakdown only or also sample findings.
