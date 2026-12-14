// Unit tests for src/pages/overview/overviewModel.ts. Run: npm run test:overview-model
import assert from "node:assert/strict";
import { transform } from "esbuild";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const source = await readFile(
  fileURLToPath(new URL("../src/pages/overview/overviewModel.ts", import.meta.url)),
  "utf8",
);
const { code } = await transform(source, { loader: "ts", format: "esm" });
const m = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);

let passed = 0;
const test = (name, fn) => {
  fn();
  passed += 1;
  console.log(`  ok  ${name}`);
};

const BANNED = [
  "compliant",
  "certified",
  "certification",
  "satisfies",
  "satisfied",
  "passes audit",
  "pass the audit",
  "compliance score",
  "fully meets",
  "meets the requirement",
  "is met",
  "partial compliance",
  "fully compliant",
  "is compliant",
  "satisfy ndpa",
  "adequate",
  "adequacy",
  "guarantee",
];

const checkCopy = (text) => {
  if (!text) return;
  const low = text.toLowerCase();
  for (const w of BANNED) {
    assert.ok(!low.includes(w), `"${text}" contains banned wording "${w}"`);
  }
};

const baseOverview = (overrides = {}) => ({
  organization: { id: "o1", name: "InnovaTech Ltd", slug: "innovatech", plan: "scale", domains_count: 1, verified_domains_count: 1 },
  score: 72,
  max_score: 100,
  grade: "B",
  posture_label: "Fair",
  status_color: "warn",
  assessed: true,
  assessment: { scan_id: "s1", status: "completed", completed_at: "2026-12-12T10:00:00Z" },
  trend: 3,
  model: "cyphward-risk-v3",
  scope: "organization",
  risk_points: 40,
  trend_baseline_at: "2026-12-05T10:00:00Z",
  counts: { total_assets: 12, total_findings: 4, critical: 0, high: 2, medium: 2, low: 0, info: 0 },
  subscores: [],
  factors: [{ label: "Missing DMARC policy on innovatech.ng", impact: "-15", type: "negative" }],
  recent_scans: [{ id: "s1", domain: "innovatech.ng", status: "completed", score: 72, stage_progress: {}, created_at: "2026-12-12T10:00:00Z" }],
  ...overrides,
});

const verifiedDomain = { id: "d1", org_id: "o1", domain: "innovatech.ng", verification_status: "verified", created_at: "2026-12-01T00:00:00Z" };
const pendingDomain = { id: "d2", org_id: "o1", domain: "staging.innovatech.ng", verification_status: "pending", created_at: "2026-12-10T00:00:00Z" };

test("plan normalization, legacy plan mapping, and server-resolved entitlements", () => {
  assert.equal(m.normalizePlan("STARTER"), "starter");
  assert.equal(m.normalizePlan("growth"), "growth");
  assert.equal(m.normalizePlan("sovereign"), "growth");
  assert.equal(m.normalizePlan("enterprise defense"), "growth");
  assert.equal(m.normalizePlan("Scale"), "scale");
  assert.equal(m.normalizePlan("enterprise"), "enterprise");
  assert.equal(m.normalizePlan(null), "starter");
  assert.equal(m.resolveEffectivePlan("starter", { plan: "scale", groups: [] }), "scale");
  assert.equal(m.hasFullComplianceAccess("growth", { plan: "growth", groups: [{ locked: true }] }), false);
  assert.equal(m.hasFullComplianceAccess("growth", { plan: "growth", groups: [{ locked: false }] }), true);
});

test("defensive parsers reject mismatched or partial payloads", () => {
  const wrongShape = baseOverview();
  assert.equal(m.parseComplianceOverview(wrongShape), null);
  assert.equal(m.parseNetworkScannerOverview(wrongShape), null);
  assert.equal(m.parsePostureOverview(wrongShape), null);
  assert.equal(m.parseReviewerGrantList(wrongShape), null);
  assert.equal(m.parseComplianceOverview(null), null);

  // Partial summaries missing required rendered fields must be rejected.
  assert.equal(m.parseNetworkScannerOverview({ entitled: true, summary: { sensors_online: 1, open_findings: 0 }, sensors: [], recent_runs: [] }), null);
  assert.equal(m.parsePostureOverview({ summary: { pass: 10, fail: 2, total: 12 }, connections: [] }), null);

  assert.ok(
    m.parseComplianceOverview({
      readiness: { with_evidence: 10, present: 8, gap: 2, awaiting_input: 5, not_assessed: 0, applicable: 15 },
      groups: [],
    }),
  );
  assert.ok(
    m.parseNetworkScannerOverview({
      entitled: true,
      summary: { sensors_total: 2, sensors_online: 1, open_findings: 2, critical_findings: 0 },
      sensors: [],
      recent_runs: [],
    }),
  );
  assert.ok(
    m.parsePostureOverview({
      summary: { pass: 10, fail: 2, total: 12, active_connections: 1 },
      connections: [],
    }),
  );
  assert.ok(m.parseReviewerGrantList({ grants: [] }));
});

test("onboarding progression guides new workspace and never regresses assessed workspaces", () => {
  const noScans = baseOverview({ recent_scans: [], score: null, assessed: false, grade: null });

  const s1 = m.computeNextStep({
    overview: noScans,
    domains: [],
    domainsLoaded: true,
    canManage: true,
    isOwner: true,
    compliance: null,
    network: null,
    posture: null,
    grants: null,
  });
  assert.equal(s1.mode, "onboarding");
  assert.equal(s1.ctaLabel, "ADD DOMAIN");
  assert.equal(s1.progressDone, 1);
  checkCopy(`${s1.eyebrow} ${s1.title} ${s1.detail}`);

  const s2 = m.computeNextStep({
    overview: noScans,
    domains: [pendingDomain],
    domainsLoaded: true,
    primaryDomainId: pendingDomain.id,
    canManage: true,
    isOwner: true,
    compliance: null,
    network: null,
    posture: null,
    grants: null,
  });
  assert.equal(s2.ctaLabel, "VERIFY DOMAIN");
  assert.equal(s2.ctaTo, "/onboarding/verify-domain");
  assert.ok(s2.detail.includes("staging.innovatech.ng"));
  checkCopy(`${s2.eyebrow} ${s2.title} ${s2.detail}`);

  const s3 = m.computeNextStep({
    overview: noScans,
    domains: [verifiedDomain],
    domainsLoaded: true,
    canManage: true,
    isOwner: true,
    compliance: null,
    network: null,
    posture: null,
    grants: null,
  });
  assert.equal(s3.ctaLabel, "START SCAN");
  assert.equal(s3.ctaKind, "open_scan_modal");
  checkCopy(`${s3.eyebrow} ${s3.title} ${s3.detail}`);

  // Established assessed workspace whose 5 most recent scans all failed must NOT revert to onboarding.
  const establishedWithFailedRecent = baseOverview({
    assessed: true,
    recent_scans: [{ id: "f1", domain: "innovatech.ng", status: "failed", score: null, stage_progress: {}, created_at: "2026-12-14T10:00:00Z" }],
  });
  const estStep = m.computeNextStep({
    overview: establishedWithFailedRecent,
    domains: [verifiedDomain],
    domainsLoaded: true,
    canManage: true,
    isOwner: true,
    compliance: null,
    network: null,
    posture: null,
    grants: null,
  });
  assert.equal(estStep, null);
});

test("active workspace next-step priority ordering, owner-only DPCO gating, and clean dismissal", () => {
  const baseArgs = {
    overview: baseOverview(),
    domains: [verifiedDomain],
    domainsLoaded: true,
    canManage: true,
    isOwner: true,
    compliance: {
      plan: "scale",
      readiness: { with_evidence: 20, present: 20, gap: 0, awaiting_input: 0, not_assessed: 0, applicable: 20 },
      groups: [{ key: "security", title: "Security", locked: false, requirement_count: 20, counts: { present: 20, gap: 0, not_assessed: 0, awaiting_input: 0, with_evidence: 20, applicable: 20 } }],
    },
    network: { entitled: true, summary: { sensors_total: 1, sensors_online: 1, open_findings: 0, critical_findings: 0 }, sensors: [], recent_runs: [] },
    posture: { summary: { pass: 20, fail: 0, total: 20, active_connections: 1 }, connections: [] },
    grants: [{ id: "g1", reviewer_email: "dpco@firm.ng", status: "active", expires_at: "2026-12-25T00:00:00Z" }],
    nowMs: Date.parse("2026-12-14T12:00:00Z"),
  };

  assert.equal(m.computeNextStep(baseArgs), null);

  // External critical wins first.
  const critExt = m.computeNextStep({
    ...baseArgs,
    overview: baseOverview({ counts: { total_assets: 12, total_findings: 4, critical: 2, high: 1, medium: 1, low: 0, info: 0 } }),
  });
  assert.equal(critExt.ctaTo, "/findings?severity=critical");
  checkCopy(`${critExt.eyebrow} ${critExt.title} ${critExt.detail}`);

  // Internal critical next.
  const critInt = m.computeNextStep({
    ...baseArgs,
    network: { entitled: true, summary: { sensors_total: 1, sensors_online: 1, open_findings: 1, critical_findings: 1 }, sensors: [], recent_runs: [] },
  });
  assert.equal(critInt.ctaTo, "/internal-security");
  checkCopy(`${critInt.eyebrow} ${critInt.title} ${critInt.detail}`);

  // Cloud failing checks before compliance gaps.
  const cloudFail = m.computeNextStep({
    ...baseArgs,
    posture: { summary: { pass: 18, fail: 3, total: 21, active_connections: 1 }, connections: [] },
  });
  assert.equal(cloudFail.ctaTo, "/cloud-security");
  checkCopy(`${cloudFail.eyebrow} ${cloudFail.title} ${cloudFail.detail}`);

  // Invite DPCO shown to owners only (never non-owner admins).
  const dpcoOwner = m.computeNextStep({ ...baseArgs, grants: [], isOwner: true });
  assert.equal(dpcoOwner.ctaTo, "/comply?section=reviewers");
  checkCopy(`${dpcoOwner.eyebrow} ${dpcoOwner.title} ${dpcoOwner.detail}`);

  const dpcoAdmin = m.computeNextStep({ ...baseArgs, grants: [], isOwner: false });
  assert.equal(dpcoAdmin, null);
});

test("summarizeComplianceGroups handles applicable=0, all-locked groups, and derived withEvidence", () => {
  // All locked groups must preserve lockedCount.
  const allLocked = m.summarizeComplianceGroups({
    groups: [
      { key: "dpo", title: "DPO", locked: true, requirement_count: 3, counts: { present: 0, gap: 0, not_assessed: 0, awaiting_input: 3, with_evidence: 0, applicable: 3 } },
    ],
  });
  assert.equal(allLocked.rows.length, 0);
  assert.equal(allLocked.lockedCount, 1);

  // Legitimate applicable === 0 must not be overwritten with requirement_count.
  const zeroApplicable = m.summarizeComplianceGroups({
    groups: [
      { key: "transfers", title: "Cross-border transfers", locked: false, requirement_count: 2, counts: { present: 0, gap: 0, not_assessed: 0, awaiting_input: 0, with_evidence: 0, applicable: 0 } },
    ],
  });
  assert.equal(zeroApplicable.rows[0].applicable, 0);

  // Fallback when a group omits or zeroes counts.with_evidence (computes present + gap).
  const derived = m.summarizeComplianceGroups({
    groups: [
      { key: "security", title: "Security measures", locked: false, requirement_count: 4, counts: { present: 2, gap: 1, not_assessed: 0, awaiting_input: 1, with_evidence: 0 } },
    ],
  });
  assert.equal(derived.rows[0].withEvidence, 3);
  assert.equal(derived.rows[0].applicable, 4);
});

test("reviewer grant summary, failed internal runs, and relative timestamps", () => {
  const now = Date.parse("2026-12-14T12:00:00Z");
  const active = m.summarizeReviewerGrant(
    [
      { id: "g1", reviewer_email: "old@firm.ng", status: "expired", expires_at: "2026-12-01T00:00:00Z" },
      { id: "g2", reviewer_email: "dpco@firm.ng", firm_name: "Abuja DPCO", status: "active", days_left: 12, expires_at: "2026-12-26T12:00:00Z" },
    ],
    now,
  );
  assert.equal(active.state, "active");
  assert.equal(active.label, "DPCO reviewer access · ends in 12 days");
  checkCopy(active.label);

  // Failed internal run must not report hasCompleted or fake completedAt.
  const failedInternal = m.latestInternalScan({
    recent_runs: [{ status: "failed", hosts_discovered: 0, requested_at: "2026-12-14T11:00:00Z" }],
  });
  assert.equal(failedInternal.hasCompleted, false);
  assert.equal(failedInternal.completedAt, null);
  assert.equal(failedInternal.latestNonCompletedStatus, "failed");

  assert.equal(m.formatRelativeAge("2026-12-14T11:20:00Z", now), "40m ago");
  assert.equal(m.formatRelativeAge("2026-12-14T10:00:00Z", now), "2h ago");
  assert.equal(m.formatRelativeAge(null, now), "Not run yet");
});

// ---- Balanced Overview (2026-12-14): area cards, unified attention, activity, dismissable next step ----
const nowB = Date.parse("2026-12-14T12:00:00Z");
const factor = (label, severity, pts, extra = {}) => ({ label, impact: `${pts} risk pts`, type: "negative", severity, ...extra });
const cloudCheck = (title, severity, status, provider = "aws", extra = {}) => ({
  id: title, connection_id: "c1", provider, title, severity, status, resources_failing: 2, check_key: title, ...extra,
});
const netFinding = (title, severity, extra = {}) => ({ id: title, title, severity, status: "open", host_ip: "10.0.4.12", port: 445, ...extra });
// with_evidence = present + gap (backend compliance/mapping.py readiness): a recorded gap is evidence of a problem.
const group = (key, title, present, gap, applicable, { locked = false, awaiting = 0, reason = "awaiting_answer" } = {}) => ({
  key, title, locked, requirement_count: applicable,
  requirements: Array.from({ length: awaiting }, (_, i) => ({ key: `${key}.${i}`, status: "awaiting_input", reason })),
  counts: { with_evidence: present + gap, present, gap, awaiting_input: awaiting, not_assessed: 0, applicable },
});
const complianceB = (groups, readiness = { with_evidence: 20, present: 18, gap: 2, awaiting_input: 10, not_assessed: 0, applicable: 30 }) => ({
  readiness, groups, plan: "scale",
});
const postureB = (checks, connections = [{ id: "c1", provider: "aws", display_name: "Prod", status: "active", last_collected_at: "2026-12-14T09:00:00Z" }]) => ({
  connections, summary: { pass: checks.filter(c => c.status === "pass").length, fail: checks.filter(c => c.status === "fail").length, not_evaluated: 0, not_applicable: 0, total: checks.length, active_connections: connections.length }, checks,
});

test("attention list ranks across areas: critical, high, gap, medium, low, then to-answer; top 5", () => {
  const { items } = m.buildAttentionItems({
    overview: baseOverview({ factors: [factor("Admin login page exposed", "critical", 60), factor("Weak header", "medium", 5), { label: "No scored open findings within declared scope.", impact: "0 risk pts", type: "positive" }] }),
    network: null,
    posture: postureB([cloudCheck("S3 bucket allows public read", "high", "fail"), cloudCheck("MFA on root", "critical", "pass")]),
    internalFindings: [netFinding("SMB port open", "medium"), netFinding("Telnet open", "low")],
    compliance: complianceB([group("breach", "Breach response", 0, 2, 2), group("notices", "Notices", 2, 1, 3), group("done", "Security measures", 6, 0, 6),
      group("todo", "Records", 1, 0, 4, { awaiting: 3 }), group("locked", "Transfers", 0, 4, 4, { locked: true })]),
  });
  assert.deepEqual(items.map(i => [i.area, i.severity]), [
    ["external", "critical"], ["cloud", "high"], ["compliance", "gap"], ["compliance", "gap"], ["external", "medium"],
  ]);
  assert.equal(items[2].title, "Breach response");
  assert.equal(items[2].detail, "2 gaps recorded · 0 of 2 present");
  assert.equal(items[3].detail, "1 gap recorded · 2 of 3 present");
  for (const i of items) { checkCopy(`${i.title} ${i.detail}`); assert.ok(i.to.startsWith("/")); assert.ok(i.key); }
});

test("recorded gaps always reach the list; groups with only questions left rank last", () => {
  const { items, total } = m.buildAttentionItems({
    overview: baseOverview({ factors: [], counts: { total_assets: 0, total_findings: 0, critical: 0, high: 0, medium: 0, low: 0, info: 0 } }),
    network: null, posture: null, internalFindings: null, fullCompliance: true,
    compliance: complianceB([group("todo", "Records", 0, 0, 4, { awaiting: 4 }), group("all-gaps", "Security measures", 0, 6, 6)]),
  });
  assert.deepEqual(items.map(i => [i.title, i.severity]), [["Security measures", "gap"], ["Records", "todo"]]);
  assert.equal(items[1].detail, "4 questions to answer");
  assert.equal(items[1].to, "/comply?section=questions");
  assert.equal(total, 2);
});

test("only customer questions count as 'to answer', and only where the questionnaire is open", () => {
  const groups = [
    group("consent", "Cookie consent", 0, 0, 3, { awaiting: 3, reason: "check_not_available_yet" }),
    group("internal", "Internal cloud and identity controls", 0, 0, 5, { awaiting: 5, reason: "no_internal_connection" }),
    group("records", "Records", 1, 0, 3, { awaiting: 2 }),
    group("renewal", "Breach register", 0, 0, 1, { awaiting: 1, reason: "answer_expired" }),
  ];
  const readiness = { with_evidence: 1, present: 1, gap: 0, awaiting_input: 11, not_assessed: 1, applicable: 12 };
  const base = { overview: baseOverview({ factors: [], counts: { total_assets: 0, total_findings: 0, critical: 0, high: 0, medium: 0, low: 0, info: 0 } }), network: null, posture: null, internalFindings: null };
  const growth = m.buildAttentionItems({ ...base, compliance: complianceB(groups, readiness), fullCompliance: true });
  assert.deepEqual(growth.items.map(i => [i.title, i.detail]), [["Records", "2 questions to answer"], ["Breach register", "1 question to answer"]]);
  const starter = m.buildAttentionItems({ ...base, compliance: complianceB(groups, readiness), fullCompliance: false });
  assert.equal(starter.items.length, 0);

  const cardArgs = { overview: baseOverview(), network: null, networkGated: true, posture: null, postureGated: true, grants: null, nowMs: nowB, compliance: complianceB(groups, readiness) };
  const g = m.buildAreaCards({ ...cardArgs, fullCompliance: true })[3];
  assert.deepEqual(g.pill, { text: "3 TO ANSWER", tone: "neutral" });
  const st = m.buildAreaCards({ ...cardArgs, fullCompliance: false })[3];
  assert.deepEqual(st.pill, { text: "12 NOT CHECKED YET", tone: "neutral" });
  assert.deepEqual(st.notes, ["Not a legal verdict"]);
});

test("headline totals come from full counts, not the shortened lists", () => {
  const manyFactors = Array.from({ length: 6 }, (_, i) => factor(`Critical ${i}`, "critical", 60));
  const r = m.buildAttentionItems({
    overview: baseOverview({ factors: manyFactors, counts: { total_assets: 1, total_findings: 41, critical: 30, high: 4, medium: 5, low: 2, info: 3 } }),
    network: { entitled: true, summary: { sensors_total: 1, open_findings: 9, critical_findings: 6, high_findings: 1, medium_findings: 2, low_findings: 0 } },
    internalFindings: Array.from({ length: 5 }, (_, i) => netFinding(`Net ${i}`, "critical")),
    posture: postureB([cloudCheck("S3 public", "high", "fail"), cloudCheck("Logging", "low", "fail")]),
    compliance: complianceB([group("g", "Breach response", 0, 2, 2)]),
  });
  assert.equal(r.urgent, 30 + 4 + 6 + 1 + 1);
  const card = m.buildAreaCards({ overview: baseOverview({ counts: { total_assets: 1, total_findings: 41, critical: 30, high: 4, medium: 5, low: 2, info: 3 } }),
    network: null, networkGated: true, posture: null, postureGated: true, compliance: null, grants: null, nowMs: nowB })[0];
  assert.equal(card.context, "30 critical · 41 open issues", "card and headline share one basis: critical to low, no info");
  assert.equal(r.total, 41 + 9 + 2 + 1);
  assert.equal(r.items.length, 5);
});

test("external severity falls back to the impact weight when the backend sends none", () => {
  assert.equal(m.severityFromImpact("60 risk pts"), "critical");
  assert.equal(m.severityFromImpact("20 risk pts"), "high");
  assert.equal(m.severityFromImpact("5 risk pts"), "medium");
  assert.equal(m.severityFromImpact("-15"), "medium");
  assert.equal(m.severityFromImpact("1 risk pts"), "low");
  const { items } = m.buildAttentionItems({ overview: baseOverview({ factors: [{ label: "Old", impact: "20 risk pts", type: "negative" }] }), network: null, posture: null, internalFindings: null, compliance: null });
  assert.equal(items[0].severity, "high");
  const odd = m.buildAttentionItems({ overview: baseOverview({ factors: [{ label: "Odd", impact: "5 risk pts", type: "negative", severity: "informational" }, { label: "Info", impact: "0 risk pts", type: "negative", severity: "info" }] }), network: null, posture: null, internalFindings: null, compliance: null });
  assert.deepEqual(odd.items.map(i => [i.title, i.severity]), [["Odd", "medium"]]);
});

test("empty organisation has no attention items and a calm headline", () => {
  const r = m.buildAttentionItems({ overview: baseOverview({ factors: [], counts: { total_assets: 0, total_findings: 0, critical: 0, high: 0, medium: 0, low: 0, info: 0 } }), network: null, posture: null, internalFindings: null, compliance: null });
  assert.deepEqual([r.items.length, r.total, r.urgent], [0, 0, 0]);
  assert.equal(m.attentionHeadline(0, 0), "Nothing needs attention right now");
  assert.equal(m.attentionHeadline(0, 4), "Nothing urgent · 4 open items");
  assert.equal(m.attentionHeadline(1, 4), "1 thing needs attention");
  assert.equal(m.attentionHeadline(3, 9), "3 things need attention");
});

test("activity merges scans, cloud collection and sensor runs newest first", () => {
  const scans = [
    { id: "s2", domain: "example.com.ng", status: "running", created_at: "2026-12-14T11:56:00Z", started_at: "2026-12-14T11:56:00Z", current_stage: "http",
      stage_progress: { discovery: { status: "completed" }, dns: { status: "completed" }, http: { status: "running" } } },
    { id: "s1", domain: "mail.example.com.ng", status: "completed", score: 70, created_at: "2026-12-14T08:00:00Z", completed_at: "2026-12-14T08:20:00Z", stage_progress: {} },
  ];
  const network = { entitled: true, summary: {}, sensors: [], recent_runs: [{ id: "r1", sensor_name: "Office", status: "completed", hosts_discovered: 3, requested_at: "2026-12-12T10:00:00Z", completed_at: "2026-12-12T10:05:00Z" }] };
  const items = m.buildActivity({ scans, posture: postureB([cloudCheck("S3 public", "high", "fail")]), network });
  assert.deepEqual(items.map(i => i.area), ["external", "cloud", "external", "internal"]);
  assert.equal(items[0].progress, 20);
  assert.match(items[0].title, /example\.com\.ng/);
  assert.match(items[1].detail, /1 failing/);
  assert.equal(m.buildActivity({ scans, posture: null, network }, 2).length, 2);
  for (const i of items) checkCopy(`${i.title} ${i.detail}`);
});

test("area cards: always four, equal anatomy, locked/empty/loading/ready states", () => {
  const ready = m.buildAreaCards({
    overview: baseOverview({ scope_label: "Within declared scope", counts: { total_assets: 1, total_findings: 14, critical: 2, high: 3, medium: 6, low: 3, info: 0 } }),
    network: { entitled: true, summary: { sensors_total: 1, sensors_online: 1, open_findings: 2, critical_findings: 0, high_findings: 1 }, sensors: [], recent_runs: [] },
    networkGated: false,
    posture: postureB([cloudCheck("S3 public", "high", "fail"), cloudCheck("Root MFA", "critical", "pass"), cloudCheck("Mail audit", "medium", "pass", "microsoft_365")]),
    postureGated: false,
    compliance: complianceB([]),
    grants: null,
    nowMs: nowB,
  });
  assert.deepEqual(ready.map(c => c.area), ["external", "internal", "cloud", "compliance"]);
  assert.deepEqual(ready.map(c => c.state), ["ready", "ready", "ready", "ready"]);
  assert.equal(ready[0].figure, "72.0");
  assert.equal(ready[0].badge, "B RATING");
  assert.deepEqual(ready[0].notes, ["Fair · within declared scope"]);
  assert.equal(ready[0].context, "2 critical · 14 open issues");
  assert.equal(ready[0].pill.text, "▲ +3.0 pts this week");
  assert.equal(ready[2].figure, "1");
  assert.match(ready[2].context, /AWS 1\/2 · Microsoft 365 1\/1 passing/);
  assert.equal(ready[0].context, "2 critical · 14 open issues");
  assert.equal(ready[3].figure, "18");
  assert.equal(ready[3].unit, "/30 present");
  assert.equal(ready[3].meter, 60);
  assert.deepEqual(ready[3].pill, { text: "2 GAPS", tone: "bad" });
  assert.deepEqual(ready[3].notes, ["Not a legal verdict"]);
  for (const c of ready) { checkCopy(`${c.label} ${c.context} ${c.pill?.text ?? ""}`); assert.ok(c.to.startsWith("/")); }

  const starter = m.buildAreaCards({ overview: baseOverview({ assessed: false, score: null }), network: null, networkGated: true, posture: null, postureGated: true, compliance: null, grants: null, nowMs: nowB });
  assert.deepEqual(starter.map(c => c.state), ["empty", "locked", "locked", "loading"]);
  assert.equal(starter[0].context, "Not enough evidence for a score yet.");
  const firstRun = m.buildAreaCards({ overview: baseOverview({ assessed: false, score: null, grade: null, assessment: null }), network: null, networkGated: true, posture: null, postureGated: true, compliance: null, grants: null, nowMs: nowB });
  assert.equal(firstRun[0].context, "Run your first scan to get a score.");
  assert.equal(firstRun[0].badge, "NO RATING");
  assert.equal(starter[1].lockedPlan, "Scale");

  const unset = m.buildAreaCards({
    overview: baseOverview(), networkGated: false, postureGated: false, compliance: complianceB([]), grants: null, nowMs: nowB,
    network: { entitled: true, summary: { sensors_total: 0, sensors_online: 0, open_findings: 0, critical_findings: 0 }, sensors: [], recent_runs: [] },
    posture: postureB([], []),
  });
  assert.deepEqual(unset.map(c => c.state), ["ready", "empty", "empty", "ready"]);

  const allGaps = m.buildAreaCards({ overview: baseOverview(), network: null, networkGated: true, posture: null, postureGated: true, grants: null, nowMs: nowB,
    compliance: complianceB([], { with_evidence: 12, present: 0, gap: 12, awaiting_input: 0, not_assessed: 0, applicable: 12 }) });
  assert.equal(allGaps[3].figure, "0");
  assert.equal(allGaps[3].meter, 0);
  assert.deepEqual(allGaps[3].pill, { text: "12 GAPS", tone: "bad" });
  const clean = m.buildAreaCards({ overview: baseOverview(), network: null, networkGated: true, posture: null, postureGated: true, grants: null, nowMs: nowB,
    compliance: complianceB([], { with_evidence: 12, present: 12, gap: 0, awaiting_input: 0, not_assessed: 0, applicable: 12 }) });
  assert.deepEqual(clean[3].pill, { text: "NO GAPS RECORDED", tone: "ok" });

  const failed = m.buildAreaCards({ overview: baseOverview(), network: null, networkGated: false, posture: null, postureGated: false, compliance: null, grants: null, nowMs: nowB, settled: true });
  assert.deepEqual(failed.slice(1).map(c => [c.state, c.context]), [["unavailable", "Couldn't load right now"], ["unavailable", "Couldn't load right now"], ["unavailable", "Couldn't load right now"]]);

  const noRuns = m.buildAreaCards({ overview: baseOverview(), networkGated: false, posture: null, postureGated: true, compliance: null, grants: null, nowMs: nowB,
    network: { entitled: true, summary: { sensors_total: 1, sensors_online: 1, open_findings: 0, critical_findings: 0 }, sensors: [], recent_runs: [] } });
  assert.equal(noRuns[1].context, "1 of 1 sensor online · no completed run yet");

  const summaryOnly = m.buildAreaCards({
    overview: baseOverview(), network: null, networkGated: true, postureGated: false, compliance: null, grants: null, nowMs: nowB,
    posture: { connections: [{ id: "c1", provider: "aws", status: "active", last_collected_at: "2026-12-14T11:00:00Z" }], checks: [],
      summary: { pass: 41, fail: 4, not_evaluated: 0, not_applicable: 0, total: 45, active_connections: 1 } },
  });
  assert.equal(summaryOnly[2].figure, "4");
  assert.equal(summaryOnly[2].context, "41 of 45 checks passing · 1h ago");
  const quiet = m.buildActivity({ scans: [], network: null, posture: { connections: [{ id: "c9", provider: "microsoft_365", last_collected_at: "2026-12-14T11:00:00Z" }], checks: [], summary: {} } });
  assert.equal(quiet[0].detail, "No checks evaluated yet");
});

test("next step key changes when the step's content changes", () => {
  const a = { mode: "priority", eyebrow: "NEXT STEP · PRIORITY ACTION", title: "Fix 2 critical external issues", detail: "" };
  const b = { ...a, title: "Fix 3 critical external issues" };
  assert.equal(m.nextStepKey(a), m.nextStepKey({ ...a, detail: "changed wording" }));
  assert.notEqual(m.nextStepKey(a), m.nextStepKey(b));
  assert.ok(!m.nextStepKey(a).includes("critical"), "the stored key is a digest, not the step text");
  assert.equal(m.relativeAgeInline("2026-12-14T10:00:00Z", nowB), "2h ago");
  assert.equal(m.relativeAgeInline("2026-11-03T10:00:00Z", nowB), m.formatRelativeAge("2026-11-03T10:00:00Z", nowB), "older dates keep their capitals");
});

console.log(`${passed} overview model tests passed`);
