// Reviewer experience against a stubbed API: the public accept page (/reviews/accept), the onboarding skip for a
// reviewer without an organisation, the client switcher, the details step, progress, filters, the split view at 1440,
// one requirement per screen with Previous/Next and a sticky action bar at 390 and 320, keyboard navigation (j/k and
// arrows, never while typing), the combined save (one request, request key kept for a retry), and the owner's grant
// cards (type in the form, firm and licence as given, statuses, days left, progress, resend, ended grants below).
// No verdict language, no sideways scroll. SCREENSHOTS=1 writes the documentation screenshots.
import assert from "node:assert/strict";
import { mkdirSync, statSync } from "node:fs";
import { createServer } from "vite";
import puppeteer from "puppeteer-core";
import { fileURLToPath } from "node:url";

const frontend = fileURLToPath(new URL("..", import.meta.url));
process.chdir(frontend);
const SHOTS = process.env.SCREENSHOTS === "1" ? fileURLToPath(new URL("../../docs/reviewer-experience-2026-11-08/", import.meta.url)) : null;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const BANNED = ["compliant", "certified", "certification", "satisfies", "satisfied", "passes audit", "pass the audit", "compliance score", "fully meets",
  "meets the requirement", "is met", "partial compliance", "fully compliant", "is compliant", "satisfy ndpa", "adequate", "adequacy", "guarantee",
  "approved", "verified"];
const DISCLAIMER = "Readiness evidence, not legal advice or a compliance determination. Filing of Compliance Audit Returns for UHL/EHL organisations must go through a licensed DPCO.";
const NOTE = "A practitioner review is the practitioner's own note about a clause reference or a requirement. It does not change any status and is not a statement about the organisation's obligations.";
const AS_GIVEN = "As provided by the reviewer. Not checked by Cyphward.";
const G1 = "6f1d2c3b-1111-4a2b-9c3d-000000000001";
const G2 = "6f1d2c3b-2222-4a2b-9c3d-000000000002";
const GONE = "6f1d2c3b-9999-4a2b-9c3d-000000000009";

const reviewerUser = { id: "rx-reviewer", email: "ada@practice.test", full_name: "Dr Ada Reviewer" };
const owner = { id: "rx-owner", email: "owner@example.test", full_name: "Olu Owner" };
const orgA = { id: "org-a", name: "Acme Traders", slug: "acme", plan: "growth" };
const orgB = { id: "org-b", name: "Bello Foods", slug: "bello", plan: "growth" };
const domain = { id: "d1", org_id: orgA.id, domain: "acme.ng", verification_status: "verified", created_at: "2026-10-01T00:00:00Z" };
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();

const req = (key, title, group, extra = {}) => ({
  key, group, title, summary: `${title}: what Cyphward looks for.`, clause: `NDPA 2023 s.${key.length}`, clause_verified: false,
  clause_label: `NDPA 2023 s.${key.length} · reference pending review`, clause_review: null, practitioner_review: null,
  evidence_type_labels: ["Customer attested"], checks_performed: null, not_checked: null, freshness_days: 365, remediation_hint: "Write it down.",
  status: "present", status_label: "Evidence present", reason: "x", reason_text: "Your answer is current.", source: "customer_attested", source_label: "Customer attested",
  domains: [{ domain: "Domain 1", domain_id: "1", status: "present", status_label: "Evidence present", source: "externally_observed", source_label: "Externally observed",
    reason: "x", reason_text: "Seen on the site.", observed_at: "2026-11-01T10:00:00Z", expires_at: null }],
  findings: [], informational_findings: [], open_finding_count: 2,
  answers: [{ question_key: "lawful_basis.documented", status: "present", reason: "x", reason_text: "x", answered: true, owner_name: "Ada Obi",
    expires_at: "2027-10-16T00:00:00Z", value: "yes", date: null }], ...extra,
});

const server = await createServer({ root: frontend, server: { host: "127.0.0.1", port: 0 } });
let browser;
try {
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await puppeteer.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/chromium", headless: true, args: ["--no-sandbox"] });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));

  // ── Stub state ──
  let me = reviewerUser;
  let signedIn = true;
  let verified = true;
  let memberships = [];
  let myGrants = [];
  let detailsRequired = true;
  let reviewed = new Set();
  let reqs = {};
  let ownerGrants = [];
  let consoleGrants = [];
  let failNextRecord = false;
  const writes = [];
  const reset = () => {
    reviewed = new Set();
    detailsRequired = true;
    consoleGrants = [
      { id: G1, org_id: orgA.id, org_name: orgA.name, reviewer_email: "ada@practice.test", reviewer_type: "dpco_practitioner",
        reviewer_type_label: "DPCO practitioner", firm_name: "Adeyemi & Co. Data Protection", licence_number: "NDPC/DPCO/2024-117",
        details_provided_at: inDays(-2), grant_status: "active", granted_at: inDays(-5), expires_at: inDays(25), revoked_at: null,
        check_state: "not_checked", check_label: "Not checked", licence_check_at: null, licence_check_by: null,
        licence_check_note: null, licence_check_withdrawn_at: null, customer_label: AS_GIVEN },
      { id: G2, org_id: orgB.id, org_name: orgB.name, reviewer_email: "dpo@lagos.test", reviewer_type: "outsourced_dpo",
        reviewer_type_label: "Outsourced DPO", firm_name: "Lagos Privacy Partners", licence_number: null,
        details_provided_at: inDays(-1), grant_status: "active", granted_at: inDays(-3), expires_at: inDays(27), revoked_at: null,
        check_state: "not_applicable", check_label: "No licence number asked", licence_check_at: null, licence_check_by: null,
        licence_check_note: null, licence_check_withdrawn_at: null, customer_label: AS_GIVEN },
    ];
    reqs = {
      [orgA.id]: [req("ndpa.s25.lawful_basis", "Lawful basis documented", "lawful"), req("ndpa.s26.consent_records", "Consent records kept", "lawful",
        { practitioner_review: { outcome: "reviewed_with_comments", outcome_label: "Reviewed, with comments", reviewer_name: "Dr Old", reviewed_at: "2026-10-01T00:00:00Z",
          comment: "Read the consent log", label: "Practitioner review recorded by Dr Old (old.test), a reviewer named by this organisation, on 2026-10-01" } }),
        req("ndpa.s39.encryption", "Encryption in transit", "security", { clause_verified: true, clause_label: "NDPA 2023 s.39" }),
        req("gaid.dpo.designated_officer", "DPO designated", "dpo", { status: "gap", status_label: "Gap" })],
      [orgB.id]: [req("ndpa.s25.lawful_basis", "Lawful basis documented", "lawful")],
    };
    writes.length = 0;
    failNextRecord = false;
  };
  reset();
  const overview = (orgId) => {
    const rows = reqs[orgId];
    const groups = [...new Set(rows.map((r) => r.group))].map((g) => ({ key: g, title: { lawful: "Lawful basis", security: "Security", dpo: "DPO" }[g], locked: false,
      counts: {}, requirement_count: rows.filter((r) => r.group === g).length, requirements: rows.filter((r) => r.group === g) }));
    return { disclaimer: DISCLAIMER, note: "n", register: { version: "v1", title: "Register", references_pending_review: 2 },
      readiness: { with_evidence: 1, present: 1, gap: 0, awaiting_input: 0, not_assessed: 0, applicable: rows.length }, groups, domain_count: 1,
      organisation: { id: orgId, name: orgId === orgA.id ? orgA.name : orgB.name },
      grant: { id: orgId === orgA.id ? G1 : G2, purpose: "Annual readiness review", expires_at: inDays(20), reviewer_type: "dpco_practitioner",
        reviewer_type_label: "DPCO practitioner", licence_number_asked: true, details_required: detailsRequired,
        details: detailsRequired ? null : { firm_name: "Adeyemi & Co. Data Protection", licence_number: "NDPC/DPCO/2024-117", provided_at: inDays(0), label: AS_GIVEN } },
      progress: { reviewed_keys: [...reviewed], clause_keys: [] }, reviewer_note: NOTE };
  };
  const json = (request, status, body) => void request.respond({ status, contentType: "application/json", body: JSON.stringify(body) });
  await page.setRequestInterception(true);
  const handle = (request) => {
    const url = new URL(request.url());
    if (!url.pathname.startsWith("/api/")) return url.origin === origin ? void request.continue() : void request.abort();
    const method = request.method();
    const path = url.pathname;
    const body = () => JSON.parse(request.postData() || "{}");
    if (path.startsWith("/api/v1/compliance/reviewer/invitations/")) {
      const id = path.split("/").pop();
      if (id === GONE) return json(request, 404, { detail: "This invitation is not available. It may have ended or been withdrawn." });
      return json(request, 200, { invitation: { organisation_name: orgA.name, reviewer_type: "dpco_practitioner", reviewer_type_label: "DPCO practitioner", expires_at: inDays(20) }, note: NOTE });
    }
    if (path.endsWith("/auth/bootstrap")) {
      if (!signedIn) return json(request, 401, { detail: "no" });
      return json(request, 200, { user: me, email_verified: verified, memberships });
    }
    if (path.endsWith("/compliance/reviewer/grants")) return json(request, 200, { grants: verified ? myGrants : [], note: NOTE });
    if (path.endsWith("/compliance/reviewer/overview")) return json(request, 200, overview(request.headers()["x-organization-id"]));
    if (path.endsWith("/compliance/reviewer/details") && method === "PUT") {
      writes.push({ path, body: body(), org: request.headers()["x-organization-id"] });
      detailsRequired = false;
      return json(request, 200, { changed: true, details: { firm_name: body().firm_name, licence_number: body().licence_number, provided_at: inDays(0), label: AS_GIVEN } });
    }
    if (/\/compliance\/reviewer\/requirements\/[^/]+\/record$/.test(path)) {
      const b = body();
      writes.push({ path, body: b, org: request.headers()["x-organization-id"] });
      if (failNextRecord) { failNextRecord = false; return void request.abort("failed"); }
      const key = decodeURIComponent(path.split("/").slice(-2)[0]);
      reviewed.add(key);
      const r = reqs[request.headers()["x-organization-id"]].find((x) => x.key === key);
      r.practitioner_review = { outcome: b.outcome, outcome_label: b.outcome === "reviewed" ? "Reviewed" : "Reviewed, with comments", reviewer_name: "Dr Ada Reviewer",
        reviewed_at: inDays(0), comment: b.comment, label: "Practitioner review recorded by Dr Ada Reviewer (practice.test), a reviewer named by this organisation, on 2026-11-08" };
      if (b.clause) {
        r.clause_review = { verified: b.clause.verified, reviewer_name: "Dr Ada Reviewer", at: inDays(0), note: null, label: "reference reviewed by Dr Ada Reviewer (practice.test), a reviewer named by this organisation, 2026-11-08" };
        if (b.clause.verified) r.clause_label = `${r.clause} · ${r.clause_review.label}`;
      }
      return json(request, 201, { practitioner_review: r.practitioner_review, clause_review: r.clause_review });
    }
    if (path.endsWith("/compliance/reviewer-grants") && method === "GET") {
      return json(request, 200, { grants: ownerGrants, activity: [], audit: [], note: NOTE, can_grant: true, limits: { min_days: 1, default_days: 30, max_days: 90, purpose_max: 200 } });
    }
    if (path.endsWith("/compliance/reviewer-grants") && method === "POST") {
      const b = body();
      writes.push({ path, body: b });
      const g = card({ id: `g-new-${writes.length}`, reviewer_email: b.email, status: "pending", reviewer_type: b.reviewer_type });
      ownerGrants.unshift(g);
      return json(request, 201, { grant: g });
    }
    if (/\/compliance\/reviewer-grants\/[^/]+\/resend$/.test(path)) { writes.push({ path, body: {} }); return json(request, 202, { queued: true }); }
    if (/\/compliance\/reviewer-grants\/[^/]+\/revoke$/.test(path)) {
      writes.push({ path, body: {} });
      const g = ownerGrants.find((x) => path.includes(`/${x.id}/`));
      g.status = "revoked"; g.revoked_at = inDays(0); g.expiring_soon = false;
      return json(request, 200, { revoked: true });
    }
    if (path.endsWith("/compliance/overview")) {
      // The organisation's own view: its domain evidence carries details the reviewer projection never has.
      const own = overview(orgA.id);
      own.groups = own.groups.map((g) => ({ ...g, requirements: g.requirements.map((r) => ({ ...r, domains: [] })) }));
      return json(request, 200, { ...own, plan: "growth", domains: [] });
    }
    if (path.endsWith("/compliance/questionnaire")) return json(request, 200, { disclaimer: DISCLAIMER, version: "v", register_version: "x", display_timezone: "Africa/Lagos", answered: 0, questions: [] });
    if (path.endsWith("/domains")) return json(request, 200, [domain]);
    if (path === "/api/v1/owner/me") {
      return json(request, 200, { user_id: "po-1", email: "founder@cyphward.test", full_name: "Platform Owner", expires_at: inDays(1), idle_timeout_seconds: 1800 });
    }
    if (path === "/api/v1/owner/reviewer-grants" && method === "GET") {
      const sp = url.searchParams;
      let items = consoleGrants.slice();
      const q = (sp.get("q") || "").toLowerCase().trim();
      if (q) items = items.filter((r) => [r.reviewer_email, r.org_name, r.firm_name, r.licence_number].some((v) => (v || "").toLowerCase().includes(q)));
      if (sp.get("check")) items = items.filter((r) => r.check_state === sp.get("check"));
      if (sp.get("type")) items = items.filter((r) => (sp.get("type") === "unset" ? !r.reviewer_type : r.reviewer_type === sp.get("type")));
      if (sp.get("status")) items = items.filter((r) => r.grant_status === sp.get("status"));
      return json(request, 200, { items, total: items.length, offset: 0, limit: 50, check_states: [] });
    }
    if (/\/api\/v1\/owner\/reviewer-grants\/[^/]+\/licence-check$/.test(path) && method === "POST") {
      const b = body();
      writes.push({ path, body: b });
      const g = consoleGrants.find((x) => path.includes(`/${x.id}/`));
      g.check_state = "checked";
      g.check_label = "Checked against the NDPC published list";
      g.licence_check_at = inDays(0);
      g.licence_check_by = "founder@cyphward.test";
      g.licence_check_note = b.note;
      g.licence_check_withdrawn_at = null;
      g.customer_label = "Licence number checked by Cyphward against the NDPC published list on 2026-11-08";
      return json(request, 200, { licence_check_at: g.licence_check_at, customer_label: g.customer_label });
    }
    if (/\/api\/v1\/owner\/reviewer-grants\/[^/]+\/licence-check\/withdraw$/.test(path) && method === "POST") {
      const b = body();
      writes.push({ path, body: b });
      const g = consoleGrants.find((x) => path.includes(`/${x.id}/`));
      g.check_state = "withdrawn";
      g.check_label = "Check withdrawn";
      g.licence_check_withdrawn_at = inDays(0);
      g.customer_label = AS_GIVEN;
      return json(request, 200, { licence_check_withdrawn_at: g.licence_check_withdrawn_at, customer_label: AS_GIVEN });
    }
    if (path.includes("/notifications")) return json(request, 200, { notifications: [], unread_count: 0 });
    json(request, 200, {});
  };
  page.on("request", handle);
  const card = (extra) => ({ id: "g", reviewer_email: "x@practice.test", purpose: "Annual readiness review", status: "active", granted_at: inDays(-10), granted_by_name: "Olu Owner",
    expires_at: inDays(20), revoked_at: null, reviewer_type: "dpco_practitioner", reviewer_type_label: "DPCO practitioner", firm_name: null, licence_number: null,
    details_provided_at: null, details_label: null, days_left: 20, expiring_soon: false, progress: { reviewed: 0, clause_checks: 0 }, last_activity_at: null,
    invitation: { sent_count: 1, last_sent_at: inDays(-10) }, ...extra,
    reviewer_type_label: (extra.reviewer_type || "dpco_practitioner") === "outsourced_dpo" ? "Outsourced DPO" : "DPCO practitioner" });

  let fresh = page;
  const newPage = async (user) => {
    // A fresh tab per scenario so the session primed on load never leaks between scenarios.
    const p = await browser.newPage();
    p.on("pageerror", (e) => errors.push(e.message));
    await p.setRequestInterception(true);
    p.on("request", handle);
    await p.evaluateOnNewDocument((u, on) => {
      if (on) localStorage.setItem("cyphward-session", JSON.stringify({ access_token: "t", refresh_token: "r", user: u, _expires_at: Date.now() + 864000000 }));
      else localStorage.clear();
      localStorage.setItem(`cyphward-tour-v1:${u.id}`, "done");
      localStorage.setItem("cyphward-welcome-sent", u.id);
      localStorage.setItem("cyphward-theme", "light");
      localStorage.setItem("cyphward-cookie-consent", "accepted");
    }, user, signedIn);
    if (fresh !== page) await fresh.close();
    fresh = p;
    return p;
  };

  const text = (p) => p.evaluate(() => document.body.innerText);
  const overflow = (p) => p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  const noVerdicts = async (p, where) => {
    const lowered = (await text(p)).toLowerCase();
    for (const phrase of BANNED) assert.ok(!lowered.includes(phrase), `${where}: verdict language "${phrase}"`);
  };
  const shot = async (p, name) => {
    if (!SHOTS) return;
    const file = `${SHOTS}${name}.jpg`;
    await p.screenshot({ path: file, type: "jpeg", quality: 72, fullPage: false });
    assert.ok(statSync(file).size < 200 * 1024, `${name} screenshot under 200 KB`);
  };
  const title = (p) => p.evaluate(() => document.querySelector('[data-testid="requirement-detail"] h2')?.textContent || "");
  const setVal = (p, selector, value) => p.evaluate((sel, v) => {
    const el = document.querySelector(sel);
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, selector, value);

  for (const [name, width] of [["desktop", 1440], ["mobile", 390], ["small-mobile", 320]]) {
    // ── 1. Accept page, signed out ──
    reset();
    signedIn = false; verified = true; me = reviewerUser; memberships = []; myGrants = [];
    let p = await newPage(me);
    await p.setViewport({ width, height: 900 });
    await p.goto(`${origin}/reviews/accept?grant=${G1}`, { waitUntil: "networkidle0" });
    await p.waitForSelector('[data-testid="invitation-facts"]', { timeout: 10000 });
    let t = await text(p);
    assert.ok(t.includes("Acme Traders") && t.includes("DPCO practitioner"), `${name}: organisation and type shown`);
    assert.ok(!/@/.test(t), `${name}: no email address on the accept page`);
    assert.ok(!t.includes("Annual readiness review") && !t.includes("Lawful basis"), `${name}: no purpose and no evidence`);
    const links = await p.evaluate(() => [...document.querySelectorAll('[data-testid="invitation-actions"] a')].map((a) => a.getAttribute("href")));
    assert.deepEqual(links, [`/signup?review=${G1}`, `/login?review=${G1}`], `${name}: sign in and create account carry the invitation`);
    assert.ok(await overflow(p) <= 0, `${name}: accept page overflow`);
    await noVerdicts(p, `${name} accept`);
    if (name !== "desktop") await shot(p, `accept-page-${width}`);
    else await shot(p, "accept-page-1440");
    await p.goto(`${origin}/reviews/accept?grant=${GONE}`, { waitUntil: "networkidle0" });
    await p.waitForSelector('[data-testid="invitation-gone"]', { timeout: 10000 });
    assert.ok(!(await text(p)).includes("Acme"), `${name}: an ended invitation shows nothing about the organisation`);
    assert.equal(await p.evaluate(() => sessionStorage.getItem("cyphward-review-intent")), null, `${name}: ended invitation does not poison sessionStorage`);

    // ── 2. Onboarding skip: a new account from the accept page ──
    signedIn = true; verified = false;
    p = await newPage(me);
    await p.setViewport({ width, height: 900 });
    await p.goto(`${origin}/onboarding?review=${G1}`, { waitUntil: "networkidle0" });
    await p.waitForFunction(() => location.pathname === "/onboarding/verify-email", { timeout: 10000 });
    assert.ok(new URL(p.url()).search.includes(`review=${G1}`), `${name}: the invitation rides through email confirmation`);
    verified = true; myGrants = [];
    await p.goto(`${origin}/onboarding/create-org?review=${G1}`, { waitUntil: "networkidle0" });
    await p.waitForFunction(() => location.pathname === "/reviews", { timeout: 10000 });
    assert.ok(new URL(p.url()).search.includes(`grant=${G1}`), `${name}: lands in /reviews, not organisation set-up`);
    // A returning person with no organisation and only grants is never sent to create-organisation either.
    myGrants = [{ org_id: orgA.id, org_name: orgA.name, purpose: "Annual readiness review", expires_at: inDays(20), grant_id: G1, reviewer_type: "dpco_practitioner",
      reviewer_type_label: "DPCO practitioner", days_left: 20, details_required: true },
      { org_id: orgB.id, org_name: orgB.name, purpose: "Second look", expires_at: inDays(5), grant_id: G2, reviewer_type: "dpco_practitioner",
        reviewer_type_label: "DPCO practitioner", days_left: 5, details_required: false }];
    await p.goto(`${origin}/overview`, { waitUntil: "networkidle0" });
    await p.waitForFunction(() => location.pathname === "/reviews", { timeout: 10000 });
    // ...but can still choose to set one up.
    await p.goto(`${origin}/onboarding/create-org?new=1`, { waitUntil: "networkidle0" });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(new URL(p.url()).pathname, "/onboarding/create-org", `${name}: choosing to set up an organisation still works`);

    // ── 3. Workspace: switcher, details step, progress, filters ──
    await p.goto(`${origin}/reviews?grant=${G1}`, { waitUntil: "networkidle0" });
    await p.waitForSelector('[data-testid="client-switcher"]', { timeout: 10000 });
    const clients = await p.evaluate(() => [...document.querySelectorAll('[data-testid="client-option"]')].map((b) => b.innerText.replace(/\s+/g, " ")));
    assert.equal(clients.length, 2, `${name}: one entry per grant`);
    assert.ok(clients[0].includes("Acme Traders") && clients[0].includes("DPCO practitioner") && clients[0].includes("20 days left"), `${name}: switcher entry ${clients[0]}`);
    assert.ok(clients[1].includes("5 days left"), `${name}: days left`);
    await p.waitForSelector('[data-testid="details-form"]');
    t = await text(p);
    assert.ok(t.includes("NDPC licence number") && t.includes(AS_GIVEN), `${name}: details step explains the label`);
    await p.click('[data-testid="details-save"]');
    await p.waitForSelector('[data-testid="details-error"]');
    assert.equal(writes.length, 0, `${name}: empty details are not sent`);
    await setVal(p, "#rv-firm", "Adeyemi & Co. Data Protection");
    await setVal(p, "#rv-licence", "NDPC/DPCO/2024-117");
    await p.click('[data-testid="details-save"]');
    await p.waitForSelector('[data-testid="review-progress"]', { timeout: 5000 });
    assert.deepEqual(writes[0].body, { firm_name: "Adeyemi & Co. Data Protection", licence_number: "NDPC/DPCO/2024-117" }, `${name}: details body`);
    assert.equal(writes[0].org, orgA.id, `${name}: details for the selected client`);
    assert.equal((await p.evaluate(() => document.querySelector('[data-testid="review-progress"]').innerText)), "0 of 4 reviewed, 3 clause references pending", `${name}: progress line`);
    const filters = await p.evaluate(() => [...document.querySelectorAll('[data-testid="review-filters"] button')].map((b) => b.innerText.replace(/\s+/g, " ")));
    assert.deepEqual(filters, ["Not yet reviewed 4", "Clause reference pending 3", "Has comments 1", "All 4"], `${name}: filters with counts`);
    await p.click('[data-testid="filter-comments"]');
    await p.waitForFunction(() => document.querySelector('[data-testid="requirement-detail"] h2')?.textContent === "Consent records kept", { timeout: 5000 });
    await p.click('[data-testid="filter-all"]');
    await p.waitForFunction(() => document.querySelector('[data-testid="requirement-detail"] h2')?.textContent === "Lawful basis documented", { timeout: 5000 });

    // ── 4. Layout ──
    if (width >= 1024) {
      await p.waitForSelector('[data-testid="review-split"]');
      const boxes = await p.evaluate(() => {
        const l = document.querySelector('[data-testid="requirement-list"]').getBoundingClientRect();
        const d = document.querySelector('[data-testid="requirement-detail"]').getBoundingClientRect();
        return { listRight: l.right, detailLeft: d.left, listTop: l.top, detailTop: d.top };
      });
      assert.ok(boxes.listRight <= boxes.detailLeft && Math.abs(boxes.listTop - boxes.detailTop) < 80, `${name}: list beside the detail`);
      assert.equal(await p.$('[data-testid="sticky-bar"]'), null, `${name}: no sticky bar on desktop`);
    } else {
      await p.waitForSelector('[data-testid="review-single"]');
      assert.equal(await p.$('[data-testid="requirement-list"]'), null, `${name}: one requirement per screen`);
      const bar = await p.evaluate(() => {
        const b = document.querySelector('[data-testid="sticky-bar"]');
        const r = b.getBoundingClientRect();
        return { position: getComputedStyle(b).position, bottom: Math.round(r.bottom), h: window.innerHeight };
      });
      assert.ok(bar.position === "fixed" && Math.abs(bar.bottom - bar.h) <= 1, `${name}: sticky action bar at the bottom ${JSON.stringify(bar)}`);
      await p.click('[data-testid="next"]');
      assert.equal(await title(p), "Consent records kept", `${name}: Next`);
      await p.click('[data-testid="prev"]');
      assert.equal(await title(p), "Lawful basis documented", `${name}: Previous`);
      const heights = await p.evaluate(() => [...document.querySelectorAll('[data-testid="sticky-bar"] button')].map((b) => b.getBoundingClientRect().height));
      assert.ok(heights.every((h) => h >= 40), `${name}: touch targets in the bar ${heights}`);
    }
    assert.ok(await overflow(p) <= 0, `${name}: workspace overflow`);

    // ── 5. Keyboard ──
    await p.evaluate(() => document.activeElement?.blur());
    await p.keyboard.press("j");
    assert.equal(await title(p), "Consent records kept", `${name}: j moves down`);
    await p.keyboard.press("ArrowDown");
    assert.equal(await title(p), "Encryption in transit", `${name}: arrow moves down`);
    await p.keyboard.press("k");
    await p.keyboard.press("ArrowUp");
    assert.equal(await title(p), "Lawful basis documented", `${name}: k and arrow up`);
    await p.focus('[data-testid="comment"]');
    await p.keyboard.type("jk");
    assert.equal(await title(p), "Lawful basis documented", `${name}: typing j/k in the comment does not move`);
    assert.equal(await p.evaluate(() => document.querySelector('[data-testid="comment"]').value), "jk", `${name}: the letters went into the comment`);
    await setVal(p, '[data-testid="comment"]', "");
    // Every action is reachable by Tab: the save buttons and the radios are focusable controls.
    const reachable = await p.evaluate(() => [...document.querySelectorAll('[data-testid="action-panel"] button, [data-testid="action-panel"] input, [data-testid="action-panel"] textarea')]
      .every((el) => el.tabIndex >= 0));
    assert.ok(reachable, `${name}: panel controls are keyboard reachable`);

    // ── 6. The combined save ──
    const before = writes.length;
    await p.evaluate(() => [...document.querySelectorAll('[data-testid="action-panel"] label')].find((l) => l.textContent.trim() === "Reviewed, with comments").querySelector("input").click());
    await p.click('[data-testid="save-next"]');
    await p.waitForSelector('[data-testid="save-error"]');
    assert.equal(writes.length, before, `${name}: a comment is required before anything is sent`);
    await p.evaluate(() => [...document.querySelectorAll('[data-testid="action-panel"] label')].find((l) => l.textContent.trim() === "I reviewed this clause reference").querySelector("input").click());
    await setVal(p, '[data-testid="comment"]', "Read the clause and the guidance");
    failNextRecord = true;
    await p.click('[data-testid="save-next"]');
    await p.waitForFunction(() => /saving again will not record it twice/.test(document.querySelector('[data-testid="save-error"]')?.innerText || ""), { timeout: 5000 });
    const firstKey = writes[writes.length - 1].body.request_key;
    await p.click('[data-testid="save-next"]');
    await p.waitForFunction(() => document.querySelector('[data-testid="requirement-detail"] h2')?.textContent === "Consent records kept", { timeout: 5000 });
    const sent = writes.filter((w) => w.path.endsWith("/record"));
    assert.equal(sent.length, 2, `${name}: one request per save (one failed, one retried)`);
    assert.deepEqual({ ...sent[1].body, request_key: "k" }, { outcome: "reviewed_with_comments", comment: "Read the clause and the guidance", clause: { verified: true }, request_key: "k" }, `${name}: combined body`);
    assert.ok(/^rv-[A-Za-z0-9-]{8,}$/.test(sent[1].body.request_key) && sent[1].body.request_key === firstKey, `${name}: the retry reuses the request key`);
    await p.waitForFunction(() => document.querySelector('[data-testid="review-progress"]').innerText.startsWith("1 of 4 reviewed, 2 clause"), { timeout: 5000 });
    // A plain "Save" on a register-confirmed reference sends no clause part.
    await p.keyboard.press("j");
    assert.equal(await title(p), "Encryption in transit");
    assert.ok((await text(p)).includes("already confirmed in the register"), `${name}: no clause choice for a confirmed reference`);
    await p.click('[data-testid="save"]');
    await p.waitForFunction(() => document.querySelector('[data-testid="review-progress"]').innerText.startsWith("2 of 4"), { timeout: 5000 });
    const last = writes.filter((w) => w.path.endsWith("/record")).pop();
    assert.deepEqual({ ...last.body, request_key: "k" }, { outcome: "reviewed", comment: null, clause: null, request_key: "k" }, `${name}: save without a clause part`);
    assert.notEqual(last.body.request_key, firstKey, `${name}: a new save gets a new key`);
    await noVerdicts(p, `${name} workspace`);
    assert.ok(await overflow(p) <= 0, `${name}: overflow after saving`);
    if (width === 1440) {
      await p.evaluate(() => window.scrollTo(0, 0));
      await shot(p, "workspace-desktop-1440");
    }
    if (width === 390) await shot(p, "workspace-phone-390");
    if (width === 320) await shot(p, "workspace-phone-320");

    // Client switcher: the other organisation is named on its requests.
    await p.evaluate(() => [...document.querySelectorAll('[data-testid="client-option"]')][1].click());
    await p.waitForFunction(() => document.body.innerText.includes("Bello Foods"), { timeout: 5000 });
    assert.ok(new URL(p.url()).search.includes(`org=${orgB.id}`), `${name}: switching clients`);

    // ── 7. A member who also reviews sees the switch ──
    me = owner;
    memberships = [{ org: { ...orgA }, role: "owner", domains: [domain] }];
    myGrants = [{ org_id: orgB.id, org_name: orgB.name, purpose: "p", expires_at: inDays(5), grant_id: G2, days_left: 5 }];
    p = await newPage(me);
    await p.setViewport({ width, height: 900 });
    ownerGrants = [
      card({ id: "g-active", reviewer_email: "ada@practice.test", firm_name: "Adeyemi & Co. Data Protection", licence_number: "NDPC/DPCO/2024-117",
        details_label: AS_GIVEN, progress: { reviewed: 12, clause_checks: 5 }, last_activity_at: inDays(-1) }),
      card({ id: "g-soon", reviewer_email: "dpo@lagos.test", reviewer_type: "outsourced_dpo", firm_name: "Lagos Privacy Partners", details_label: AS_GIVEN,
        days_left: 3, expiring_soon: true, expires_at: inDays(3) }),
      card({ id: "g-pending", reviewer_email: "new@practice.test", status: "pending" }),
      card({ id: "g-old", reviewer_email: "old@practice.test", status: "expired", expires_at: inDays(-40), days_left: 0 }),
      card({ id: "g-rev", reviewer_email: "gone@practice.test", status: "revoked", revoked_at: inDays(-3), days_left: 0 }),
    ];
    await p.goto(`${origin}/comply`, { waitUntil: "networkidle0" });
    await p.waitForSelector('[data-testid="workspace-switch"]', { timeout: 10000 });
    const sw = await p.evaluate(() => document.querySelector('[data-testid="workspace-switch"]').innerText.replace(/\s+/g, " "));
    assert.ok(/MY (ORG|ORGANISATION)/.test(sw) && /(CLIENT )?REVIEWS/.test(sw), `${name}: switch shows both places (${sw})`);

    // ── 8. Owner grant cards ──
    await p.evaluate(() => [...document.querySelectorAll('[role="tab"]')].find((tab) => /reviewer access/i.test(tab.textContent)).click());
    await p.waitForSelector('[data-testid="grant-list"]', { timeout: 10000 });
    const cards = await p.evaluate(() => [...document.querySelectorAll('[data-testid="grant-list"] > li')].map((li) => li.innerText.replace(/\s+/g, " ")));
    assert.equal(cards.length, 3, `${name}: current grants listed, ended ones grouped below`);
    assert.ok(cards[0].includes("ada@practice.test") && cards[0].includes("DPCO practitioner") && cards[0].includes("Adeyemi & Co. Data Protection")
      && cards[0].includes("NDPC/DPCO/2024-117") && cards[0].includes(AS_GIVEN) && cards[0].includes("12 reviewed · 5 clause checks") && /in use/i.test(cards[0]), `${name}: active card ${cards[0]}`);
    assert.ok(/ending soon/i.test(cards[1]) && cards[1].includes("Outsourced DPO") && cards[1].includes("3 ·"), `${name}: expiring soon card`);
    assert.ok(/waiting for the reviewer/i.test(cards[2]) && /not given yet/i.test(cards[2]), `${name}: pending card`);
    assert.equal(await p.$('[data-testid="grant-list-ended"]'), null, `${name}: ended grants collapsed`);
    await p.click('[data-testid="ended-toggle"]');
    await p.waitForSelector('[data-testid="grant-list-ended"]');
    const endedText = await p.evaluate(() => document.querySelector('[data-testid="grant-list-ended"]').innerText);
    assert.ok(/expired/i.test(endedText) && /revoked/i.test(endedText) && !endedText.includes("RESEND"), `${name}: ended cards have no actions`);
    await p.evaluate(() => document.querySelector('[data-testid="grant-list"] > li [data-testid="resend"]').click());
    await p.waitForFunction(() => document.body.innerText.includes("Invitation sent again"), { timeout: 5000 });
    assert.ok(writes.some((w) => w.path.endsWith("/g-active/resend")), `${name}: resend sent`);
    // The form needs the reviewer type.
    await p.evaluate(() => document.querySelector('[data-testid="grant-form"]').scrollIntoView({ block: "center", behavior: "instant" }));
    await setVal(p, "#rv-email", "dpco@practice.test");
    await setVal(p, "#rv-purpose", "Annual readiness review");
    await p.click('[data-testid="grant-submit"]');
    await p.waitForSelector('[data-testid="grant-error"]');
    assert.ok((await p.evaluate(() => document.querySelector('[data-testid="grant-error"]').innerText)).includes("reviewer type"), `${name}: type required`);
    await p.evaluate(() => document.querySelector('[data-testid="type-outsourced_dpo"]').scrollIntoView({ block: "center", behavior: "instant" }));
    await p.click('[data-testid="type-outsourced_dpo"]');
    await p.evaluate(() => document.querySelector('[data-testid="grant-submit"]').scrollIntoView({ block: "center", behavior: "instant" }));
    await p.click('[data-testid="grant-submit"]');
    await p.waitForSelector('[role="dialog"]');
    await p.evaluate(() => [...document.querySelectorAll('[role="dialog"] button')].find((b) => /give access/i.test(b.textContent)).click());
    await p.waitForFunction(() => document.body.innerText.includes("dpco@practice.test"), { timeout: 5000 });
    const grantWrite = writes.find((w) => w.path.endsWith("/compliance/reviewer-grants"));
    assert.deepEqual(grantWrite.body, { email: "dpco@practice.test", days: 30, purpose: "Annual readiness review", reviewer_type: "outsourced_dpo" }, `${name}: grant body`);
    assert.ok(await overflow(p) <= 0, `${name}: owner cards overflow`);
    await noVerdicts(p, `${name} owner cards`);
    if (width === 1440 || width === 390) {
      await p.evaluate(() => document.querySelector('[aria-label="Reviewer grants"]').scrollIntoView({ block: "start" }));
      await shot(p, `owner-grant-cards-${width}`);
    }

    // ── 9. /comply shows the reviewer's details with the exact label ──
    reqs[orgA.id][0].practitioner_review = { outcome: "reviewed", outcome_label: "Reviewed", reviewer_name: "Dr Ada Reviewer", reviewed_at: inDays(0), comment: null,
      label: "Practitioner review recorded by Dr Ada Reviewer (practice.test), a reviewer named by this organisation, on 2026-11-08",
      reviewer_details: { reviewer_type: "dpco_practitioner", reviewer_type_label: "DPCO practitioner", firm_name: "Adeyemi & Co. Data Protection",
        licence_number: "NDPC/DPCO/2024-117", licence_checked: true, licence_checked_on: "2026-11-08",
        label: "Licence number checked by Cyphward against the NDPC published list on 2026-11-08" } };
    await p.goto(`${origin}/comply`, { waitUntil: "networkidle0" });
    await p.waitForSelector('[data-testid="compliance-disclaimer"]', { timeout: 10000 });
    await p.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.textContent.includes("Lawful basis documented")).click());
    await p.waitForSelector('[data-testid="reviewer-details"]');
    const det = await p.evaluate(() => document.querySelector('[data-testid="reviewer-details"]').innerText);
    assert.ok(det.includes("NDPC/DPCO/2024-117") && det.includes("Licence number checked by Cyphward against the NDPC published list on 2026-11-08"), `${name}: details label in /comply`);
    me = reviewerUser; memberships = [];
  }

  // ── 10. Owner console: reviewer licence check view (/admin/reviewers) ──
  reset();
  for (const [name, width] of [["desktop", 1440], ["mobile", 390]]) {
    const p = await newPage(owner);
    await p.setViewport({ width, height: 900 });
    await p.goto(`${origin}/admin/reviewers`, { waitUntil: "networkidle0" });
    await p.waitForSelector('[data-testid="reviewer-table"]', { timeout: 10000 });
    let t = await text(p);
    assert.ok(t.includes("ada@practice.test") && t.includes("NDPC/DPCO/2024-117") && t.includes("Not checked"), `${name}: owner console lists reviewer grants`);
    assert.ok(t.includes("dpo@lagos.test") && t.includes("No licence number asked"), `${name}: owner console lists outsourced DPO`);
    await noVerdicts(p, `${name} owner-console reviewers`);
    assert.ok(await overflow(p) <= 0, `${name}: owner console reviewers overflow`);
    if (width === 1440) {
      await p.click('[data-testid="licence-check-open"]');
      await p.waitForSelector('[data-testid="licence-check-dialog"]', { timeout: 5000 });
      const confirmSel = '[data-testid="licence-check-dialog"] button[type="submit"]';
      assert.ok(await p.$eval(confirmSel, (b) => b.disabled), "record check stays disabled before typing licence and note");
      await setVal(p, '[data-testid="licence-check-dialog"] #owner-action-typed-name', "NDPC/DPCO/2024-117");
      await setVal(p, '[data-testid="licence-check-dialog"] #owner-action-reason', "Found on the NDPC published DPCO list");
      assert.ok(!(await p.$eval(confirmSel, (b) => b.disabled)), "record check enabled once licence number and note match");
      await p.click(confirmSel);
      await p.waitForFunction(() => !document.querySelector('[role="dialog"]') && /checked against the ndpc published list/i.test(document.querySelector('[data-testid="reviewer-table"]')?.innerText || ""), { timeout: 5000 });
      const checkWrite = writes.find((w) => w.path.endsWith("/licence-check"));
      assert.deepEqual(checkWrite.body, { confirm_licence_number: "NDPC/DPCO/2024-117", note: "Found on the NDPC published DPCO list" }, "licence check request body");
      await shot(p, "owner-console-reviewers-1440");
      await p.waitForSelector('[data-testid="licence-withdraw-open"]', { timeout: 5000 });
      await p.click('[data-testid="licence-withdraw-open"]');
      await p.waitForSelector('[data-testid="licence-withdraw-dialog"]', { timeout: 5000 });
      await setVal(p, '[data-testid="licence-withdraw-dialog"] #owner-action-typed-name', "NDPC/DPCO/2024-117");
      await setVal(p, '[data-testid="licence-withdraw-dialog"] #owner-action-reason', "Listing no longer shows this number");
      await p.click('[data-testid="licence-withdraw-dialog"] button[type="submit"]');
      await p.waitForFunction(() => /check withdrawn/i.test(document.querySelector('[data-testid="reviewer-table"]')?.innerText || ""), { timeout: 5000 });
      const withdrawWrite = writes.find((w) => w.path.endsWith("/licence-check/withdraw"));
      assert.deepEqual(withdrawWrite.body, { confirm_licence_number: "NDPC/DPCO/2024-117", reason: "Listing no longer shows this number" }, "licence withdraw request body");
      await noVerdicts(p, "desktop owner-console reviewers after withdraw");
    } else {
      await shot(p, "owner-console-reviewers-390");
    }
  }

  assert.deepEqual(errors, [], `page errors: ${errors.join("; ")}`);
  console.log("reviewer workspace checks passed (accept page, onboarding skip, switcher, details, progress, filters, split 1440, single 390/320, keyboard, combined save, owner cards, /comply label, owner console licence checks)");
} finally {
  await browser?.close();
  await server.close();
}
