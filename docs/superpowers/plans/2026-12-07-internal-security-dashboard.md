# Internal Security Dashboard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rename Network Scanner to Internal Security, rebuild its page outcome-first (summary strip, live scan, latest result, five tabs), add a read-only inventory endpoint, and update the platform's public title and description.

**Architecture:** One new read endpoint (`GET /api/v1/network-scanner/inventory`) feeds results, devices and services; `/overview` keeps feeding sensors, live runs and finding counts. All sentence/number logic lives in a dependency-free `summary.ts` (unit-tested with esbuild like `test:datetime`). The 2,724-line `NetworkScanner.tsx` is split into a page folder; existing behaviour (drawers, enrollment wizard, findings management, polling) is moved, not rewritten.

**Tech Stack:** FastAPI + psycopg (backend), React 18 + TypeScript + Tailwind + react-router (frontend), pytest, esbuild-based node tests, puppeteer-core UI check scripts.

**Spec:** `docs/superpowers/specs/2026-12-07-internal-security-dashboard-design.md`

## Global Constraints

- Display name: **Internal Security**. Route: `/internal-security`; `/network-scanner` redirects there with `<Navigate replace>` keeping `search`.
- Browser tab title for the page: `Internal Security — Cyphward`.
- Site title (`index.html` `<title>`, `og:title`, `twitter:title`, `seo.ts` `SITE_TITLE`): `Cyphward — End-to-End Security and Compliance for Nigerian Businesses`
- Site description (meta, `og:description`, `twitter:description`, both JSON-LD `description`s): `Find and fix weaknesses across your external attack surface, internal networks and cloud accounts, and manage NDPA compliance, in one platform.` The SoftwareApplication JSON-LD keeps its trailing sentence `Requirement references are pending professional review.`
- Never in any new copy: `evidence` (title/description), `compliant`, `certified`, `certification`, `guarantee`, `satisfies`, `satisfied`, `meets the requirement`, `is met`, `passes audit`, `compliance score`, `fully meets`. The page never says the network "is safe/secure".
- Unchanged: API paths under `/api/v1/network-scanner/`, DB schema (no migration), sensor binary, installers, Cloud Security page.
- Sidebar index stays `09`; the word "sensor" stays for the installed agent.

## Review Focus

- A completed run with 0 findings while older issues are still open → sentence must say "no new issues … N issues from earlier scans are still open", never "No issues found" (Task 4 test).
- A sensor whose newest finished run failed after an earlier clean run → failure line plus "Last completed scan: <date>" (Task 1 Postgres test + Task 4 test).
- Stored host list shorter than `hosts_discovered` → tiles use counters, Devices tab shows "Showing N of M devices from this scan" (Task 1 + Task 4 + Task 7).
- No sensors yet / sensors but no completed run → first-run setup view, no misleading zeros (Task 4 + Task 7).
- Old `/network-scanner?tab=…` links and the ⌘K palette still land on the page (Task 3 + Task 7).

---

### Task 1: Inventory endpoint

**Files:**
- Modify: `backend/app/network_scanner/store.py` (add `get_inventory` next to `get_overview`, ~L527)
- Modify: `backend/app/api/network_scanner.py` (route after `/overview`, ~L296)
- Test: `backend/tests/test_network_scanner.py`, `backend/tests/test_network_scanner_postgres.py`

**Interfaces:**
- Produces: `store.get_inventory(org_id: str) -> Dict[str, Any]` returning `{"sensors": [{"sensor_id": str, "sensor_name": str, "latest_finished_run": RunSummary | None, "latest_completed_run": (RunSummary & {"hosts": list, "hosts_truncated": bool}) | None}]}` where `RunSummary` is `_serialize_run(row)` (existing serializer, summary columns). Non-revoked sensors only, ordered by sensor name. "Finished" = status in (`completed`,`failed`,`cancelled`) ordered by `completed_at DESC NULLS LAST, requested_at DESC`; "completed" = status `completed`, same order. `hosts` = that run's `hosts_snapshot` (via `_serialize_run(row, include_hosts=True)`); `hosts_truncated = len(hosts) < hosts_discovered`.
- Produces: `GET /api/v1/network-scanner/inventory` → `store.get_inventory(...)`, same dependencies, `_require_enabled_and_plan(org)` gating and no-store header behaviour as `/overview`.

- [ ] **Step 1: Write failing tests**
  - Unit (`test_network_scanner.py`), extend `test_dashboard_routes_enforce_plan_gating_rbac_no_store_and_kill_switch` pattern: `/inventory` returns 403/404 exactly where `/overview` does (plan gate, kill switch), 200 with the stubbed store result otherwise.
  - Postgres `test_inventory_reports_latest_finished_and_completed_runs_per_sensor(env)`: sensor A ingests a clean run (hosts_discovered=2, one host in hosts) then has a newer queued run failed via `/sensor/runs/{id}/fail`; sensor B is revoked; another org's sensor exists. Assert: only A listed; `latest_finished_run.status == "failed"`; `latest_completed_run.status == "completed"` with `hosts` length 1 and `hosts_truncated is True`; other org's data absent.
- [ ] **Step 2: Run:** `python3 -m pytest backend/tests/test_network_scanner.py -q -p no:cacheprovider` and the Postgres file (temp Postgres per repo CI recipe) → new tests FAIL.
- [ ] **Step 3: Implement** `get_inventory` (two `DISTINCT ON (sensor_id)` queries or one lateral join; reuse `RUN_SUMMARY_COLUMNS`, read-only, `_timeouts(cur)`), and the route.
- [ ] **Step 4: Run** both test files → PASS; `python3 -m pytest backend/tests/test_suspension_gate.py -q` still passes (GET routes are not gated).
- [ ] **Step 5: Commit** `feat(internal-security): read-only inventory endpoint`.

### Task 2: API client types

**Files:** Modify `frontend/src/lib/api.ts` (after `NetworkScannerOverview`, ~L2036)

**Interfaces:**
- Produces: `interface NetworkInventoryRun extends NetworkScanRun { hosts_truncated?: boolean }`, `interface NetworkInventorySensor { sensor_id: string; sensor_name: string; latest_finished_run: NetworkScanRun | null; latest_completed_run: NetworkInventoryRun | null }`, `interface NetworkInventory { sensors: NetworkInventorySensor[] }`, and `getNetworkInventory(): Promise<NetworkInventory>` using the same request helper as the existing overview getter.

- [ ] **Step 1:** Add types and getter. **Step 2:** `cd frontend && npx tsc --noEmit -p .` → clean. **Step 3: Commit** `feat(internal-security): inventory client`.

### Task 3: Rename, route and redirect

**Files:**
- Create: `frontend/src/pages/internal-security/InternalSecurity.tsx` (move of `pages/NetworkScanner.tsx`, default export `InternalSecurity`; delete the old file)
- Modify: `frontend/src/lib/routePrefetch.ts`, `frontend/src/App.tsx` (lazy import, route, label map entry `'/internal-security': { idx: '09', label: 'INTERNAL SECURITY' }`, `<Route path="/network-scanner" element={<RedirectKeepingSearch to="/internal-security" />} />`), `frontend/src/lib/hosts.ts` (add `/internal-security`, keep `/network-scanner`), `frontend/src/components/Sidebar.tsx`, `MobileMenuSheet.tsx`, `CommandPalette.tsx` (`Go to Internal Security`), `components/skeletons/RouteSkeleton.tsx` (rename to `InternalSecuritySkeleton`, map both paths), `frontend/src/lib/seo.ts` (`'/internal-security': 'Internal Security — Cyphward'`, keep old key with same title), `frontend/src/lib/publicPlans.ts` (lines 60, 79: `Internal Security: up to 2 customer-controlled internal network sensors (Linux/Windows)` / `Internal Security: up to 25 customer-controlled internal network & Active Directory sensors`), page headings/copy `Network Scanner` → `Internal Security`.

**Interfaces:** Produces route `/internal-security` and component path used by Tasks 5–6. `RedirectKeepingSearch` is a 3-line component in `App.tsx` using `useLocation().search`.

- [ ] **Step 1:** Make the moves/renames. **Step 2:** `grep -rn "Network Scanner\|/network-scanner" frontend/src` → only the redirect route, `hosts.ts` and `seo.ts` legacy keys, and API/type names remain. **Step 3:** `npx tsc --noEmit -p . && npm run build` → clean. **Step 4: Commit** `feat(internal-security): rename Network Scanner to Internal Security`.

### Task 4: Summary logic (pure)

**Files:**
- Create: `frontend/src/pages/internal-security/summary.ts` (no imports — loaded via esbuild data URL)
- Create: `frontend/scripts/test-internal-security-summary.mjs`; add `"test:internal-security-summary"` to `frontend/package.json` and a CI step after `npm run test:datetime` in `.github/workflows/ci.yml`.

**Interfaces (all exported from `summary.ts`; inputs are plain objects shaped like the API types, typed locally):**
- `summaryTiles(sensors, inventory, openFindings: number) -> { sensorsOnline: number; sensorsTotal: number; lastScanAt: string | null; lastScanOutcome: 'clean' | 'issues' | 'failed' | 'cancelled' | 'none'; devices: number; services: number; openIssues: number }` — devices/services = sums of `latest_completed_run.hosts_discovered` / `open_ports_count`; online = `connectivity === 'online'`; revoked sensors excluded.
- `resultLine(entry: InventorySensor, openFindings: number) -> { tone: 'ok' | 'warn' | 'bad'; text: string }` with exact copy:
  - clean, org has 0 open: `No issues found across ${hosts_targeted} addresses and ${ports} ports on ${cidrs}.`
  - clean, org has N>0 open: `This scan found no new issues across ${hosts_targeted} addresses and ${ports} ports on ${cidrs}; ${N} issue${N===1?'':'s'} from earlier scans ${N===1?'is':'are'} still open.`
  - findings: `Found ${total} issue${s} (${parts}) across ${hosts_targeted} addresses and ${ports} ports on ${cidrs}.` where parts lists non-zero severities like `1 critical, 2 high`.
  - failed: `Scan failed: ${error_message || 'no reason given'}.` + (completed exists ? ` Last completed scan: ${formatted date}.` : '')
  - cancelled: `Scan was cancelled.` + same last-completed suffix.
  - `ports = effective_ports.length`, `cidrs = effective_cidrs.join(', ')`; date formatting takes a `formatDate` callback parameter (default ISO date) so the module stays import-free.
- `devicesNote(run) -> string | null` → `Showing ${hosts.length} of ${hosts_discovered} devices from this scan.` when `hosts_truncated`, else null.
- `defaultTab(openFindings: number, inventory) -> 'issues' | 'devices' | 'sensors'` (issues if open>0; devices if any completed run; else sensors).
- `hasLiveRun(runs) -> boolean` (any `queued` or `running`).

- [ ] **Step 1: Write failing tests** in the new script, one per bullet above plus: zero sensors → `lastScanOutcome 'none'`, tiles all 0; truncated host list keeps counter totals; revoked sensor excluded from online/total; every produced string checked against the banned list from Global Constraints and must not contain `safe` or `secure`.
- [ ] **Step 2:** `npm run test:internal-security-summary` → FAIL (module missing).
- [ ] **Step 3:** Implement `summary.ts`.
- [ ] **Step 4:** Run → PASS. **Step 5: Commit** `feat(internal-security): summary sentences and tiles`.

### Task 5: Split the page into components (behaviour-preserving)

**Files (create under `frontend/src/pages/internal-security/`):** `useInternalSecurityData.ts` (overview + inventory + findings loading and the existing polling rules from #85: 3s running / 10s queued / 5s enrollment / 30s sensors), `IssuesTab.tsx` (findings table, filters, finding drawer), `ScanHistoryTab.tsx` (runs table + run drawer, moved out of the sensors tab), `SensorsSetupTab.tsx` (sensors table, rename/pause/revoke, Add sensor, enrollment wizard, install commands incl. `buildEnrollSnippets` and the quote helpers), `ChecksTab.tsx`, `shared.tsx` (`CARD`, `CopyButton`, formatters). `InternalSecurity.tsx` becomes the shell.

**Interfaces:**
- Produces: `useInternalSecurityData(): { overview: NetworkScannerOverview | null; inventory: NetworkInventory | null; findings…(existing state/actions); reload(): Promise<void>; loading: boolean; error: string | null }`. The inventory is refetched whenever a run transitions out of queued/running (and on manual reload).
- Each tab component takes the hook's return value (or the needed slice) as props; drawers stay owned by the tab that opens them.

- [ ] **Step 1:** Move code into the files above with no behaviour change. Enrollment snippet strings must be byte-identical (they contain `--replace` and quoting rules).
- [ ] **Step 2:** `npx tsc --noEmit -p . && npm run build` → clean; `grep -c "setup --replace" src/pages/internal-security/SensorsSetupTab.tsx` → 4.
- [ ] **Step 3: Commit** `refactor(internal-security): split page into tabs and data hook`.

### Task 6: Outcome-first layout

**Files:** Create `SummaryStrip.tsx`, `LiveScanPanel.tsx` (reuse #85 progress bar/event-log markup moved in Task 5), `LatestResultCard.tsx`, `DevicesTab.tsx`, `RunScanButton.tsx`; modify `InternalSecurity.tsx`.

**Interfaces:** Consumes Task 4 functions and Task 5 hook. Tab ids: `issues | devices | history | sensors | checks`, labels `Issues`, `Devices & services`, `Scan history`, `Sensors & setup`, `Checks`; stored in `?tab=` via `useSearchParams` (replace, not push); unknown/missing `tab` → `defaultTab(...)`.

- [ ] **Step 1:** Header: `Internal Security`, subtitle `Internal network security for offices and servers, run by sensors you control.`, `RunScanButton` (single active sensor: button; several: dropdown of online active sensors; queues via the existing queue-run call and toast).
- [ ] **Step 2:** No sensors → render only the existing first-sensor setup (framed `Set up your first sensor`), no strip/cards/tabs except Checks reachable via a link.
- [ ] **Step 3:** `SummaryStrip` (5 tiles from `summaryTiles`), `LiveScanPanel` only when `hasLiveRun`, `LatestResultCard` (one `resultLine` per inventory sensor with a finished run) only when no live run.
- [ ] **Step 4:** `DevicesTab`: rows from each `latest_completed_run.hosts` (IP, hostname, `port/service` chips, sensor, completed time), expandable banners, `devicesNote` above the table, empty state `No devices found in the latest scan.`
- [ ] **Step 5:** `npx tsc --noEmit -p . && npm run build` → clean, light and dark checked by Task 7 screenshots. **Step 6: Commit** `feat(internal-security): outcome-first dashboard`.

### Task 7: Title, description and UI check

**Files:**
- Modify: `frontend/index.html` (L6, L7, L28, L66, L91–92, L102–103), `frontend/src/lib/seo.ts` (`SITE_TITLE`)
- Create: `frontend/scripts/check-internal-security.mjs` (pattern: `check-reviewer-workspace.mjs`, vite dev server + puppeteer-core, `CHROME_BIN` or `/usr/bin/chromium`, stubbed `/api/v1/network-scanner/*`); add `"test:internal-security-ui"` to `package.json`.

- [ ] **Step 1: Write the check script** asserting, at 1440 and 390 widths:
  - `/network-scanner?tab=history` lands on `/internal-security?tab=history` with Scan history selected.
  - Clean inventory + 0 open → card text `No issues found across 254 addresses and 35 ports on 192.168.0.0/24.`; default tab Devices & services; device row `192.168.0.1` with chips `53/dns` and `80/http`.
  - Clean run + 2 open findings → `…2 issues from earlier scans are still open.`; default tab Issues.
  - A queued/running run → live panel visible, latest-result card hidden.
  - No sensors → `Set up your first sensor` visible, no summary strip.
  - Truncated inventory → `Showing 1 of 3 devices from this scan.`
  - Sidebar/palette label `Internal Security`; `document.title === 'Internal Security — Cyphward'`.
  - Page text contains none of the banned words; no horizontal scroll at 390.
  - `index.html` title/description equal the Global Constraints strings; no `evidence` in them; SoftwareApplication JSON-LD ends with the caveat.
- [ ] **Step 2:** Run `npm run test:internal-security-ui` → FAIL on title/description only (UI from Tasks 3–6 passes).
- [ ] **Step 3:** Update `index.html` and `seo.ts` to the exact strings.
- [ ] **Step 4:** Run the UI check, `npm run test:internal-security-summary`, `npm run test:datetime`, `npm run build`, existing `check-ux-screens`/`check-ui-refine` if they reference the scanner → PASS.
- [ ] **Step 5: Commit** `feat(seo): end-to-end security and compliance title and description`.

### Finish

- [ ] Full backend suite + Postgres network tests, `cd sensor && go test ./...` untouched sanity, push branch, open one PR, independent review, green CI, merge with `--match-head-commit`, sync fork (Vercel), confirm API auto-deploy and that `https://cyphward.com/` serves the new `<title>`.
