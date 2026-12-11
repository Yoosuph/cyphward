# Public Site End-to-End Copy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rebuild the home page around Outside, Inside, Cloud and Compliance, and remove "evidence" from all public marketing copy, as the approved design specifies.

**Architecture:** The change is copy and layout only, in existing React pages and components. There are no new routes, APIs or dependencies. A new Node guard (`scripts/check-public-copy.mjs`) reads the prerendered `dist` HTML and the public source files, and fails on forbidden words or on missing required copy. CI runs it after the build. The existing puppeteer check (`check-commercial-flow.mjs`) is updated to the new copy and also tests every preview tab at 1440, 390 and 320 px.

**Tech Stack:** React 19 + Vite + Tailwind v4 (`frontend/`), lucide-react 0.454, Node 20 ESM scripts, puppeteer-core with system Chromium (`/usr/bin/chromium`).

**Spec:** `docs/superpowers/specs/2026-12-11-public-site-end-to-end-design.md` (read it; the copy, product facts and caveats live there).

## Global Constraints

- **Workspace and commands.** Work in `/home/consigliere/.cyphward/work/live-progress` on branch `feat/public-site-end-to-end`. Never touch `/home/consigliere/Desktop/cyphward`. Dependencies are installed at the repo root (npm workspace), so run commands from `frontend/`.
- **Banned words.** Public pages `/`, `/pricing`, `/about`, `/contact`, `/teams`, `/scanner` and `/health` must have no "evidence" (case-insensitive) in their visible text. None of these may appear in new or changed copy:
  - compliant, certified, certification, guarantee/guarantees/guaranteed, satisfies, "fully meets"
  - "is safe", "is secure", "100% secure"
  - for Cloud or Inside: "watch"/"watches"/"watching", "24/7", "always on"
- **What stays as it is.** Don't touch `/terms`, `/privacy`, `seo.ts`, or the `index.html` meta and JSON-LD. Don't touch app (signed-in) pages; the one exception is `publicPlans.ts`, which also feeds onboarding (accepted). Prices, limits and trial terms don't change.
- **Exact copy.** Use the spec's verbatim strings:
  - Hero pill: `FOR NIGERIAN BUSINESSES · SECURITY & COMPLIANCE`
  - Hero h1: `End-to-end security and compliance, <em>inside and out.</em>`
  - Hero small print: `No card required. Plan limits apply. Internal Security and Cloud Security are on Scale. Paid continuation is arranged manually.`
  - Area headlines:
    - "Check your domains from the outside."
    - "One command installs a sensor. Each scan maps your network live."
    - "Run read-only checks on your AWS and Microsoft 365 accounts."
    - "Track your NDPA readiness and share it with your DPO."
  - Footer caveat: `Scan results are technical observations, not legal advice or a compliance determination.`
  - Readiness-pack caveat: `Requirement references are pending professional review. Readiness packs support preparation; they are not legal advice, a compliance determination or a Compliance Audit Return. Ask a qualified adviser about applicability and filing.`
  - Install note: `Your workspace gives you the full command with a one-time enrollment token.`
- **Anchors.** Section ids: `areas`, `outside`, `inside`, `cloud`, `compliance` and `fix`. The footer "HOW IT WORKS" links use `${anchorPrefix}#outside`, and the same for the other ids.
- **Existing styles.** Reuse the existing classes and components (`hero-h1`, `telemetry-pill`, `preview-card`, `panel`, `tag`, `eyebrow`, `sec-head`, `stat-matrix`, `teams-grid`, `calc-panel`, `ScoreRing`, `Meter`, `data-reveal`). New CSS goes in `frontend/src/index.css` and uses only the existing theme variables (`var(--line)`, `--ink`, `--soft`, `--accent`, `--inset`, `--raised`, `--ok`), with no hard-coded colours, so light and dark themes both work.
- **Sample data.** Every sample number and row stays under the `EXAMPLE WORKSPACE · SAMPLE DATA` card label.
- **Layout and accessibility.** No horizontal overflow at 1440, 390 or 320 px. New interactive elements need a tap target of at least 44 px. Preview tabs are `<button type="button" aria-pressed>`.
- **Type check.** Run `npx tsc --noEmit -p tsconfig.app.json` from `frontend/`. (`tsc -p .` checks nothing.)
- **Commits.** Every commit message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

- **320 px phone with a non-default preview tab open:** Inside, Cloud and Compliance content, such as long check titles and IP rows, must wrap rather than widen the page. This is tested in Task 4, Step 1.
- **Footer deep links from another page:** on `/pricing`, the footer's "Inside" link must land on the Inside panel of the home page (href `/#inside`, and the id exists in the home HTML). This is tested in Task 1 (copy guard requirements) and verified in Task 5, Step 5.
- **Dark theme:** the new panels, tabs and code line must stay readable in dark mode. This is checked with screenshots in Task 5, Step 7.
- **Copy hidden in non-default tabs:** the prerendered HTML only contains the default Outside tab, so a banned word in the Inside, Cloud or Compliance tab would slip past the `dist` scan. The source-file scan in Task 1 covers it.
- **Escaped characters:** apostrophes and `&` render as HTML entities in the prerendered output, so the guard must decode entities before matching required strings. This is covered by the required string "you're ready" (Task 1), which only passes once Task 5's banner renders `&#x27;`.

---

### Task 1: Public copy guard

**Files:**
- Create: `frontend/scripts/check-public-copy.mjs`
- Modify: `frontend/package.json` (add `"test:public-copy": "node scripts/check-public-copy.mjs"`)
- Modify: `.github/workflows/ci.yml` (after the `Build (tsc + vite)` step of `frontend-build`, add a step named `Public copy guard` that runs `npm run test:public-copy`)

**Interfaces:**
- Produces: `npm run test:public-copy`. Run it after `npm run build`.
  - It prints one line per subject: `PASS <subject>` or `FAIL <subject>: <reasons>`. Subjects are the routes `/`, `/pricing`, `/about`, `/contact`, `/teams`, `/scanner` and `/health`, then the source files `src/pages/Landing.tsx`, `src/pages/Pricing.tsx`, `src/pages/About.tsx`, `src/components/PublicFooter.tsx` and `src/lib/publicPlans.ts`.
  - It exits 1 if any subject fails.
  - Later tasks read these lines to see their progress.

- [ ] **Step 1: Write `scripts/check-public-copy.mjs`**

  - **Visible text of a route:** read `dist/<route>/index.html` (`dist/index.html` for `/`), drop `<script>…</script>` and `<style>…</style>`, strip tags, decode entities (`&amp; &lt; &gt; &quot; &#39; &#x27; &nbsp;` and numeric `&#NNN;` / `&#xHH;`), then collapse whitespace.
  - **Forbidden on every route's visible text and every source file's full text:**
    ```js
    const FORBIDDEN = [/evidence/i, /\b(compliant|certified|certification|guarantee[sd]?|satisfies|fully meets)\b/i, /\bis (safe|secure)\b/i, /100% secure/i, /\bwatch(es|ing)?\b/i, /24\/7/, /always[- ]on/i];
    ```
  - **Required on every route's visible text:** the footer caveat string from Global Constraints.
  - **Required in every route's raw HTML:** the footer hrefs `#outside`, `#inside`, `#cloud`, `#compliance` and `#fix`. The prefix is `/` on every route except `/`, which uses a bare `#`.
  - **Required on `/` visible text:**
    - `FOR NIGERIAN BUSINESSES · SECURITY & COMPLIANCE`
    - `End-to-end security and compliance, inside and out.`
    - the hero small print
    - all four area headlines
    - the readiness-pack caveat
    - the install note
    - `you're ready` (from the closing banner h2, which tests entity decoding)
  - **Required in `/` raw HTML:** `id="areas"`, `id="outside"`, `id="inside"`, `id="cloud"`, `id="compliance"` and `id="fix"`.
  - **Required on `/pricing` visible text:**
    - `Start outside. Add inside and cloud.`
    - `What Internal Security checks cover.`
    - each of the 12 check names from the spec
    - `NDPA readiness packs`
    - the install note

- [ ] **Step 2: Build and run the guard against the current copy**

  Run (in `frontend/`): `npm run build && npm run test:public-copy`

  Expected: exit code 1. Every route `FAIL`s with `evidence`. `/` and `/pricing` also list missing required strings. The source files `Landing.tsx`, `Pricing.tsx`, `About.tsx`, `PublicFooter.tsx` and `publicPlans.ts` `FAIL` with `evidence`. Nothing should `PASS` yet.

- [ ] **Step 3: Confirm the decoding requirement is reported**

  Run: `npm run test:public-copy | grep "^FAIL / "`

  Expected: the line lists `you're ready` among the missing strings. Task 5 proves the decoding works: React renders the apostrophe as `&#x27;`, and the guard must still find the string.

- [ ] **Step 4: Commit** (the guard fails on purpose until Task 5)

  ```bash
  git add frontend/scripts/check-public-copy.mjs frontend/package.json .github/workflows/ci.yml
  git commit -m "test(site): public copy guard for end-to-end copy and banned words"
  ```

### Task 2: Footer, plan cards and About

**Files:**
- Modify: `frontend/src/components/PublicFooter.tsx` (blurb, "HOW IT WORKS" links, "REGULATORY CONTEXT" list)
- Modify: `frontend/src/lib/publicPlans.ts` (Starter, Growth and Scale points and blurbs)
- Modify: `frontend/src/pages/About.tsx` (lede, `02 · METHOD`, `03 · AUDIENCE`)

**Interfaces:**
- Consumes: the anchor ids from Global Constraints. They won't exist until Task 5, and that's expected.
- Produces: footer link labels `Outside`, `Inside`, `Cloud`, `Compliance` and `Fixing findings`. `publicPlans.ts` Growth point `NDPA questionnaires with owners and expiry reminders`, which Task 3's test relies on.

- [ ] **Step 1: Footer.** Use the spec's "Footer" section verbatim: the blurb, the five links, and the four "REGULATORY CONTEXT" lines. Update the component's doc comment so it doesn't say `/#layers`.
- [ ] **Step 2: Plan cards.** Use the spec's `publicPlans.ts` bullets verbatim. Every `report/evidence units` becomes `report units`. Leave `cta`, `priceLabel`, `annualNote`, `badge`, `featured` and the limits as they are.
- [ ] **Step 3: About.** Use the spec's "About" section.
  - The lede is verbatim.
  - The `02` heading becomes "What we check". Keep the existing outside paragraph, then add one paragraph on Internal Security (sensor, one command, unauthenticated and non-destructive checks; on Scale) and one on Cloud Security (read-only AWS and Microsoft 365; on Scale). Don't say "watch".
  - The `03` first sentence becomes "A Nigerian business that wants a clear, honest picture of its security:". Mention that Scale includes Internal Security.
- [ ] **Step 4: Verify.** Run `npx tsc --noEmit -p tsconfig.app.json && npm run build && npm run test:public-copy`.

  Expected:
  - `PASS` for `/about`, `/contact`, `/teams`, `/scanner` and `/health`.
  - `PASS` for `src/components/PublicFooter.tsx`, `src/lib/publicPlans.ts` and `src/pages/About.tsx`.
  - `/`, `/pricing`, `Landing.tsx` and `Pricing.tsx` still `FAIL`.
- [ ] **Step 5: Commit.** `git commit -am "feat(site): end-to-end footer, plan cards and About copy"`

### Task 3: Pricing page

**Files:**
- Modify: `frontend/src/pages/Pricing.tsx`
- Modify: `frontend/scripts/check-commercial-flow.mjs` (the pricing assertions)

**Interfaces:**
- Consumes: `PUBLIC_PLANS` copy from Task 2.
- Produces: a new section with heading `What Internal Security checks cover.`, built from a new `INTERNAL_SECURITY_CHECKS: string[]` constant in `Pricing.tsx`.

- [ ] **Step 1: Update the failing test.** In `check-commercial-flow.mjs`'s pricing block:
  - Replace `assert.match(pricing, /Compliance questionnaires/);` with `assert.match(pricing, /NDPA questionnaires/);`.
  - Add `assert.match(pricing, /What Internal Security checks cover/);` and `assert.match(pricing, /Weak Internal TLS or Expired Certificate/);`.
  - Add `assert.ok(!/evidence/i.test(pricing), 'pricing must not say evidence');`.
- [ ] **Step 2: Run it.** Run `npm run test:commercial-ui`. Expected: FAIL on `/What Internal Security checks cover/`.
- [ ] **Step 3: Implement.**
  - **Title:** `Start outside. <em>Add inside and cloud.</em>`
  - **Lede:** keep the three prices and the trial sentence, and add that Scale includes Internal Security alongside read-only Cloud Security.
  - **`SHARED_CHECKS[4]`:** `Scores only when coverage supports them, with partial and unassessed results clearly labelled`.
  - **New section,** placed after the Cloud section and styled like it (eyebrow `SCALE & ENTERPRISE · INTERNAL NETWORK SENSORS` with the lucide `Network` icon). `INTERNAL_SECURITY_CHECKS` has four items:
    1. The one-command install for Linux and Windows, followed by the install note.
    2. The 12 checks, grouped as "Active Directory: …", "Remote access: …", "Exposed services: …" and "Internal TLS: …", with the names and grouping copied from the spec's Product facts.
    3. Every check is unauthenticated and non-destructive: no password guessing, no account lockouts.
    4. The sensor runs on your hardware, under your control. Up to 2 sensors on Scale; up to 25 on Enterprise.
  - **Scope paragraph:** change `evidence packs use the shared report/evidence allowance` to `NDPA readiness packs use the shared report allowance`.
- [ ] **Step 4: Verify.** Run `npx tsc --noEmit -p tsconfig.app.json && npm run build && npm run test:public-copy && echo GUARD-OK; npm run test:commercial-ui`.

  Expected:
  - The guard now `PASS`es `/pricing` and `src/pages/Pricing.tsx`. It still exits 1 because of `/` and `Landing.tsx`, so `GUARD-OK` won't print yet.
  - `test:commercial-ui` passes ("Commercial UX passed …"). Its old home assertions still match, because the hero changes in Task 4.
- [ ] **Step 5: Commit.** `git commit -am "feat(site): pricing copy and Internal Security section"`

### Task 4: Home page, part 1: hero, preview tabs and stat strip

**Files:**
- Modify: `frontend/src/pages/Landing.tsx` (hero, preview card, `stat-matrix`)
- Modify: `frontend/src/index.css` (only if the tab row or sample rows need styles; theme variables only)
- Modify: `frontend/scripts/check-commercial-flow.mjs` (the home assertions)

**Interfaces:**
- Produces:
  - `previewTab` state typed `'outside' | 'inside' | 'cloud' | 'compliance'`, defaulting to `'outside'`.
  - Tab buttons labelled `OUTSIDE`, `INSIDE`, `CLOUD` and `COMPLIANCE`, each with `aria-pressed`.
  - Each tab's panel has a `data-preview="<tab>"` attribute, which Step 1's test uses.

- [ ] **Step 1: Write the failing test.** In `check-commercial-flow.mjs`'s home block (the `for (const width of [1440, 390, 320])` loop):
  - Replace the three old `assert.match` lines with:
    ```js
    assert.match(home, /End-to-end security and compliance, inside and out\./);
    assert.match(home, /FOR NIGERIAN BUSINESSES/);
    assert.match(home, /Internal Security and Cloud Security are on Scale/);
    ```
  - Add `'Show the evidence'`, `'Nigerian software teams'` and `'Find the weakness'` to the existing retired-claims list.
  - Then, for each label in `['INSIDE','CLOUD','COMPLIANCE','OUTSIDE']`:
    - click the preview button with that text
    - `await page.waitForSelector('[data-preview="<lowercase label>"]')`
    - assert that button's `aria-pressed === 'true'`
    - assert `await page.$eval('.preview-card', el => el.innerText)` doesn't match `/evidence/i`
    - call `await noOverflow(\`home ${width} ${label}\`)`
- [ ] **Step 2: Run it.** Run `npm run test:commercial-ui`. Expected: FAIL on `/End-to-end security and compliance, inside and out\./`.
- [ ] **Step 3: Implement the hero.**
  - Pill, h1 (keep `className="hero-h1 …"`), description and small print come verbatim from the spec and Global Constraints.
  - "SEE HOW IT WORKS ↓" links to `#areas`.
- [ ] **Step 4: Implement the preview card.** Four tabs, each panel marked `data-preview` and showing only sample data:
  - **Outside:** the existing score ring and breakdown. Optionally add up to two of the existing sample findings.
  - **Inside:**
    - header `Office sensor · 14 devices · 3 issues`
    - three or four device rows, each showing an IP address, device type, service, and a finding taken from the spec's 12 check names. Use rows like `192.168.0.21 · printer · 21/ftp · Cleartext or Anonymous FTP`, `192.168.0.5 · file server · 445/smb · SMB Signing Not Required`, and `192.168.0.40 · dev box · 6379/redis · Unauthenticated Redis`.
    - long values must wrap at 320 px
  - **Cloud:**
    - AWS and Microsoft 365 tiles marked `Read-only`
    - the four real check titles from the spec, with states `PASS`, `PASS`, `REVIEW` and `PASS`, in the spec's order
  - **Compliance:**
    - `NDPA readiness` bars with the `Meter` component: Lawful basis & consent 3/4, Security measures 5/6, Data protection officer 2/3, Breach response (72h) 1/3
    - one row: `NDPA readiness pack · PDF`
  - **Footer strip:** `SAMPLE DATA · YOUR WORKSPACE SHOWS YOUR OWN RESULTS`
- [ ] **Step 5: Implement the stat strip.** Four cells: `4 AREAS` / `OUTSIDE · INSIDE · CLOUD · COMPLIANCE`; `30 DAYS` / `TRIAL · NO CARD REQUIRED`; `READ-ONLY` / `CLOUD CHECKS · NO WRITE ACCESS`; `0–100` / `SCORE WHEN COVERAGE SUPPORTS IT`.
- [ ] **Step 6: Verify.** Run `npx tsc --noEmit -p tsconfig.app.json && npm run test:commercial-ui`.

  Expected: PASS ("Commercial UX passed …"). The old sections below the preview still say "evidence"; Task 5 adds the whole-page check.
- [ ] **Step 7: Commit.** `git commit -am "feat(site): end-to-end hero and four-area preview"`

### Task 5: Home page, part 2: areas, fix loop, caveat and closing banner

**Files:**
- Modify: `frontend/src/pages/Landing.tsx` (remove `STEPS`, `CHECKS`, the `#layers`, `#checks` and `#compliance` sections, and the `activeLayer` state; add the new sections)
- Modify: `frontend/src/index.css` (the `.areas-grid` layout: 2 columns from `lg`, 1 column below; theme variables only)
- Modify: `frontend/scripts/check-commercial-flow.mjs` (the whole-page home assertions)

**Interfaces:**
- Consumes: the section ids from Global Constraints. The footer from Task 2 links to them.
- Produces: `section#areas` containing four `article`s with ids `outside`, `inside`, `cloud` and `compliance`; `section#fix`.

- [ ] **Step 1: Write the failing test.** In `check-commercial-flow.mjs`'s home block, add:
  ```js
  assert.ok(!/evidence/i.test(home), 'home must not say evidence');
  assert.match(home, /Four areas, one workspace\./);
  assert.match(home, /Then fix what you find\./);
  ```
  Then run `npm run test:commercial-ui`. Expected: FAIL with `home must not say evidence`.
- [ ] **Step 2: Implement `section#areas`.**
  - Header: eyebrow `END TO END`, h2 `Four areas, one workspace.`, and a one-sentence note.
  - Four panels in `.areas-grid`. Each has its id, a number and name (`01 OUTSIDE` …), a plan tag (`EVERY PLAN`, `SCALE`, `SCALE`, `GROWTH`), a lucide icon (`Globe`, `Network`, `Cloud`, `ClipboardCheck`), the verbatim headline, three or four bullets drawn only from the spec's Product facts, and one honest-limits line in small mono text (the spec's four examples).
  - The Inside panel also shows `curl -fsSL https://cyphward.com/install-sensor.sh | sudo sh` in a `mono` code line that wraps (`break-all`), followed by the install note.
- [ ] **Step 3: Implement `section#fix`.** h2 `Then fix what you find.` and four steps: `Find`, `Assign an owner`, `Follow the guide`, `Recheck`, each with one line. Add the caveat line `Incomplete checks stay inconclusive; closing a task by hand is kept separate from a verified recheck.` No tabs.
- [ ] **Step 4: Implement the caveat panel and the closing banner.**
  - Put a small panel under `#fix` holding the readiness-pack caveat verbatim, plus a `SEE PLANS →` link to `/pricing`.
  - Closing banner h2: `Start with one domain. Add your office and cloud when you're ready.`
  - Banner body: create a workspace and verify a domain you own; Starter, Growth or Scale, with Internal Security and Cloud Security on Scale; included quotas apply during the trial; "We confirm payment manually before paid continuation."
  - The CTAs and the Teams section stay unchanged.
  - Remove the unused imports (`Radar`, `Gauge`, `Wrench`, `Activity` if unused, and `useState` only if nothing else uses it).
- [ ] **Step 5: Verify the guard and the UI test.** Run `npx tsc --noEmit -p tsconfig.app.json && npm run build && npm run test:public-copy && npm run test:commercial-ui`.

  Expected:
  - Every guard line is `PASS` and it exits 0.
  - "Commercial UX passed: home/pricing/settings at 1440, 390 and 320px …"
  - `grep -o 'href="/#inside"' dist/pricing/index.html` prints a match.
- [ ] **Step 6: Check the existing UI suites that load the landing page.** Run `grep -ln "hero-h1\|telemetry-pill\|#layers\|STEP 0" scripts/*.mjs`. Run each script it lists and confirm it passes. If one asserts removed copy, update that assertion to the new copy without weakening it.
- [ ] **Step 7: Take screenshots and review them.**
  - Serve the build: `npx vite preview --port 4317 --strictPort`. Stop it afterwards by PID, not with `pkill -f`.
  - Capture headless Chromium screenshots of `/` at 1440×900, 390×844 and 320×800, and of `/pricing` at 1440×900 and 390×844, in both the light and dark themes. Set the theme with `localStorage['cyphward-theme']`, using puppeteer as `check-commercial-flow.mjs` does.
  - Look at each one. Check that nothing overflows or is clipped, the sample labels are visible, the dark theme is readable, and the area panels line up.
- [ ] **Step 8: Commit.** `git commit -am "feat(site): four areas, fix loop and closing banner on the home page"`
