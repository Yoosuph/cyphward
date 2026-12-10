// Unit tests for src/pages/internal-security/summary.ts. Run: npm run test:internal-security-summary
import assert from "node:assert/strict";
import { transform } from "esbuild";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const source = await readFile(fileURLToPath(new URL("../src/pages/internal-security/summary.ts", import.meta.url)), "utf8");
const { code } = await transform(source, { loader: "ts", format: "esm" });
const s = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
let passed = 0;
const test = (name, fn) => { fn(); passed += 1; console.log(`  ok  ${name}`); };

const BANNED = ["evidence", "compliant", "certified", "certification", "guarantee", "satisfies", "satisfied",
  "meets the requirement", "is met", "passes audit", "compliance score", "fully meets", "safe", "secure"];
const seen = [];
const check = (text) => {
  seen.push(text);
  for (const w of BANNED) assert.ok(!text.toLowerCase().includes(w), `"${text}" contains banned "${w}"`);
  return text;
};

const sum = (o = {}) => ({ critical: 0, high: 0, medium: 0, low: 0, info: 0, total: 0, ...o });
const run = (o = {}) => ({
  status: "completed", completed_at: "2026-12-01T10:00:00Z", hosts_targeted: 254, hosts_discovered: 12,
  open_ports_count: 30, effective_cidrs: ["10.0.0.0/24", "10.0.1.0/24"], effective_ports: [22, 80, 443],
  findings_summary: sum(), error_message: null, hosts: [], hosts_truncated: false, ...o,
});
const entry = (finished, completed = finished) => ({ sensor_id: "s", sensor_name: "S", latest_finished_run: finished, latest_completed_run: completed });
const fmt = (iso) => `D(${iso})`;

test("zero sensors gives all-zero tiles and outcome none", () => {
  assert.deepEqual(s.summaryTiles([], { sensors: [] }, 0), {
    sensorsOnline: 0, sensorsTotal: 0, lastScanAt: null, lastScanOutcome: "none", lastScanIssues: 0, devices: 0, services: 0, openIssues: 0,
  });
});
test("revoked sensors are excluded from online and total", () => {
  const t = s.summaryTiles(
    [{ status: "active", connectivity: "online" }, { status: "revoked", connectivity: "online" }, { status: "active", connectivity: "offline" }],
    { sensors: [] }, 0);
  assert.equal(t.sensorsTotal, 2);
  assert.equal(t.sensorsOnline, 1);
});
test("devices and services sum completed runs; truncated host list keeps counter totals", () => {
  const a = run({ hosts_discovered: 500, open_ports_count: 40, hosts: new Array(10).fill({}), hosts_truncated: true });
  const b = run({ hosts_discovered: 5, open_ports_count: 7 });
  const t = s.summaryTiles([], { sensors: [entry(a), entry(b), entry(null, null)] }, 3);
  assert.equal(t.devices, 505);
  assert.equal(t.services, 47);
  assert.equal(t.openIssues, 3);
});
test("last scan is the newest finished run across sensors, with its outcome", () => {
  const old = run({ completed_at: "2026-11-01T00:00:00Z" });
  const newer = run({ completed_at: "2026-12-05T00:00:00Z", findings_summary: sum({ high: 1, total: 1 }) });
  const t = s.summaryTiles([], { sensors: [entry(newer), entry(old)] }, 0);
  assert.equal(t.lastScanAt, "2026-12-05T00:00:00Z");
  assert.equal(t.lastScanOutcome, "issues");
});
test("lastScanIssues is the issue count of the newest finished run across sensors", () => {
  const older = run({ completed_at: "2026-11-01T00:00:00Z", findings_summary: sum({ high: 5, total: 5 }) });
  const newer = run({ completed_at: "2026-12-05T00:00:00Z", findings_summary: sum({ low: 3, total: 3 }) });
  assert.equal(s.summaryTiles([], { sensors: [entry(older), entry(newer)] }, 8).lastScanIssues, 3);
  assert.equal(s.summaryTiles([], { sensors: [entry(newer), entry(older)] }, 8).lastScanIssues, 3);
  const cleanNewest = run({ completed_at: "2026-12-06T00:00:00Z" });
  assert.equal(s.summaryTiles([], { sensors: [entry(older), entry(cleanNewest)] }, 5).lastScanIssues, 0);
  assert.equal(s.summaryTiles([], { sensors: [entry(null, null)] }, 0).lastScanIssues, 0);
});
test("outcomes: clean, failed, cancelled", () => {
  const o = (r) => s.summaryTiles([], { sensors: [entry(r, null)] }, 0).lastScanOutcome;
  assert.equal(o(run()), "clean");
  assert.equal(o(run({ status: "failed" })), "failed");
  assert.equal(o(run({ status: "cancelled" })), "cancelled");
});
test("resultLine clean with no open issues", () => {
  const r = s.resultLine(entry(run()), 0);
  assert.equal(r.tone, "ok");
  assert.equal(check(r.text), "No issues found across 254 addresses and 3 ports on 10.0.0.0/24, 10.0.1.0/24.");
});
test("resultLine clean with org-wide issues still open (singular and plural)", () => {
  const one = s.resultLine(entry(run()), 1);
  assert.equal(check(one.text), "This scan found no new issues across 254 addresses and 3 ports on 10.0.0.0/24, 10.0.1.0/24; 1 issue is still open across your network.");
  assert.equal(one.tone, "warn");
  const many = s.resultLine(entry(run()), 4);
  assert.equal(check(many.text), "This scan found no new issues across 254 addresses and 3 ports on 10.0.0.0/24, 10.0.1.0/24; 4 issues are still open across your network.");
  // The count is org-wide, so the sentence never claims the open issues came from this sensor's earlier scans.
  assert.ok(!many.text.includes("earlier scans"));
});
test("resultLine with findings lists non-zero severities", () => {
  const r = s.resultLine(entry(run({ findings_summary: sum({ critical: 1, high: 2, total: 3 }) })), 3);
  assert.equal(r.tone, "bad");
  assert.equal(check(r.text), "Found 3 issues (1 critical, 2 high) across 254 addresses and 3 ports on 10.0.0.0/24, 10.0.1.0/24.");
  const single = s.resultLine(entry(run({ findings_summary: sum({ low: 1, total: 1 }) })), 1);
  assert.equal(check(single.text), "Found 1 issue (1 low) across 254 addresses and 3 ports on 10.0.0.0/24, 10.0.1.0/24.");
});
test("resultLine failed, with and without reason and last completed scan", () => {
  const failed = run({ status: "failed", error_message: "network unreachable" });
  const withPrev = s.resultLine(entry(failed, run()), 0, fmt);
  assert.equal(withPrev.tone, "bad");
  assert.equal(check(withPrev.text), "Scan failed: network unreachable. Last completed scan: D(2026-12-01T10:00:00Z).");
  assert.equal(check(s.resultLine(entry(run({ status: "failed" }), null), 0).text), "Scan failed: no reason given.");
});
test("resultLine cancelled, with and without last completed scan", () => {
  const c = run({ status: "cancelled" });
  assert.equal(check(s.resultLine(entry(c, run()), 0, fmt).text), "Scan was cancelled. Last completed scan: D(2026-12-01T10:00:00Z).");
  assert.equal(check(s.resultLine(entry(c, null), 0).text), "Scan was cancelled.");
  assert.equal(s.resultLine(entry(c, null), 0).tone, "warn");
});
test("default date formatting is the ISO date", () => {
  const t = s.resultLine(entry(run({ status: "cancelled" }), run()), 0).text;
  assert.equal(check(t), "Scan was cancelled. Last completed scan: 2026-12-01.");
});
test("devicesNote only when truncated", () => {
  assert.equal(s.devicesNote(run()), null);
  assert.equal(check(s.devicesNote(run({ hosts: new Array(200).fill({}), hosts_discovered: 900, hosts_truncated: true }))), "Showing 200 of 900 devices from this scan.");
});
test("defaultTab: issues, then devices, then sensors", () => {
  assert.equal(s.defaultTab(2, { sensors: [] }), "issues");
  assert.equal(s.defaultTab(0, { sensors: [entry(run())] }), "devices");
  assert.equal(s.defaultTab(0, { sensors: [entry(null, null)] }), "sensors");
  assert.equal(s.defaultTab(0, { sensors: [] }), "sensors");
});
test("hasLiveRun detects queued or running", () => {
  assert.equal(s.hasLiveRun([{ status: "completed" }, { status: "running" }]), true);
  assert.equal(s.hasLiveRun([{ status: "queued" }]), true);
  assert.equal(s.hasLiveRun([{ status: "completed" }, { status: "failed" }]), false);
  assert.equal(s.hasLiveRun([]), false);
});
test("resultLine with no finished run says so", () => {
  assert.equal(check(s.resultLine(entry(null, null), 0).text), "No scan has finished yet.");
});
test("last scan uses real time order across mixed offsets", () => {
  const a = run({ completed_at: "2026-12-07T10:00:00+01:00" });
  const b = run({ completed_at: "2026-12-07T09:30:00Z", findings_summary: sum({ low: 1, total: 1 }) });
  const t = s.summaryTiles([], { sensors: [entry(a), entry(b)] }, 0);
  assert.equal(t.lastScanAt, "2026-12-07T09:30:00Z");
  assert.equal(t.lastScanOutcome, "issues");
});
test("a finished run with null completed_at loses to a dated one; alone it gives null date but its outcome", () => {
  const undated = run({ completed_at: null, status: "failed" });
  const dated = run({ completed_at: "2026-12-01T00:00:00Z" });
  const both = s.summaryTiles([], { sensors: [entry(undated), entry(dated)] }, 0);
  assert.equal(both.lastScanAt, "2026-12-01T00:00:00Z");
  assert.equal(both.lastScanOutcome, "clean");
  const alone = s.summaryTiles([], { sensors: [entry(undated, null)] }, 0);
  assert.equal(alone.lastScanAt, null);
  assert.equal(alone.lastScanOutcome, "failed");
});
test("all produced strings were checked", () => {
  assert.ok(seen.length > 0 && seen.every((x) => typeof x === "string" && x.length > 0));
});
console.log(`${passed} tests passed`);
