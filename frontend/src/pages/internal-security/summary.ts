// Pure summary logic for the Internal Security dashboard. No imports: the unit test loads this file
// through esbuild (see scripts/test-internal-security-summary.mjs). Types mirror src/lib/api.ts.

export interface SummaryFindings { critical: number; high: number; medium: number; low: number; info: number; total: number }
export interface SummaryRun {
  status: string;
  completed_at?: string | null;
  hosts_targeted: number;
  hosts_discovered: number;
  open_ports_count: number;
  effective_cidrs: string[];
  effective_ports: number[];
  findings_summary: SummaryFindings;
  error_message?: string | null;
  hosts?: unknown[];
  hosts_truncated?: boolean;
}
export interface SummarySensor { status: string; connectivity: string }
export interface InventorySensor {
  latest_finished_run: SummaryRun | null;
  latest_completed_run: SummaryRun | null;
}
export interface Inventory { sensors: InventorySensor[] }

export type LastScanOutcome = "clean" | "issues" | "failed" | "cancelled" | "none";
export interface SummaryTiles {
  sensorsOnline: number;
  sensorsTotal: number;
  lastScanAt: string | null;
  lastScanOutcome: LastScanOutcome;
  /** Issue count (findings_summary.total) of the newest finished run; 0 when no run has finished. */
  lastScanIssues: number;
  devices: number;
  services: number;
  openIssues: number;
}

const isoDate = (iso: string): string => iso.slice(0, 10);

function outcomeOf(run: SummaryRun): LastScanOutcome {
  if (run.status === "failed") return "failed";
  if (run.status === "cancelled") return "cancelled";
  return run.findings_summary.total > 0 ? "issues" : "clean";
}

function finishedMs(run: SummaryRun): number {
  const ms = run.completed_at ? Date.parse(run.completed_at) : NaN;
  return Number.isFinite(ms) ? ms : -Infinity;
}

export function summaryTiles(sensors: SummarySensor[], inventory: Inventory, openFindings: number): SummaryTiles {
  const active = sensors.filter((s) => s.status !== "revoked");
  let newest: SummaryRun | null = null;
  let devices = 0;
  let services = 0;
  // The inventory endpoint only returns non-revoked sensors (backend contract, Postgres-tested), so no filtering here.
  for (const entry of inventory.sensors) {
    const done = entry.latest_completed_run;
    if (done) {
      devices += done.hosts_discovered;
      services += done.open_ports_count;
    }
    const fin = entry.latest_finished_run;
    if (fin && (!newest || finishedMs(fin) > finishedMs(newest))) newest = fin;
  }
  return {
    sensorsOnline: active.filter((s) => s.connectivity === "online").length,
    sensorsTotal: active.length,
    // A run with a missing/unparseable completed_at ranks oldest; if it is the only finished run, lastScanAt is
    // null while the outcome still reflects that run.
    lastScanAt: newest && Number.isFinite(finishedMs(newest)) ? newest.completed_at ?? null : null,
    lastScanOutcome: newest ? outcomeOf(newest) : "none",
    lastScanIssues: newest ? newest.findings_summary.total : 0,
    devices,
    services,
    openIssues: openFindings,
  };
}

const plural = (n: number) => (n === 1 ? "" : "s");

export function resultLine(
  entry: InventorySensor,
  openFindings: number,
  formatDate: (iso: string) => string = isoDate,
): { tone: "ok" | "warn" | "bad"; text: string } {
  const run = entry.latest_finished_run;
  if (!run) return { tone: "warn", text: "No scan has finished yet." };
  const suffix = entry.latest_completed_run?.completed_at
    ? ` Last completed scan: ${formatDate(entry.latest_completed_run.completed_at)}.`
    : "";
  if (run.status === "failed") {
    return { tone: "bad", text: `Scan failed: ${run.error_message || "no reason given"}.${suffix}` };
  }
  if (run.status === "cancelled") return { tone: "warn", text: `Scan was cancelled.${suffix}` };
  const scope = `${run.hosts_targeted} addresses and ${run.effective_ports.length} ports on ${run.effective_cidrs.join(", ")}`;
  const f = run.findings_summary;
  if (f.total === 0) {
    if (openFindings === 0) return { tone: "ok", text: `No issues found across ${scope}.` };
    return {
      tone: "warn",
      // openFindings is org-wide, so the sentence must not attribute the open issues to this sensor's scans.
      text: `This scan found no new issues across ${scope}; ${openFindings} issue${plural(openFindings)} ${openFindings === 1 ? "is" : "are"} still open across your network.`,
    };
  }
  const parts = (["critical", "high", "medium", "low", "info"] as const)
    .filter((k) => f[k] > 0)
    .map((k) => `${f[k]} ${k}`)
    .join(", ");
  return { tone: "bad", text: `Found ${f.total} issue${plural(f.total)} (${parts}) across ${scope}.` };
}

export function devicesNote(run: SummaryRun): string | null {
  return run.hosts_truncated
    ? `Showing ${(run.hosts ?? []).length} of ${run.hosts_discovered} devices from this scan.`
    : null;
}

export function defaultTab(openFindings: number, inventory: Inventory): "issues" | "devices" | "sensors" {
  if (openFindings > 0) return "issues";
  return inventory.sensors.some((e) => e.latest_completed_run) ? "devices" : "sensors";
}

export function hasLiveRun(runs: { status: string }[]): boolean {
  return runs.some((r) => r.status === "queued" || r.status === "running");
}
