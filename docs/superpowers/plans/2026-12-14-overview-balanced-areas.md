# Overview balanced areas: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (native). Steps use checkbox (`- [ ]`) syntax.

**Goal:** Rebuild the Overview to the approved balanced design: four equal area cards, a unified Needs attention list, a Recent activity feed, a dismissible Next step, depth, and no skeleton on repeat visits.

**Architecture:** Pure model functions in `overviewModel.ts`, tested first by `test-overview-model.mjs` (which runs in CI). `OverviewSections.tsx` renders them. `Overview.tsx` keeps its loaders and modals; it adds an `overview:data` page cache, the internal findings read and the dismiss state. One additive backend field change.

**Tech Stack:** React/TS/Vite, Node test scripts with esbuild, FastAPI/pytest.

**Spec:** `docs/superpowers/specs/2026-12-14-overview-balanced-areas-design.md`

## Global Constraints
- No compliance or certification claims in the copy. The `BANNED` list in `test-overview-model.mjs` applies to every model string.
- Severity is shown as a word as well as a colour, and touch targets are at least 44px on mobile.
- Light and dark themes use the existing CSS variables only.
- Plan gates reuse `networkGated`, `postureGated` and `hasFullComplianceAccess`.

## Review Focus
1. **An organisation with nothing set up** (no scan, no sensor, no cloud, no answers): the cards show calls to action, the list is empty with the text "Nothing needs attention right now", and the activity feed is empty.
2. **Starter plan:** the internal and cloud endpoints return 403. Those cards are locked and faded, and the internal findings read is never called.
3. **A cached revisit:** no skeleton and no fade. The data refreshes in place.
4. **A dismissed step whose key changes** (for example, the count goes from 2 to 3): the strip comes back.
5. **Factors from an older backend** (no `severity`): severity is derived from the impact weight.

---

### Task 1: Severity and finding id on score factors
**Files:**
- Modify: `backend/app/risk/engine.py` (factor dict)
- Test: `backend/tests/test_risk_engine*.py` (the existing module)

- [ ] Write a failing test: a negative factor carries `severity == "critical"` and `finding_id == str(finding["id"])` when the finding has an id. When there is no id, it has no `finding_id` key.
- [ ] Run it and see it fail.
- [ ] Implement: add `severity` (lowercased, defaulting to "medium") and, when present, `finding_id`.
- [ ] Run it and see it pass, plus the whole risk test module. Commit.

### Task 2: Model functions (TDD in `test-overview-model.mjs`)
**Produces** (all in `frontend/src/pages/overview/overviewModel.ts`):
- `type AreaKey = 'external'|'internal'|'cloud'|'compliance'`
- `interface AttentionItem { key: string; area: AreaKey; severity: 'critical'|'high'|'medium'|'low'|'gap'; title: string; detail: string; to: string }`
- `buildAttentionItems(input: { overview: OverviewData; posture: PostureOverview|null; internalFindings: NetworkFinding[]|null; compliance: ComplianceOverview|null }): { items: AttentionItem[]; total: number }`. Builds the full sorted list and returns the top 5 plus the total. Sort order: critical, high, gap, medium, low. Ties break by area order (external, cloud, internal, compliance), then by source order.
- `severityFromImpact(impact: string): 'critical'|'high'|'medium'|'low'` (60, 20, 5, 1; anything else is "low").
- `interface ActivityItem { key: string; area: AreaKey; title: string; detail: string; at: string; progress?: number; to: string }`
- `buildActivity(input: { scans: OverviewData['recent_scans']; posture: PostureOverview|null; network: NetworkScannerOverview|null }, limit = 5): ActivityItem[]`, newest first.
- `type AreaCardState = 'ready'|'empty'|'locked'|'loading'`
- `interface AreaCard { area: AreaKey; label: string; state: AreaCardState; figure: string; unit?: string; pill?: { text: string; tone: 'ok'|'warn'|'bad'|'neutral' }; context: string; to: string; lockedPlan?: string }`
- `buildAreaCards(input: {...}): AreaCard[]` (always 4, in a fixed order).
- `attentionHeadline(items: AttentionItem[], totalUrgent: number): string`
- `nextStepKey(step: NextStepAction): string`, built as `mode|eyebrow|title`.

- [ ] Write failing tests covering:
  - ordering, including GAP between high and medium;
  - the top-5 cut, with `total` counting everything;
  - the severity fallback;
  - failing cloud checks only;
  - compliance groups that are locked or fully evidenced being excluded;
  - activity order and the running-scan progress value;
  - cards in each state (locked, empty, ready);
  - the headline wording: zero items, then 1 item and 3 items (singular and plural);
  - the `nextStepKey` change when the count changes;
  - every string passing `checkCopy`.
- [ ] Run them and see them fail. Implement. Run them and see them pass. Commit.

### Task 3: Page wiring, sections, CSS
**Files:** `Overview.tsx`, `overview/OverviewSections.tsx` (replace `ExecutiveKpiGrid`, `ProductPillarGrid` and `RecentScansCard` with `AreaCardGrid`, `NeedsAttentionCard` and `RecentActivityCard`; add `onDismiss` to `NextStepStrip`), `overview/overview.css`, `components/skeletons/RouteSkeleton.tsx` (`OverviewSkeleton` shape).
- `data` and `loading` start from `readPageCache('overview:data')`, and `writePageCache` runs after a successful load.
- The root gets `content-fade-in` only when there was no cached copy at mount.
- Internal findings: call `listNetworkFindings({ status: 'open', limit: 5 })` inside the secondary load, only when `network?.entitled`. Cache it under `overview:internal-findings`.
- Dismiss: store in `localStorage` under the key `cyphward.overview.dismissedStep.<userId>.<orgId>`, using `nextStepKey(step)`.
- [ ] Update `scripts/check-overview-redesign.mjs` to the new structure first:
  - 4 `.ov-area` cards and the `.ov-attention` / `.ov-activity` regions;
  - clicking the dismiss button hides the strip, and it stays hidden after a reload;
  - a second visit to `/` within the session renders with no `.skeleton` element;
  - the existing viewport, theme and audit checks are kept.
  Run it and see it fail.
- [ ] Implement. Run `npm run build`, `npm run test:overview-model` and `npm run test:overview-ui`, and see them pass. Commit.

### Task 4: Verify and ship
- [ ] Run the full backend pytest and the frontend CI scripts. Take desktop and mobile screenshots in light and dark from the UI check (`CYPHWARD_OVERVIEW_SHOTS_DIR`) and look at them.
- [ ] Open a PR, get an independent review, wait for green CI, merge, sync the fork, and verify live.
