import { useState } from 'react';
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import type { NetworkScanRun } from '../../lib/api';
import { fmtTimeZone } from '../compliance/shared';
import { PROGRESS_PHASE_LABELS } from './shared';

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Live scan panel: one row per queued or running run, shown above the tabs while any scan is live.
 * Progress bar, counters and event log reuse the run drawer's live-progress rendering (#85); the page's
 * polling (3s running, 10s queued) keeps it fresh. INSPECT opens the run drawer.
 * Not a live region: the counters change every few seconds. ScanStatusAnnouncer reports phase changes and completion.
 */
export default function LiveScanPanel({
  runs,
  zone,
  onInspect,
}: {
  runs: NetworkScanRun[];
  zone: string;
  onInspect: (runId: string) => void;
}) {
  const live = runs.filter(r => r.status === 'queued' || r.status === 'running');
  const [openLogs, setOpenLogs] = useState<Record<string, boolean>>({});
  if (live.length === 0) return null;

  return (
    <section
      aria-label="Live scan"
      className="rounded-lg border border-accent/40 bg-accent/5 p-4 sm:p-5 space-y-4"
      data-testid="is-live-scan"
    >
      <p className="eyebrow text-accent flex items-center gap-1.5">
        <RefreshCw size={11} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
        {live.length === 1 ? 'LIVE SCAN' : `LIVE SCANS (${live.length})`}
      </p>

      <ul className="space-y-4">
        {live.map(run => {
          const prog = run.progress || {};
          const pct = Math.min(100, Math.max(0, prog.percent ?? 0));
          const running = run.status === 'running';
          const cidrs = run.effective_cidrs.length > 0 ? run.effective_cidrs : run.requested_cidrs;
          const phaseLabel = running
            ? PROGRESS_PHASE_LABELS[prog.phase || ''] || 'Initializing scan…'
            : 'Queued — waiting for sensor to claim (polls every ~20s)';
          const events = prog.recent_events ?? [];
          const logOpen = Boolean(openLogs[run.id]);
          const logId = `is-live-log-${run.id}`;
          const sensorName = run.sensor_name || 'Sensor';
          return (
            <li key={run.id} className="space-y-2.5 min-w-0">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 space-y-0.5">
                  <p className="text-sm font-medium text-ink break-words">
                    <span className="mono">{sensorName}</span>
                    {cidrs.length > 0 && <span className="text-soft font-normal mono text-xs"> · {cidrs.join(', ')}</span>}
                  </p>
                  <p className="text-xs text-ink">
                    {phaseLabel}
                    {running && ` (${pct}%)`}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => onInspect(run.id)}
                  aria-label={`Inspect live scan on ${sensorName}`}
                  className="btn-mini"
                >
                  INSPECT
                </button>
              </div>

              {running && (
                <>
                  <div
                    className="h-2 w-full rounded-full bg-inset overflow-hidden border border-line"
                    role="progressbar"
                    aria-label={`Scan progress for ${sensorName}`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={pct}
                  >
                    <div className="h-full bg-accent transition-all duration-300" style={{ width: `${Math.max(3, pct)}%` }} />
                  </div>

                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] mono text-soft">
                    <span>
                      <strong className="text-ink">{plural(prog.live_hosts ?? run.hosts_discovered, 'device', 'devices')}</strong> responded
                    </span>
                    <span>
                      <strong className="text-ink">{plural(prog.open_ports ?? run.open_ports_count, 'open service', 'open services')}</strong>
                    </span>
                    <span>
                      <strong className="text-ink">{plural(prog.findings_so_far ?? 0, 'issue', 'issues')}</strong> so far
                    </span>
                    {prog.current_target && (
                      <span>
                        Current target: <strong className="text-ink">{prog.current_target}</strong>
                      </span>
                    )}
                    {prog.updated_at && <span>Updated {fmtTimeZone(prog.updated_at, zone)}</span>}
                  </div>
                </>
              )}

              {events.length > 0 && (
                <div className="space-y-1.5">
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 text-[11px] mono text-soft hover:text-ink"
                    aria-expanded={logOpen}
                    aria-controls={logId}
                    onClick={() => setOpenLogs(prev => ({ ...prev, [run.id]: !prev[run.id] }))}
                  >
                    {logOpen ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
                    Event log ({events.length})
                  </button>
                  {logOpen && (
                    <pre
                      id={logId}
                      className="p-2.5 rounded-md border border-line bg-inset text-[11px] mono max-h-40 overflow-y-auto whitespace-pre-wrap break-all leading-relaxed text-ink"
                    >
                      {events.join('\n')}
                    </pre>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
