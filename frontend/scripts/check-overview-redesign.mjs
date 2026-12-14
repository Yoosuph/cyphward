// Headless Chromium regression for the redesigned Overview page across Scale, Starter (403), Admin role,
// slow secondary resilience, Desktop (1440), Tablet (768), and Mobile (390, 320) in Light and Dark themes.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { startHarness, settle, audit } from "./lib/ui-refine-harness.mjs";
import { overview as complianceOverview } from "./lib/compliance-fixtures.mjs";

const shotsDir = process.env.CYPHWARD_OVERVIEW_SHOTS_DIR || "";
if (shotsDir) await mkdir(shotsDir, { recursive: true });

const h = await startHarness();
const problems = [];
const checkAudit = (label, r) => {
  for (const key of ["small", "unlabelled", "nameless", "skips", "noRing", "lowContrast", "bannedHits", "landmarks", "pageErrors"]) {
    if (r[key]?.length) problems.push(`${label}: ${key} ${JSON.stringify(r[key].slice(0, 6))}`);
  }
  if (r.overflow > 0) problems.push(`${label}: horizontal overflow ${r.overflow}px`);
  if (r.h1 !== 1) problems.push(`${label}: ${r.h1} h1 headings (want 1)`);
};

const checkCardInternalOverflow = async (page, label) => {
  const leaks = await page.evaluate(() => {
    const out = [];
    for (const card of document.querySelectorAll(".ov-area, .ov-panel")) {
      const cr = card.getBoundingClientRect();
      for (const el of card.querySelectorAll("span, p, h2, h3, a, button, svg")) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (r.right > cr.right + 2 || r.left < cr.left - 2) {
          out.push(`${el.tagName}:${(el.textContent || "").trim().slice(0, 24)} (${Math.round(r.right - cr.right)}px)`);
        }
      }
    }
    return out;
  });
  if (leaks.length) problems.push(`${label}: internal card overflow ${JSON.stringify(leaks.slice(0, 5))}`);
};

const checkOverviewTouchTargets = async (page, label) => {
  const small = await page.evaluate(() => {
    const out = [];
    const main = document.querySelector("main#main");
    if (!main) return out;
    for (const el of main.querySelectorAll("a, button")) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.width < 43.5 || r.height < 43.5) {
        out.push(`${el.tagName.toLowerCase()}:${(el.textContent || el.getAttribute("aria-label") || "").trim().slice(0, 24)} ${Math.round(r.width)}x${Math.round(r.height)}`);
      }
    }
    return out;
  });
  if (small.length) problems.push(`${label}: small overview targets ${JSON.stringify(small.slice(0, 6))}`);
};

const now = Date.now();
const hoursAgo = (hrs) => new Date(now - hrs * 3600_000).toISOString();
const daysFromNow = (days) => new Date(now + days * 86_400_000).toISOString();

const scaleOverview = {
  organization: { id: "c1-org", name: "InnovaTech Ltd", slug: "innovatech", plan: "scale", domains_count: 3, verified_domains_count: 3 },
  score: 72.0,
  max_score: 100,
  grade: "B",
  posture_label: "Fair",
  status_color: "warn",
  assessed: true,
  model: "cyphward-risk-v3",
  scope: "organization",
  scope_label: "Within declared scope",
  domain_coverage_line: "innovatech.ng: complete · api.innovatech.ng: complete · portal.innovatech.ng: complete",
  risk_points: 84,
  trend: 3.0,
  trend_baseline_at: hoursAgo(168),
  assessment: { scan_id: "s1", status: "completed", completed_at: hoursAgo(20), coverage: { version: 2, state: "complete", evaluated_checks: 8 } },
  counts: { total_assets: 47, total_findings: 14, critical: 2, high: 4, medium: 5, low: 3, info: 0 },
  subscores: [
    { name: "Network & DNS", score: 78, max: 100, pct: 78, status: "Healthy" },
    { name: "Web & Apps", score: 64, max: 100, pct: 64, status: "Fair" },
    { name: "Encryption", score: 91, max: 100, pct: 91, status: "Strong" },
    { name: "Exposure", score: 55, max: 100, pct: 55, status: "Needs attention" },
  ],
  factors: [
    { label: "Missing DMARC policy on innovatech.ng", impact: "60 risk pts", type: "negative", severity: "critical", finding_id: "f1" },
    { label: "Exposed admin port on staging host", impact: "-10", type: "negative" },
    { label: "TLS 1.3 & HSTS active on primary domain", impact: "+8", type: "positive" },
  ],
  recent_scans: [
    { id: "s1", domain: "innovatech.ng", status: "completed", score: 72, stage_progress: { scoring: { status: "completed", scope: "organization" } }, created_at: hoursAgo(20) },
    {
      id: "s2",
      domain: "api.innovatech.ng",
      status: "running",
      score: null,
      current_stage: "security_checks",
      stage_progress: {
        discovery: { status: "completed" },
        dns: { status: "completed" },
        http: { status: "completed" },
        ports: { status: "completed" },
        tls: { status: "completed" },
        security_checks: { status: "running" },
      },
      created_at: hoursAgo(1),
    },
    { id: "s3", domain: "portal.innovatech.ng", status: "completed", score: 84, stage_progress: { scoring: { status: "completed", scope: "organization" } }, created_at: hoursAgo(72) },
  ],
};

const scaleNetwork = {
  entitled: true,
  max_sensors: 2,
  active_sensor_count: 2,
  summary: {
    sensors_total: 2,
    sensors_online: 2,
    sensors_pending: 0,
    sensors_paused: 0,
    open_findings: 1,
    critical_findings: 0,
    high_findings: 1,
    medium_findings: 0,
    low_findings: 0,
    info_findings: 0,
    accepted_findings: 0,
    resolved_findings: 3,
    total_runs: 6,
  },
  sensors: [],
  recent_runs: [
    {
      id: "nr1",
      org_id: "c1-org",
      sensor_id: "ns1",
      trigger_mode: "dashboard_queued",
      status: "completed",
      requested_cidrs: ["192.168.1.0/24"],
      requested_ports: [],
      effective_ports: [22, 80, 443, 445],
      effective_cidrs: ["192.168.1.0/24"],
      excluded_cidrs: [],
      hosts_targeted: 254,
      hosts_discovered: 18,
      open_ports_count: 34,
      truncated: false,
      total_findings_before_truncation: 1,
      findings_summary: { critical: 0, high: 1, medium: 0, low: 0, info: 0, total: 1 },
      requested_at: hoursAgo(3),
      completed_at: hoursAgo(2),
    },
  ],
  checks_catalog: [],
  downloads: { version: "0.3.2", tag: "sensor-v0.3.2", release_url: "", checksums_url: "", api_url: "", binaries: [] },
};

const scalePosture = {
  connections: [
    { id: "pc1", org_id: "c1-org", provider: "aws", display_name: "AWS Prod", status: "active", last_collected_at: hoursAgo(0.65), last_tested_at: hoursAgo(0.65) },
    { id: "pc2", org_id: "c1-org", provider: "microsoft_365", display_name: "M365 Tenant", status: "active", last_collected_at: hoursAgo(1.2), last_tested_at: hoursAgo(1.2) },
  ],
  summary: { pass: 41, fail: 4, not_evaluated: 0, not_applicable: 2, total: 47, active_connections: 2 },
  checks: [
    { id: "ck1", connection_id: "pc1", provider: "aws", check_key: "s3_public", title: "S3 bucket allows public read", severity: "high", status: "fail", resources_failing: 2 },
    { id: "ck2", connection_id: "pc1", provider: "aws", check_key: "root_mfa", title: "Root account MFA", severity: "critical", status: "pass", resources_failing: 0 },
  ],
};

const internalFindings = {
  findings: [{ id: "nf1", title: "SMB signing disabled", severity: "high", status: "open", host_ip: "192.168.1.20", port: 445 }],
  total: 1,
  counts: { critical: 0, high: 1, medium: 0, low: 0, info: 0 },
};

const activeGrants = {
  grants: [
    {
      id: "g1",
      reviewer_email: "audit@dpco.ng",
      firm_name: "Lagos DPCO Partners",
      purpose: "Q4 NDPA readiness review",
      status: "active",
      granted_at: hoursAgo(120),
      granted_by_name: "Yusuf",
      expires_at: daysFromNow(12),
      days_left: 12,
      revoked_at: null,
    },
  ],
  activity: [],
  audit: [],
  note: "",
  limits: { min_days: 1, default_days: 30, max_days: 90, purpose_max: 200 },
  can_grant: true,
};

try {
  // 1. Scale plan: full 3-pillar workspace in Light + Dark across Desktop (1440), Tablet (768), Mobile (390), and Small Mobile (320).
  h.state.route = (p) => {
    if (p.endsWith("/auth/bootstrap")) {
      return [200, {
        user: { id: "u1", email: "yusuf@innovatech.ng", full_name: "Yusuf Lawan" },
        email_verified: true,
        memberships: [{ org: scaleOverview.organization, role: "owner", domains: [{ id: "d1", org_id: "c1-org", domain: "innovatech.ng", verification_status: "verified", created_at: hoursAgo(400) }] }],
      }];
    }
    if (p.endsWith("/api/v1/overview")) return [200, scaleOverview];
    if (p.endsWith("/compliance/overview")) return [200, complianceOverview("scale")];
    if (p.endsWith("/compliance/reviewer-grants")) return [200, activeGrants];
    if (p.endsWith("/network-scanner/overview")) return [200, scaleNetwork];
    if (p.includes("/network-scanner/findings")) return [200, internalFindings];
    if (p.endsWith("/posture/overview")) return [200, scalePosture];
    return undefined;
  };

  for (const theme of ["light", "dark"]) {
    const { page, errors, close } = await h.newPage({ theme, signedIn: true });
    for (const [label, width, height] of [["1440", 1440, 900], ["768", 768, 900], ["390", 390, 844], ["320", 320, 720]]) {
      await page.setViewport({ width, height, isMobile: width < 900, hasTouch: width < 900 });
      await page.goto(`${h.origin}/overview`, { waitUntil: "domcontentloaded" });
      await settle(page, 700);
      const text = await page.evaluate(() => document.body.innerText);
      assert.ok(text.includes("InnovaTech Ltd"), `Scale ${theme} ${label}: shows org name`);
      assert.ok(text.includes("Fix 2 critical external issues"), `Scale ${theme} ${label}: shows priority next step`);
      assert.equal(await page.$$eval(".ov-area", els => els.length), 4, `Scale ${theme} ${label}: four equal area cards`);
      const widths = await page.$$eval(".ov-area", els => els.map(e => Math.round(e.getBoundingClientRect().width)));
      assert.ok(Math.max(...widths) - Math.min(...widths) <= 2, `Scale ${theme} ${label}: area cards share one width ${widths}`);
      assert.ok(text.includes("72") && text.includes("2 critical · 14 open issues"), `Scale ${theme} ${label}: external card`);
      const extLink = await page.$eval(".ov-area .ov-area-body", el => ({ labelledby: el.getAttribute("aria-labelledby"), text: el.textContent }));
      assert.ok(!extLink.labelledby && extLink.text.includes("72.0") && extLink.text.includes("B RATING"), `Scale ${theme} ${label}: card link reads its figures`);
      assert.ok(!text.includes("Network & DNS"), `Scale ${theme} ${label}: score areas moved off the Overview`);
      assert.ok(text.includes("DPCO reviewer access · ends in 12 days"), `Scale ${theme} ${label}: shows DPCO reviewer countdown`);
      assert.ok(text.includes("2 of 2 sensors online"), `Scale ${theme} ${label}: internal card`);
      assert.ok(text.includes("NEEDS FIXING"), `Scale ${theme} ${label}: cloud card`);
      const attention = await page.$eval(".ov-attention", el => el.innerText);
      assert.ok(attention.includes("S3 bucket allows public read") && attention.includes("SMB signing disabled") && attention.includes("Missing DMARC policy"),
        `Scale ${theme} ${label}: needs attention mixes cloud, internal and external`);
      const activity = await page.$eval(".ov-activity", el => el.innerText);
      assert.ok(activity.includes("api.innovatech.ng") && activity.includes("AWS checks collected"), `Scale ${theme} ${label}: activity spans areas`);

      if (shotsDir && (label === "1440" || label === "390")) {
        await page.screenshot({
          path: path.join(shotsDir, `overview-${theme}-${label}.png`),
          fullPage: true,
        });
      }
      await checkCardInternalOverflow(page, `scale ${theme} ${label}`);
      if (width <= 900) await checkOverviewTouchTargets(page, `scale ${theme} ${label}`);
      const r = await audit(page, { mobile: width < 768, tabStops: theme === "light" && label === "1440" ? 30 : 0 });
      checkAudit(`scale ${theme} ${label}`, { ...r, pageErrors: errors.splice(0) });
    }
    await close();
  }

  let starterCalledFindings = false;
  // 2. Starter / lapsed subscription: backend returns 403 for network-scanner, posture, and reviewer-grants.
  h.state.route = (p) => {
    if (p.endsWith("/auth/bootstrap")) {
      return [200, {
        user: { id: "u1", email: "starter@example.test", full_name: "Starter Owner" },
        email_verified: true,
        memberships: [{ org: { ...scaleOverview.organization, name: "Starter Co", plan: "starter", verified_domains_count: 0 }, role: "owner", domains: [] }],
      }];
    }
    if (p.endsWith("/api/v1/overview")) {
      return [200, { ...scaleOverview, organization: { ...scaleOverview.organization, name: "Starter Co", plan: "starter", domains_count: 1, verified_domains_count: 0 } }];
    }
    if (p.endsWith("/compliance/overview")) return [200, complianceOverview("starter")];
    if (p.endsWith("/network-scanner/overview")) return [403, { detail: "Scale plan required" }];
    if (p.endsWith("/posture/overview")) return [403, { detail: "Scale plan required" }];
    if (p.endsWith("/compliance/reviewer-grants")) return [403, { detail: "Growth plan required" }];
    if (p.includes("/network-scanner/findings")) { starterCalledFindings = true; return [403, { detail: "Scale plan required" }]; }
    return undefined;
  };
  {
    const { page, errors, close } = await h.newPage({ theme: "light", signedIn: true });
    for (const [label, width, height] of [["1440", 1440, 900], ["320", 320, 720]]) {
      await page.setViewport({ width, height, isMobile: width < 900, hasTouch: width < 900 });
      await page.goto(`${h.origin}/overview`, { waitUntil: "domcontentloaded" });
      await settle(page, 600);
      const text = await page.evaluate(() => document.body.innerText);
      assert.equal(await page.$$eval(".ov-area--locked", els => els.length), 2, `Starter ${label}: internal and cloud cards locked`);
      assert.ok(text.includes("On Scale"), `Starter ${label}: locked cards name the plan`);
      assert.equal(starterCalledFindings, false, `Starter ${label}: never asks for internal findings`);
      if (label === "1440") {
        await page.click('a[href="/findings"]');
        await settle(page, 400);
        await page.evaluate(() => {
          window.__sawLoadingCard = false;
          new MutationObserver(() => {
            if (document.querySelector(".ov-area--loading")) window.__sawLoadingCard = true;
          }).observe(document.body, { childList: true, subtree: true, attributes: true });
        });
        await page.click('a[href="/overview"]');
        await page.waitForSelector(".ov-area", { timeout: 1500 });
        await settle(page, 600);
        assert.equal(await page.evaluate(() => window.__sawLoadingCard), false, "Starter revisit shows locked cards at once, never Loading");
        assert.equal(await page.$$eval(".ov-area--locked", els => els.length), 2, "Starter revisit keeps cards locked");
      }
      await checkCardInternalOverflow(page, `starter light ${label}`);
      if (width <= 900) await checkOverviewTouchTargets(page, `starter light ${label}`);
      const r = await audit(page, { mobile: width < 768, tabStops: 0 });
      checkAudit(`starter light ${label}`, { ...r, pageErrors: errors.splice(0) });
    }
    await close();
  }

  // 3. Non-owner Admin: must NOT call /compliance/reviewer-grants or show broken "Invite reviewer" CTA.
  let adminCalledGrants = false;
  h.state.route = (p) => {
    if (p.endsWith("/auth/bootstrap")) {
      return [200, {
        user: { id: "u2", email: "admin@innovatech.ng", full_name: "Ada Admin" },
        email_verified: true,
        memberships: [{ org: scaleOverview.organization, role: "admin", domains: [{ id: "d1", org_id: "c1-org", domain: "innovatech.ng", verification_status: "verified", created_at: hoursAgo(400) }] }],
      }];
    }
    if (p.endsWith("/api/v1/overview")) return [200, scaleOverview];
    if (p.endsWith("/compliance/overview")) return [200, complianceOverview("scale")];
    if (p.endsWith("/compliance/reviewer-grants")) {
      adminCalledGrants = true;
      return [403, { detail: "Owner only" }];
    }
    if (p.endsWith("/network-scanner/overview")) return [200, scaleNetwork];
    if (p.endsWith("/posture/overview")) return [200, scalePosture];
    return undefined;
  };
  {
    const { page, errors, close } = await h.newPage({ theme: "light", signedIn: true });
    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(`${h.origin}/overview`, { waitUntil: "domcontentloaded" });
    await settle(page, 600);
    const text = await page.evaluate(() => document.body.innerText);
    assert.equal(adminCalledGrants, false, "Non-owner admin does not request /compliance/reviewer-grants");
    assert.ok(!text.includes("Invite reviewer"), "Non-owner admin does not see owner-only reviewer link");
    assert.ok(!text.includes("No active DPCO reviewer access"), "Non-owner admin does not see false reviewer state");
    assert.deepEqual(errors, [], "No page errors for non-owner admin");
    await close();
  }

  // 4. Slow secondary resilience: a slow secondary endpoint (2s) must not hold Overview behind skeleton.
  h.state.route = async (p) => {
    if (p.endsWith("/auth/bootstrap")) {
      return [200, {
        user: { id: "u1", email: "yusuf@innovatech.ng", full_name: "Yusuf Lawan" },
        email_verified: true,
        memberships: [{ org: scaleOverview.organization, role: "owner", domains: [{ id: "d1", org_id: "c1-org", domain: "innovatech.ng", verification_status: "verified", created_at: hoursAgo(400) }] }],
      }];
    }
    if (p.endsWith("/api/v1/overview")) return [200, scaleOverview];
    if (p.endsWith("/compliance/overview")) {
      await new Promise((r) => setTimeout(r, 2000));
      return [200, complianceOverview("scale")];
    }
    if (p.endsWith("/compliance/reviewer-grants")) return [200, activeGrants];
    if (p.endsWith("/network-scanner/overview")) return [200, scaleNetwork];
    if (p.endsWith("/posture/overview")) return [200, scalePosture];
    return undefined;
  };
  {
    const { page, errors, close } = await h.newPage({ theme: "light", signedIn: true });
    await page.setViewport({ width: 1440, height: 900 });
    const t0 = Date.now();
    await page.goto(`${h.origin}/overview`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".ov-area", { timeout: 1400 });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1500, `Primary Overview rendered in ${elapsed}ms without waiting 2s for slow secondary`);
    assert.deepEqual(errors, [], "No page errors during slow secondary load");
    await close();
  }

  // 5. Subscription-upgraded org (organizations.plan='growth' while compliance.plan='scale'):
  // unlocks Internal & Cloud telemetry cleanly without refetch-looping or wiping state.
  let upgradeNetCalls = 0;
  h.state.route = (p) => {
    if (p.endsWith("/auth/bootstrap")) {
      return [200, {
        user: { id: "u1", email: "yusuf@innovatech.ng", full_name: "Yusuf Lawan" },
        email_verified: true,
        memberships: [{ org: { ...scaleOverview.organization, plan: "growth" }, role: "owner", domains: [{ id: "d1", org_id: "c1-org", domain: "innovatech.ng", verification_status: "verified", created_at: hoursAgo(400) }] }],
      }];
    }
    if (p.endsWith("/api/v1/overview")) return [200, { ...scaleOverview, organization: { ...scaleOverview.organization, plan: "growth" } }];
    if (p.endsWith("/compliance/overview")) return [200, complianceOverview("scale")];
    if (p.endsWith("/compliance/reviewer-grants")) return [200, activeGrants];
    if (p.endsWith("/network-scanner/overview")) {
      upgradeNetCalls += 1;
      return [200, scaleNetwork];
    }
    if (p.endsWith("/posture/overview")) return [200, scalePosture];
    return undefined;
  };
  {
    const { page, errors, close } = await h.newPage({ theme: "light", signedIn: true });
    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(`${h.origin}/overview`, { waitUntil: "domcontentloaded" });
    await settle(page, 700);
    const text = await page.evaluate(() => document.body.innerText);
    assert.ok(text.includes("2 of 2 sensors online") && text.includes("NEEDS FIXING"), "Subscription-upgraded Scale org unlocks Internal & Cloud");
    assert.equal(upgradeNetCalls, 1, "Subscription-upgraded Scale org does not refetch-loop");
    assert.deepEqual(errors, [], "No page errors on plan-mismatch upgrade");
    await close();
  }

  // 6. Dismissable next step, and a cached revisit renders with no skeleton and no fade.
  h.state.route = (p) => {
    if (p.endsWith("/auth/bootstrap")) {
      return [200, {
        user: { id: "u1", email: "yusuf@innovatech.ng", full_name: "Yusuf Lawan" },
        email_verified: true,
        memberships: [{ org: scaleOverview.organization, role: "owner", domains: [{ id: "d1", org_id: "c1-org", domain: "innovatech.ng", verification_status: "verified", created_at: hoursAgo(400) }] }],
      }];
    }
    if (p.endsWith("/api/v1/overview")) return [200, scaleOverview];
    if (p.endsWith("/compliance/overview")) return [200, complianceOverview("scale")];
    if (p.endsWith("/compliance/reviewer-grants")) return [200, activeGrants];
    if (p.endsWith("/network-scanner/overview")) return [200, scaleNetwork];
    if (p.includes("/network-scanner/findings")) return [200, internalFindings];
    if (p.endsWith("/posture/overview")) return [200, scalePosture];
    return undefined;
  };
  {
    const { page, errors, close } = await h.newPage({ theme: "light", signedIn: true });
    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(`${h.origin}/overview`, { waitUntil: "domcontentloaded" });
    await settle(page, 700);
    assert.ok(await page.$(".ov-next-strip"), "Next step shows before dismissal");
    await page.click('button[aria-label="Dismiss next step"]');
    await settle(page, 200);
    assert.equal(await page.$(".ov-next-strip"), null, "Dismissed next step hides");

    // Leave and come back inside the app: the cached copy paints at once.
    await page.click('a[href="/findings"]');
    await settle(page, 500);
    await page.evaluate(() => {
      window.__sawSkeleton = false;
      new MutationObserver(() => {
        if (document.querySelector("main .skeleton, main [aria-busy='true'] .skeleton")) window.__sawSkeleton = true;
      }).observe(document.body, { childList: true, subtree: true });
    });
    await page.click('a[href="/overview"]');
    await page.waitForSelector(".ov-area", { timeout: 1500 });
    const firstPaint = await page.evaluate(() => ({
      skeleton: window.__sawSkeleton ? 1 : 0,
      areas: document.querySelectorAll(".ov-area").length,
      fading: Boolean(document.querySelector(".ov-page.content-fade-in")),
    }));
    assert.deepEqual(firstPaint, { skeleton: 0, areas: 4, fading: false }, "Cached revisit paints with no skeleton and no fade");
    assert.equal(await page.$(".ov-next-strip"), null, "Dismissed next step stays hidden on revisit");

    await page.reload({ waitUntil: "domcontentloaded" });
    await settle(page, 700);
    assert.equal(await page.$(".ov-next-strip"), null, "Dismissed next step stays hidden after reload");
    assert.deepEqual(errors, [], "No page errors in dismissal and revisit");
    await close();
  }

  assert.equal(problems.length, 0, `Overview redesign audit problems:\n${problems.join("\n")}`);
  console.log("PASS: redesigned Overview audited across Scale/Starter(403)/Admin/SlowSecondary, Light/Dark, and 1440/768/390/320 viewports");
} finally {
  h.state.route = null;
  await h.close();
}
