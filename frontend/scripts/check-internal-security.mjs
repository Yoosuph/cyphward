// Internal Security (/internal-security, formerly /network-scanner) against a stubbed API, at 1440 and 390:
// the legacy redirect keeping ?tab=, the outcome sentence for a clean scan (default tab Devices & services, device
// chips), a clean scan with older issues still open (default tab Issues), the live panel replacing the latest-result
// card, the first-run view with no sensors, the truncated-devices note, the tab title and sidebar/palette label,
// no verdict or "safe/secure" language, no sideways scroll, and the site title and description in index.html and
// seo.ts. SCREENSHOTS=1 writes light and dark screenshots to docs/internal-security-2026-12-08/.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "vite";
import puppeteer from "puppeteer-core";
import { fileURLToPath } from "node:url";

const frontend = fileURLToPath(new URL("..", import.meta.url));
process.chdir(frontend);
const SHOTS = process.env.SCREENSHOTS === "1" ? fileURLToPath(new URL("../../docs/internal-security-2026-12-08/", import.meta.url)) : null;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const SITE_TITLE = "Cyphward — End-to-End Security and Compliance for Nigerian Businesses";
const SITE_DESC = "Find and fix weaknesses across your external attack surface, internal networks and cloud accounts, and manage NDPA compliance, in one platform.";
const CAVEAT = " Requirement references are pending professional review.";
const BANNED = ["evidence", "compliant", "certified", "certification", "guarantee", "satisfies", "satisfied", "meets the requirement", "is met",
  "passes audit", "compliance score", "fully meets"];
const CLEAN_SENTENCE = "No issues found across 254 addresses and 35 ports on 192.168.0.0/24.";

const user = { id: "is-user", email: "is@example.test", full_name: "Security Owner" };
const org = { id: "is-org", name: "Acme Traders", slug: "acme", plan: "scale", display_timezone: "Africa/Lagos" };
const domain = { id: "d1", org_id: org.id, domain: "acme.ng", verification_status: "verified", created_at: "2026-10-01T00:00:00Z" };
const ports35 = Array.from({ length: 35 }, (_, i) => 20 + i);
const T = "2026-12-07T10:00:00Z";
const sensor = (id, name, extra = {}) => ({ id, org_id: org.id, name, status: "active", connectivity: "online", allowed_cidrs: ["192.168.0.0/24"],
  hostname: `${id}.lan`, os: "linux", arch: "amd64", sensor_version: "1.4.0", last_seen_at: T, enrolled_at: T, created_at: T, updated_at: T, ...extra });
const summaryOf = (total) => ({ critical: 0, high: 0, medium: 0, low: 0, info: 0, total });
const run = (id, sensorId, name, extra = {}) => ({ id, org_id: org.id, sensor_id: sensorId, sensor_name: name, trigger_mode: "dashboard_queued", status: "completed",
  requested_cidrs: [], requested_ports: [], effective_ports: ports35, effective_cidrs: ["192.168.0.0/24"], excluded_cidrs: [], sensor_version: "1.4.0",
  hosts_targeted: 254, hosts_discovered: 1, open_ports_count: 2, truncated: false, total_findings_before_truncation: 0, findings_summary: summaryOf(0),
  requested_at: T, claimed_at: T, started_at: T, completed_at: "2026-12-07T10:05:00Z", ...extra });
const host = (ip, ports) => ({ ip, hostname: `${ip.split(".").pop()}.lan`, open_ports: ports.map(([port, service]) => ({ port, protocol: "tcp", service })) });
const finding = (n) => ({ id: `f${n}`, org_id: org.id, sensor_id: "s1", sensor_name: "Office sensor", last_run_id: "r1", fingerprint: `fp${n}`, check_id: "tls.weak", category: "exposure",
  title: `Telnet reachable on host ${n}`, severity: "high", status: "open", host_ip: `192.168.0.${n + 10}`, hostname: null, port: 23, protocol: "tcp",
  description: "A remote login service is reachable.", remediation: "Disable it.", evidence: {}, first_seen_at: T, last_seen_at: T, created_at: T, updated_at: T });

let state;
const reset = () => {
  const s1 = sensor("s1", "Office sensor");
  const r1 = run("r1", "s1", "Office sensor");
  state = { sensors: [s1], runs: [r1], open: 0, findings: [], invRuns: { s1: { ...r1, hosts: [host("192.168.0.1", [[53, "dns"], [80, "http"]])], hosts_truncated: false } }, finished: { s1: r1 } };
};
const withTruncation = () => { const r = run("r1", "s1", "Office sensor", { hosts_discovered: 3 }); state.runs = [r]; state.finished.s1 = r; state.invRuns.s1 = { ...r, hosts: [host("192.168.0.1", [[53, "dns"], [80, "http"]])], hosts_truncated: true }; };
const withOpen = (n) => { state.open = n; state.findings = Array.from({ length: n }, (_, i) => finding(i + 1)); };
const withLive = (status) => {
  const live = run("r2", "s1", "Office sensor", { status, hosts_discovered: 0, open_ports_count: 0, completed_at: null, started_at: status === "running" ? T : null,
    progress: { phase: "probing_ports", percent: 42, probes_completed: 3700, probes_total: 8890, live_hosts: 6, open_ports: 11, findings_so_far: 0, current_target: "192.168.0.88",
      recent_events: ["Found 6 live hosts", "Probing ports on 192.168.0.88"], updated_at: T } });
  state.runs = [live, ...state.runs];
};
const withTwoSensors = () => {
  state.sensors.push(sensor("s2", "Warehouse sensor", { allowed_cidrs: ["10.20.0.0/24"] }));
  const r = run("r3", "s2", "Warehouse sensor", { effective_cidrs: ["10.20.0.0/24"], hosts_targeted: 254, hosts_discovered: 2 });
  state.runs.push(r); state.finished.s2 = r;
  state.invRuns.s2 = { ...r, hosts: [host("10.20.0.5", [[22, "ssh"]]), host("10.20.0.9", [[445, "smb"]])], hosts_truncated: false };
};
const withNoSensors = () => { state.sensors = []; state.runs = []; state.invRuns = {}; state.finished = {}; state.open = 0; state.findings = []; };

const overview = () => ({ entitled: true, max_sensors: 5, active_sensor_count: state.sensors.length,
  summary: { sensors_total: state.sensors.length, sensors_online: state.sensors.length, sensors_pending: 0, sensors_paused: 0, open_findings: state.open, critical_findings: 0,
    high_findings: state.open, medium_findings: 0, low_findings: 0, info_findings: 0, accepted_findings: 0, resolved_findings: 0, total_runs: state.runs.length },
  sensors: state.sensors, recent_runs: state.runs,
  checks_catalog: [{ id: "tls.weak", category: "exposure", name: "Weak remote login service", severity: "high" }],
  downloads: { version: "v1.4.0", tag: "v1.4.0", release_url: "https://example.test/r", checksums_url: "https://example.test/c", api_url: "https://api.example.test", binaries: [] } });
const inventory = () => ({ sensors: (state.staleInventory ? state.allSensors : state.sensors).map((s) => ({ sensor_id: s.id, sensor_name: s.name, latest_finished_run: state.finished[s.id] || null, latest_completed_run: state.invRuns[s.id] || null })) });

const server = await createServer({ root: frontend, server: { host: "127.0.0.1", port: 0 }, logLevel: "error" });
let browser;
const failures = [];
try {
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await puppeteer.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/chromium", headless: true, args: ["--no-sandbox"] });
  const errors = [];
  const json = (request, status, body) => void request.respond({ status, contentType: "application/json", body: JSON.stringify(body) });
  const handle = (request) => {
    const url = new URL(request.url());
    if (!url.pathname.startsWith("/api/")) return url.origin === origin ? void request.continue() : void request.abort();
    const path = url.pathname;
    if (path.endsWith("/auth/bootstrap")) return json(request, 200, { user, email_verified: true, memberships: [{ org, role: "owner", domains: [domain] }] });
    if (path.endsWith("/network-scanner/overview")) return json(request, 200, overview());
    if (path.endsWith("/network-scanner/inventory")) { state.inventoryFetches = (state.inventoryFetches || 0) + 1; return json(request, 200, inventory()); }
    const sensorMatch = path.match(/\/network-scanner\/sensors\/([^/]+)$/);
    if (sensorMatch && request.method() === "DELETE") {
      const gone = state.sensors.find((x) => x.id === sensorMatch[1]);
      state.sensors = state.sensors.filter((x) => x.id !== sensorMatch[1]);
      return json(request, 200, { sensor: { ...gone, status: "revoked" }, runs_cancelled: 0 });
    }
    if (sensorMatch && request.method() === "PATCH") {
      const body = JSON.parse(request.postData() || "{}");
      const target = state.sensors.find((x) => x.id === sensorMatch[1]);
      if (body.name) target.name = body.name;
      return json(request, 200, { sensor: target });
    }
    if (path.endsWith("/network-scanner/findings")) {
      state.findingsFetches = (state.findingsFetches || 0) + 1;
      if (state.findingsFail) return json(request, 500, { detail: "Internal Server Error" });
      const body = { findings: state.findings, total: state.findings.length,
        counts: { critical: 0, high: state.open, medium: 0, low: 0, info: 0, open: state.open, accepted: 0, resolved: 0 } };
      if (state.findingsDelayMs) return void setTimeout(() => json(request, 200, body), state.findingsDelayMs);
      return json(request, 200, body);
    }
    if (path.includes("/notifications")) return json(request, 200, { notifications: [], unread_count: 0 });
    if (path.includes("/platform/")) return json(request, 403, { detail: "no" });
    json(request, 200, {});
  };
  const newPage = async (width, theme = "light") => {
    const p = await browser.newPage();
    p.on("pageerror", (e) => errors.push(e.message));
    await p.setRequestInterception(true);
    p.on("request", handle);
    await p.evaluateOnNewDocument((u, t) => {
      localStorage.setItem("cyphward-session", JSON.stringify({ access_token: "t", refresh_token: "r", user: u, _expires_at: Date.now() + 864000000 }));
      localStorage.setItem(`cyphward-tour-v1:${u.id}`, "done");
      localStorage.setItem("cyphward-welcome-sent", u.id);
      localStorage.setItem("cyphward-theme", t);
      localStorage.setItem("cyphward-cookie-consent", "accepted");
    }, user, theme);
    await p.setViewport({ width, height: 900 });
    return p;
  };
  const open = async (p, path, ready = '[data-testid="internal-security-page"]') => {
    await p.goto(`${origin}${path}`, { waitUntil: "networkidle0" });
    await p.waitForSelector(ready, { timeout: 15000 });
    await new Promise((r) => setTimeout(r, 300));
  };
  const pageText = (p) => p.evaluate(() => document.querySelector('[data-testid="internal-security-page"]')?.innerText || "");
  const exists = (p, sel) => p.evaluate((s) => !!document.querySelector(s), sel);
  const selectedTab = (p) => p.evaluate(() => document.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim() || "");
  const overflow = (p) => p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  const noVerdicts = async (p, where) => {
    const lowered = (await pageText(p)).toLowerCase();
    for (const phrase of BANNED) assert.ok(!lowered.includes(phrase), `${where}: banned word "${phrase}"`);
    assert.ok(!/\bis (safe|secure)\b|\bare (safe|secure)\b/.test(lowered), `${where}: says the network is safe or secure`);
  };
  const shot = async (p, name) => {
    if (!SHOTS) return;
    const file = `${SHOTS}${name}.png`;
    await p.screenshot({ path: file, type: "png", fullPage: false });
    assert.ok(statSync(file).size < 600 * 1024, `${name} screenshot under 600 KB`);
  };
  const step = async (name, fn) => { try { await fn(); console.log(`ok   ${name}`); } catch (e) { failures.push(name); console.log(`FAIL ${name}: ${e.message}`); } };

  // The site title and description live in index.html and seo.ts (no browser needed).
  await step("index.html and seo.ts carry the site title and description", async () => {
    const html = readFileSync("index.html", "utf8");
    const seo = readFileSync("src/lib/seo.ts", "utf8");
    assert.ok(html.includes(`<title>${SITE_TITLE}</title>`), "index.html <title>");
    for (const attr of ['name="description"', 'property="og:description"', 'name="twitter:description"']) {
      assert.ok(html.includes(`<meta ${attr} content="${SITE_DESC}" />`), `index.html ${attr}`);
    }
    for (const attr of ['property="og:title"', 'name="twitter:title"']) assert.ok(html.includes(`<meta ${attr} content="${SITE_TITLE}" />`), `index.html ${attr}`);
    assert.ok(seo.includes(`SITE_TITLE = '${SITE_TITLE}'`), "seo.ts SITE_TITLE");
    const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
    const flat = blocks.flatMap((b) => (Array.isArray(b["@graph"]) ? b["@graph"] : [b]));
    const descs = flat.filter((n) => typeof n.description === "string");
    assert.equal(descs.length, 2, "two JSON-LD descriptions");
    const app = flat.find((n) => n["@type"] === "SoftwareApplication");
    assert.equal(app.description, SITE_DESC + CAVEAT, "SoftwareApplication description");
    assert.equal(flat.find((n) => n["@type"] === "Organization").description, SITE_DESC, "Organization description");
    for (const s of [SITE_TITLE, SITE_DESC]) assert.ok(!/evidence/i.test(s), "no evidence in title/description");
  });

  for (const [name, width] of [["desktop", 1440], ["mobile", 390]]) {
    const W = `${name} ${width}`;
    await step(`${W}: /network-scanner?tab=history redirects and selects Scan history`, async () => {
      reset();
      const p = await newPage(width);
      await open(p, "/network-scanner?tab=history");
      assert.equal(await p.evaluate(() => location.pathname + location.search), "/internal-security?tab=history");
      assert.equal(await selectedTab(p), "Scan history");
      await p.close();
    });

    await step(`${W}: no Checks tab; old ?tab=checks lands on Sensors & setup with the collapsed check list`, async () => {
      reset();
      const p = await newPage(width);
      await open(p, "/network-scanner?tab=checks");
      const labels = await p.evaluate(() => [...document.querySelectorAll('[role="tab"]')].map((t) => t.textContent.trim()));
      assert.deepEqual(labels, ["Issues", "Devices & services", "Scan history", "Sensors & setup"], `tabs: ${labels}`);
      assert.equal(await selectedTab(p), "Sensors & setup");
      assert.ok(await exists(p, 'details[data-testid="is-check-catalog"]'), "check list under Sensors & setup");
      assert.equal(await p.evaluate(() => document.querySelector('[data-testid="is-check-catalog"]').open), false, "collapsed by default");
      await p.click('[data-testid="is-check-catalog"] summary');
      assert.ok((await pageText(p)).includes("Weak remote login service"), "expanding shows the checks");
      await p.close();
    });

    await step(`${W}: clean scan, no open issues`, async () => {
      reset();
      const p = await newPage(width);
      await open(p, "/internal-security");
      const t = await pageText(p);
      assert.ok(t.includes(CLEAN_SENTENCE), `clean sentence missing in: ${t.slice(0, 600)}`);
      assert.equal(await selectedTab(p), "Devices & services");
      assert.ok(await exists(p, '[data-testid="is-summary-strip"]'), "summary strip");
      assert.equal(await exists(p, '[data-testid="is-summary-strip"] button p'), false, "summary tiles hold no <p> inside <button>");
      const row = await p.evaluate(() => document.querySelector('[data-testid="is-device-row"]')?.innerText || "");
      assert.ok(row.includes("192.168.0.1"), `device row: ${row}`);
      assert.ok(/53\s*\/\s*dns/.test(row) && /80\s*\/\s*http/.test(row), `device chips 53/dns and 80/http in: ${row}`);
      assert.equal(await exists(p, '[data-testid="is-live-scan"]'), false, "no live panel");
      assert.ok(!t.includes("Showing 1 of"), "no truncation note when complete");
      const tabs = await p.evaluate(() => { const l = document.querySelector('[role="tablist"]'); const r = l.getBoundingClientRect(); return { sw: l.scrollWidth, cw: l.clientWidth, right: r.right, w: window.innerWidth, rows: new Set([...l.children].map((c) => Math.round(c.getBoundingClientRect().top))).size }; });
      assert.ok(tabs.sw <= tabs.cw && tabs.right <= tabs.w, `${W}: tab bar clipped ${JSON.stringify(tabs)}`);
      if (width === 390) console.log(`     tab bar at 390 wraps onto ${tabs.rows} row(s)`);
      assert.ok(!t.includes("Set up your first sensor"), "no first-run copy");
      await noVerdicts(p, W);
      assert.ok((await overflow(p)) <= 0, `${W}: sideways scroll ${await overflow(p)}px`);
      await shot(p, `clean-light-${width}`);
      await p.close();
      if (SHOTS) {
        const d = await newPage(width, "dark");
        await open(d, "/internal-security");
        assert.ok((await pageText(d)).includes(CLEAN_SENTENCE));
        assert.ok((await overflow(d)) <= 0, `${W} dark: sideways scroll`);
        await shot(d, `clean-dark-${width}`);
        await d.close();
      }
    });

    await step(`${W}: clean scan with 2 older issues still open`, async () => {
      reset(); withOpen(2);
      const p = await newPage(width);
      await open(p, "/internal-security");
      const t = await pageText(p);
      assert.ok(/2 issues are still open across your network\./.test(t), `open-issues sentence missing in: ${t.slice(0, 600)}`);
      assert.ok(!t.includes("from earlier scans"), "open issues are org-wide, not attributed to this sensor's earlier scans");
      assert.ok(!t.includes("No issues found"), "must not say No issues found");
      assert.equal(await selectedTab(p), "Issues");
      await noVerdicts(p, W);
      assert.ok((await overflow(p)) <= 0, `${W}: sideways scroll`);
      await p.close();
    });

    await step(`${W}: Issues tab never shows the empty state before findings first load`, async () => {
      reset(); withOpen(2); state.findingsDelayMs = 1200;
      const p = await newPage(width);
      await p.evaluateOnNewDocument(() => {
        window.__sawEmptyFindings = false;
        new MutationObserver(() => {
          if (document.body?.innerText.includes("No internal findings match these filters")) window.__sawEmptyFindings = true;
        }).observe(document, { childList: true, subtree: true, characterData: true });
      });
      await open(p, "/internal-security");
      assert.equal(await selectedTab(p), "Issues");
      await p.waitForFunction(() => document.body.innerText.includes("Telnet reachable on host 1"), { timeout: 5000 });
      assert.equal(await p.evaluate(() => window.__sawEmptyFindings), false, "empty state flashed before findings loaded");
      await p.close();
    });

    await step(`${W}: a failed first findings load shows an error panel whose retry recovers`, async () => {
      reset(); withOpen(2); state.findingsFail = true;
      const p = await newPage(width);
      await open(p, "/internal-security");
      assert.equal(await selectedTab(p), "Issues");
      const panel = '#ns-panel-issues [data-testid="state-error"]';
      await p.waitForSelector(panel, { timeout: 5000 });
      const issuesText = () => p.evaluate(() => document.querySelector("#ns-panel-issues")?.innerText || "");
      let t = await issuesText();
      assert.ok(t.includes("Could not load internal findings"), `error title missing in: ${t.slice(0, 400)}`);
      assert.ok(!t.includes("Loading internal findings"), "skeleton must not stay up after the load failed");
      assert.ok(!t.includes("No internal findings match these filters"), "empty state must not stand in for an error");
      assert.ok(!/internal server error/i.test(t), "server wording for a 5xx must not reach the screen");
      const retry = await p.$(`${panel} button`);
      assert.ok(retry, "retry button");
      assert.equal((await p.evaluate((b) => b.textContent.trim(), retry)), "Try again");
      const before = state.findingsFetches;
      state.findingsFail = false;
      await retry.click();
      await p.waitForFunction(() => document.querySelector("#ns-panel-issues")?.innerText.includes("Telnet reachable on host 1"), { timeout: 5000 });
      assert.ok(state.findingsFetches > before, "retry refetched findings");
      t = await issuesText();
      assert.equal(await exists(p, panel), false, "error panel gone after a successful retry");
      assert.ok(!t.includes("Loading internal findings") && !t.includes("No internal findings match these filters"), "no skeleton or empty state after recovery");
      await noVerdicts(p, W);
      await p.close();
    });

    await step(`${W}: Run scan trigger is disabled when every online sensor already has a live scan`, async () => {
      reset(); withTwoSensors(); withLive("running");
      state.runs = [run("r4", "s2", "Warehouse sensor", { status: "queued", completed_at: null }), ...state.runs];
      const p = await newPage(width);
      await open(p, "/internal-security");
      const trigger = await p.evaluate(() => { const b = document.querySelector('[data-testid="is-run-scan"]'); return { disabled: b.disabled, title: b.title }; });
      assert.deepEqual(trigger, { disabled: true, title: "A scan is already queued or running on every online sensor" });
      await p.close();
      // One sensor still free: the trigger stays enabled.
      reset(); withTwoSensors(); withLive("running");
      const q = await newPage(width);
      await open(q, "/internal-security");
      assert.equal(await q.evaluate(() => document.querySelector('[data-testid="is-run-scan"]').disabled), false, "enabled while a sensor is free");
      await q.close();
    });

    await step(`${W}: running scan shows the live panel and hides the latest-result card`, async () => {
      reset(); withLive("running");
      const p = await newPage(width);
      await open(p, "/internal-security");
      assert.ok(await exists(p, '[data-testid="is-live-scan"]'), "running: live panel visible");
      assert.equal(await exists(p, '[data-testid="is-latest-result"]'), false, "running: latest-result card hidden");
      await noVerdicts(p, `${W} running`);
      assert.ok((await overflow(p)) <= 0, `${W} running: sideways scroll`);
      await shot(p, `running-light-${width}`);
      if (SHOTS) {
        const d = await newPage(width, "dark");
        await open(d, "/internal-security");
        await shot(d, `running-dark-${width}`);
        await d.close();
      }
      await p.close();
    });

    await step(`${W}: queued-only scan shows both the live panel and the latest-result card`, async () => {
      reset(); withLive("queued");
      const p = await newPage(width);
      await open(p, "/internal-security");
      assert.ok(await exists(p, '[data-testid="is-live-scan"]'), "queued: live panel visible");
      assert.ok(await exists(p, '[data-testid="is-latest-result"]'), "queued: latest-result card visible");
      await noVerdicts(p, `${W} queued`);
      assert.ok((await overflow(p)) <= 0, `${W} queued: sideways scroll`);
      await p.close();
    });

    await step(`${W}: no sensors shows first-run setup and no summary strip`, async () => {
      reset(); withNoSensors();
      const p = await newPage(width);
      await open(p, "/internal-security");
      assert.ok((await pageText(p)).includes("Set up your first sensor"));
      assert.ok(await exists(p, '[data-testid="is-check-catalog"]'), "first-run view shows what a sensor checks");
      assert.equal(await exists(p, '[data-testid="is-summary-strip"]'), false, "no summary strip");
      assert.equal(await exists(p, '[data-testid="is-latest-result"]'), false, "no latest result");
      await noVerdicts(p, W);
      assert.ok((await overflow(p)) <= 0, `${W}: sideways scroll`);
      await p.close();
    });

    await step(`${W}: sensors but no scans yet does not show the no-sensor setup copy as a zero result`, async () => {
      reset(); state.runs = []; state.finished = {}; state.invRuns = {};
      const p = await newPage(width);
      await open(p, "/internal-security");
      const t = await pageText(p);
      assert.ok(!t.includes("Set up your first sensor"), "first-run copy only when no sensors, no runs and no issues");
      assert.ok(!t.includes("No issues found"), "no clean claim without a completed scan");
      await p.close();
    });

    await step(`${W}: truncated host list shows the note`, async () => {
      reset(); withTruncation();
      const p = await newPage(width);
      await open(p, "/internal-security");
      assert.ok((await pageText(p)).includes("Showing 1 of 3 devices from this scan."));
      await noVerdicts(p, W);
      await p.close();
    });

    await step(`${W}: two sensors, Run scan menu fits the viewport`, async () => {
      reset(); withTwoSensors();
      const p = await newPage(width);
      await open(p, "/internal-security");
      await p.click('[data-testid="is-run-scan"]');
      await p.waitForSelector('[role="menu"]');
      const box = await p.evaluate(() => { const r = document.querySelector('[role="menu"]').getBoundingClientRect(); return { left: r.left, right: r.right, w: window.innerWidth }; });
      assert.ok(box.left >= 0 && box.right <= box.w, `menu clipped: ${JSON.stringify(box)}`);
      assert.ok((await overflow(p)) <= 0, `${W}: sideways scroll with menu open`);
      await shot(p, `run-scan-menu-light-${width}`);
      await p.keyboard.press("Escape");
      assert.ok((await overflow(p)) <= 0, `${W}: sideways scroll`);
      await p.close();
    });
  }

  await step("revoking or renaming a sensor updates the inventory-driven views without a manual refresh", async () => {
    // Revoke: the server inventory refetch must drop the sensor's tiles and hosts.
    reset(); withTwoSensors();
    let p = await newPage(1440);
    await open(p, "/internal-security?tab=sensors");
    const before = state.inventoryFetches;
    await p.click('button[aria-label="Revoke Warehouse sensor"]');
    await p.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Revoke sensor"), { timeout: 5000 });
    await p.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Revoke sensor").click());
    await new Promise((r) => setTimeout(r, 1200));
    assert.ok(state.inventoryFetches > before, "inventory refetched after revoke");
    await p.click('[role="tab"][id="ns-tab-devices"]');
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(!(await pageText(p)).includes("10.20.0.5"), "revoked sensor's hosts gone after the refetch");
    await p.close();

    // Stale server inventory: a revoked sensor's entries are filtered out while sensors remain in the response.
    reset(); withTwoSensors();
    state.allSensors = [...state.sensors]; state.staleInventory = true;
    p = await newPage(1440);
    await open(p, "/internal-security?tab=sensors");
    await p.click('button[aria-label="Revoke Warehouse sensor"]');
    await p.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Revoke sensor"), { timeout: 5000 });
    await p.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Revoke sensor").click());
    await new Promise((r) => setTimeout(r, 1200));
    await p.click('[role="tab"][id="ns-tab-devices"]');
    await new Promise((r) => setTimeout(r, 300));
    const devText = await pageText(p);
    assert.ok(!devText.includes("10.20.0.5") && !devText.includes("Warehouse sensor"), "revoked sensor's hosts and name are gone from Devices");
    assert.ok(devText.includes("192.168.0.1"), "remaining sensor's devices still listed");
    await p.close();

    // Rename: the latest-result card shows the new name after the inventory refetch.
    reset();
    p = await newPage(1440);
    await open(p, "/internal-security?tab=sensors");
    assert.ok((await pageText(p)).includes("Completed") , "latest result present");
    await p.click('button[aria-label="Rename Office sensor"]');
    await p.waitForFunction(() => [...document.querySelectorAll("label")].some((l) => l.textContent.trim() === "Sensor Name" && l.htmlFor && document.getElementById(l.htmlFor)?.value === "Office sensor"), { timeout: 5000 });
    await p.evaluate(() => { const l = [...document.querySelectorAll("label")].find((x) => x.textContent.trim() === "Sensor Name"); const i = document.getElementById(l.htmlFor); i.focus(); i.select(); });
    await p.keyboard.type("HQ sensor");
    await p.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "SAVE NAME").click());
    await new Promise((r) => setTimeout(r, 1500));
    const text = await pageText(p);
    assert.ok(text.includes("by HQ sensor") && !text.includes("by Office sensor"), `latest result shows the new name: ${text.replace(/\s+/g, " ").slice(0, 900)}`);
    await p.close();
  });

  await step("tab title, sidebar label and palette label say Internal Security", async () => {
    reset();
    const p = await newPage(1440);
    await open(p, "/internal-security");
    assert.equal(await p.evaluate(() => document.title), "Internal Security — Cyphward");
    const nav = await p.evaluate(() => [...document.querySelectorAll("nav a, aside a")].map((a) => a.textContent.trim().toLowerCase()));
    assert.ok(nav.some((t) => t.includes("internal security")), `sidebar labels: ${nav.join(" | ")}`);
    assert.ok(!nav.some((t) => t.includes("network scanner")), "old sidebar label gone");
    await p.keyboard.down("Control"); await p.keyboard.press("k"); await p.keyboard.up("Control");
    await new Promise((r) => setTimeout(r, 400));
    const body = (await p.evaluate(() => document.body.innerText)).toLowerCase();
    assert.ok(body.includes("go to internal security"), "palette entry");
    assert.ok(!body.includes("network scanner"), "no Network Scanner label left");
    await p.close();
  });

  assert.deepEqual(errors, [], `page errors: ${errors.join("; ")}`);
} finally {
  await browser?.close();
  await server.close();
}
if (failures.length) { console.error(`\n${failures.length} check(s) failed:\n- ${failures.join("\n- ")}`); process.exit(1); }
console.log("\nInternal Security UI check passed");
