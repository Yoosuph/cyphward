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

console.log(`${passed} overview model tests passed`);
