import { useId, useState } from 'react';
import { RefreshCw, Server, XCircle } from 'lucide-react';
import Drawer from '../../components/Drawer';
import StatusChip from '../../components/StatusChip';
import { humanError } from '../../components/ui/StatePanels';
import { useToast } from '../../components/Toast';
import { cancelNetworkScanRun, type NetworkScanRun, type NetworkScannerOverview } from '../../lib/api';
import { fmtTimeZone } from '../compliance/shared';
import { CARD, FINDING_STATUS_CHIP, PROGRESS_PHASE_LABELS, RUN_CHIP, SEV_CHIP } from './shared';
import type { InternalSecurityData } from './useInternalSecurityData';

/** Scan history tab: recent runs table (with cancel) and the run detail drawer. */
export default function ScanHistoryTab({
  data,
  overview,
  active,
  isAdmin,
  suspended,
  zone,
}: {
  data: InternalSecurityData;
  overview: NetworkScannerOverview;
  active: boolean;
  isAdmin: boolean;
  suspended: boolean;
  zone: string;
}) {
  const toast = useToast();
  const {
    runDrawerId,
    runDetail,
    runDetailLoading,
    loadOverview,
    fetchRunDetail,
    openRunDetail,
    closeRunDetail,
    openFindingDetail,
  } = data;

  // Busy state for inline row buttons
  const [busyRunId, setBusyRunId] = useState<string | null>(null);

  const runsTableCaptionId = useId();

  const handleCancelRun = async (run: NetworkScanRun) => {
    setBusyRunId(run.id);
    try {
      await cancelNetworkScanRun(run.id);
      toast('Scan run cancelled.');
      await loadOverview(true, false);
      if (runDrawerId === run.id) {
        await fetchRunDetail(run.id, true);
      }
    } catch (err) {
      toast(humanError(err, 'Could not cancel scan run.'));
    } finally {
      setBusyRunId(null);
    }
  };

  return (
    <>
      {active && (
        <div
          id="ns-panel-history"
          role="tabpanel"
          aria-labelledby="ns-tab-history"
          tabIndex={0}
          className="space-y-6 focus:outline-none"
        >
          {/* Recent Runs Table */}
          <section className="space-y-3">
            <h2 id={runsTableCaptionId} className="text-sm font-medium mono uppercase tracking-wider text-soft">
              Recent Scan Runs
            </h2>
            {overview.recent_runs.length === 0 ? (
              <div className={`${CARD} p-6 text-center text-xs mono text-soft`}>
                No scan runs recorded yet. Run <code className="text-ink">cyphward-sensor scan</code> on an enrolled host or click <strong>Run Scan</strong> on an online daemon sensor.
              </div>
            ) : (
              <div className={`${CARD} overflow-hidden`}>
                <div
                  role="region"
                  tabIndex={0}
                  aria-labelledby={runsTableCaptionId}
                  className="overflow-x-auto w-full"
                >
                  <table className="table-stack w-full text-left text-xs mono sm:min-w-[780px]">
                    <caption className="sr-only">Recent internal network scan runs</caption>
                    <thead>
                      <tr className="border-b border-line bg-inset/40 text-soft text-[11px]">
                        <th scope="col" className="py-3 px-4 font-medium">Sensor / Mode</th>
                        <th scope="col" className="py-3 px-4 font-medium">Status</th>
                        <th scope="col" className="py-3 px-4 font-medium">Target Scope</th>
                        <th scope="col" className="py-3 px-4 font-medium">Discovered</th>
                        <th scope="col" className="py-3 px-4 font-medium">Findings</th>
                        <th scope="col" className="py-3 px-4 font-medium">Timestamp</th>
                        <th scope="col" className="py-3 px-4 font-medium text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line/60">
                      {overview.recent_runs.map(run => {
                        const chip = RUN_CHIP[run.status] || RUN_CHIP.queued;
                        const cidrs = run.effective_cidrs.length > 0 ? run.effective_cidrs : run.requested_cidrs;
                        const canCancel = isAdmin && !suspended && (run.status === 'queued' || run.status === 'running');
                        const runLabel = `${run.sensor_name || 'Sensor'} run from ${fmtTimeZone(run.completed_at || run.started_at || run.requested_at, zone)}`;
                        return (
                          <tr key={run.id} className="hover:bg-inset/30 transition-colors">
                            <td className="py-3 px-4 stack-title">
                              <div className="font-medium text-ink">{run.sensor_name || 'Sensor'}</div>
                              <div className="text-[11px] text-soft">
                                {run.trigger_mode === 'cli_oneshot' ? 'CLI one-shot' : 'Dashboard queued'}
                              </div>
                            </td>
                            <td data-label="Status" className="py-3 px-4">
                              <div className="space-y-1">
                                <StatusChip level={chip.level}>{chip.label}</StatusChip>
                                {run.status === 'running' && (
                                  <div className="space-y-1 max-w-[160px]">
                                    <div
                                      className="h-1.5 w-full rounded-full bg-inset overflow-hidden border border-line/60"
                                      role="progressbar"
                                      aria-label={`Scan progress for ${run.sensor_name || 'sensor'}`}
                                      aria-valuemin={0}
                                      aria-valuemax={100}
                                      aria-valuenow={Math.min(100, Math.max(0, run.progress?.percent ?? 0))}
                                    >
                                      <div
                                        className="h-full bg-accent transition-all duration-300"
                                        style={{ width: `${Math.min(100, Math.max(4, run.progress?.percent ?? 4))}%` }}
                                      />
                                    </div>
                                    <div className="text-[10px] text-soft truncate">
                                      {PROGRESS_PHASE_LABELS[run.progress?.phase || ''] || 'Starting'}
                                      {typeof run.progress?.percent === 'number' ? ` · ${run.progress.percent}%` : ''}
                                    </div>
                                  </div>
                                )}
                              </div>
                            </td>
                            <td data-label="Target Scope" className="py-3 px-4">
                              <div className="flex flex-wrap gap-1 max-w-[200px]">
                                {cidrs.slice(0, 3).map(c => (
                                  <span key={c} className="tag text-[10px]">{c}</span>
                                ))}
                                {cidrs.length > 3 && <span className="tag text-[10px]">+{cidrs.length - 3}</span>}
                                {cidrs.length === 0 && <span className="text-soft">—</span>}
                              </div>
                            </td>
                            <td data-label="Discovered" className="py-3 px-4 text-soft">
                              {run.hosts_discovered}/{run.hosts_targeted} hosts · {run.open_ports_count} ports
                            </td>
                            <td data-label="Findings" className="py-3 px-4">
                              {run.status === 'running' ? (
                                <span className="text-soft">
                                  {(run.progress?.findings_so_far ?? 0) > 0
                                    ? `${run.progress?.findings_so_far} detected so far`
                                    : 'Scanning…'}
                                </span>
                              ) : (
                                <>
                                  <span className="text-bad font-medium">{run.findings_summary.critical}C</span>
                                  {' · '}
                                  <span className="text-warn font-medium">{run.findings_summary.high}H</span>
                                  {' · '}
                                  <span className="text-soft">{run.findings_summary.medium}M</span>
                                  {run.truncated && (
                                    <span className="ml-1.5 tag text-[9px] text-warn" title="Payload truncated at 1.8 MB / 1000 findings">
                                      TRUNCATED
                                    </span>
                                  )}
                                </>
                              )}
                            </td>
                            <td data-label="Timestamp" className="py-3 px-4 text-soft">
                              {fmtTimeZone(run.completed_at || run.started_at || run.requested_at, zone)}
                            </td>
                            <td data-label="Action" className="py-3 px-4">
                              <div className="flex items-center justify-end gap-1.5">
                                {canCancel && (
                                  <button
                                    type="button"
                                    disabled={busyRunId === run.id}
                                    onClick={() => handleCancelRun(run)}
                                    aria-label={`Cancel ${runLabel}`}
                                    className="btn-mini text-bad border-bad/30 hover:bg-bad/10 inline-flex items-center gap-1"
                                  >
                                    <XCircle size={11} aria-hidden="true" />
                                    <span>CANCEL</span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => openRunDetail(run.id)}
                                  aria-label={`Inspect ${runLabel}`}
                                  className="btn-mini"
                                >
                                  INSPECT
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>
        </div>
      )}

      {/* ── DRAWER 4: RUN DETAIL INSPECTOR ─────────────────────────────────── */}
      <Drawer
        open={runDrawerId !== null}
        onClose={closeRunDetail}
        eyebrow="SCAN RUN DETAIL"
        title={runDetail ? `${runDetail.run.sensor_name || 'Sensor'} · ${RUN_CHIP[runDetail.run.status].label}` : 'Loading run…'}
        icon={<Server size={16} />}
        size="xl"
      >
        {runDetailLoading || !runDetail ? (
          <p className="text-xs mono text-soft">Loading run inventory and findings…</p>
        ) : (
          <div className="space-y-5">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs mono">
              <div className="p-3 rounded-md border border-line bg-inset/40">
                <p className="text-soft text-[10px]">STATUS</p>
                <div className="mt-1">
                  <StatusChip level={RUN_CHIP[runDetail.run.status].level}>
                    {RUN_CHIP[runDetail.run.status].label}
                  </StatusChip>
                </div>
              </div>
              <div className="p-3 rounded-md border border-line bg-inset/40">
                <p className="text-soft text-[10px]">HOSTS</p>
                <p className="mt-1 text-ink font-medium">
                  {runDetail.run.hosts_discovered} / {runDetail.run.hosts_targeted}
                </p>
              </div>
              <div className="p-3 rounded-md border border-line bg-inset/40">
                <p className="text-soft text-[10px]">OPEN PORTS</p>
                <p className="mt-1 text-ink font-medium">{runDetail.run.open_ports_count}</p>
              </div>
              <div className="p-3 rounded-md border border-line bg-inset/40">
                <p className="text-soft text-[10px]">FINDINGS</p>
                <p className="mt-1 text-ink font-medium">
                  {runDetail.run.status === 'running'
                    ? (runDetail.run.progress?.findings_so_far ?? runDetail.run.findings_summary.total)
                    : runDetail.run.findings_summary.total}
                </p>
              </div>
            </div>

            {(runDetail.run.status === 'queued' || runDetail.run.status === 'running') && (() => {
              const prog = runDetail.run.progress || {};
              const pct = Math.min(100, Math.max(0, prog.percent ?? 0));
              const phaseLabel =
                runDetail.run.status === 'queued'
                  ? 'Queued — waiting for sensor to claim (polls every ~20s)'
                  : PROGRESS_PHASE_LABELS[prog.phase || ''] || 'Initializing scan…';
              const canCancelHere = isAdmin && !suspended;
              return (
                <div className="rounded-md border border-accent/40 bg-accent/5 p-4 space-y-3" aria-live="polite">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <p className="eyebrow text-accent flex items-center gap-1.5">
                        <RefreshCw size={11} className="animate-spin" aria-hidden="true" />
                        LIVE SCAN PROGRESS
                      </p>
                      <p className="text-xs font-medium text-ink">
                        {phaseLabel}
                        {runDetail.run.status === 'running' && ` (${pct}%)`}
                      </p>
                    </div>
                    {canCancelHere && (
                      <button
                        type="button"
                        disabled={busyRunId === runDetail.run.id}
                        onClick={() => handleCancelRun(runDetail.run)}
                        className="btn-mini text-bad border-bad/30 hover:bg-bad/10 inline-flex items-center gap-1"
                      >
                        <XCircle size={11} aria-hidden="true" />
                        <span>CANCEL SCAN</span>
                      </button>
                    )}
                  </div>

                  {runDetail.run.status === 'running' && (
                    <>
                      <div
                        className="h-2 w-full rounded-full bg-inset overflow-hidden border border-line"
                        role="progressbar"
                        aria-label="Live scan progress"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={pct}
                      >
                        <div
                          className="h-full bg-accent transition-all duration-300"
                          style={{ width: `${Math.max(3, pct)}%` }}
                        />
                      </div>

                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] mono text-soft">
                        {(prog.probes_total ?? 0) > 0 && (
                          <span>
                            Probes: <strong className="text-ink">{prog.probes_completed ?? 0}</strong> / {prog.probes_total}
                          </span>
                        )}
                        {prog.current_target && (
                          <span>
                            Current target: <strong className="text-ink">{prog.current_target}</strong>
                          </span>
                        )}
                        {prog.updated_at && (
                          <span>Updated {fmtTimeZone(prog.updated_at, zone)}</span>
                        )}
                      </div>

                      {prog.recent_events && prog.recent_events.length > 0 && (
                        <div className="space-y-1">
                          <p className="text-[10px] mono uppercase tracking-wider text-soft">Live Activity</p>
                          <pre className="p-2.5 rounded-md border border-line bg-inset text-[11px] mono max-h-40 overflow-y-auto whitespace-pre-wrap break-all leading-relaxed text-ink">
                            {prog.recent_events.join('\n')}
                          </pre>
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })()}

            {runDetail.run.error_message && (
              <div className="p-3 rounded-md border border-bad/40 bg-bad/10 text-xs text-bad">
                <strong>Error:</strong> {runDetail.run.error_message}
              </div>
            )}

            {runDetail.run.truncated && (
              <div className="p-3 rounded-md border border-warn/40 bg-warn/10 text-xs text-soft">
                <strong className="text-warn">Report truncated:</strong> {runDetail.run.total_findings_before_truncation} total findings exceeded the per-run payload limit; highest-severity findings were preserved and automatic finding resolution was safely skipped for this run.
              </div>
            )}

            <div className="text-xs mono space-y-1.5">
              <p className="text-soft">
                Effective CIDRs:{' '}
                <span className="text-ink">
                  {(runDetail.run.effective_cidrs.length > 0 ? runDetail.run.effective_cidrs : runDetail.run.requested_cidrs).join(', ') || '—'}
                </span>
              </p>
              {runDetail.run.effective_ports.length > 0 && (
                <p className="text-soft">
                  Probed Ports ({runDetail.run.effective_ports.length}):{' '}
                  <span className="text-ink">{runDetail.run.effective_ports.join(', ')}</span>
                </p>
              )}
              <p className="text-soft">
                Completed:{' '}
                <span className="text-ink">{fmtTimeZone(runDetail.run.completed_at, zone)}</span>
              </p>
            </div>

            <div className="space-y-2">
              <h3 className="eyebrow">FINDINGS OBSERVED IN THIS RUN ({runDetail.findings.length})</h3>
              {runDetail.findings.length === 0 ? (
                <p className="text-xs mono text-soft">No findings currently reference this run as their latest observation.</p>
              ) : (
                <div className="space-y-2">
                  {runDetail.findings.map(f => {
                    const stChip = FINDING_STATUS_CHIP[f.status];
                    return (
                      <div key={f.id} className="p-3 rounded-md border border-line bg-inset/40 flex flex-wrap items-center justify-between gap-2">
                        <div className="space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <StatusChip level={SEV_CHIP[f.severity]}>{f.severity.toUpperCase()}</StatusChip>
                            <StatusChip level={stChip.level}>{stChip.label}</StatusChip>
                            <span className="text-xs font-medium text-ink">{f.title}</span>
                          </div>
                          <p className="text-[11px] mono text-soft">
                            {f.check_id} · {f.host_ip}:{f.port}/{f.protocol} {f.hostname ? `(${f.hostname})` : ''}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => openFindingDetail(f, runDetail.run.id)}
                          aria-label={`Inspect ${f.title} on ${f.host_ip}:${f.port}`}
                          className="btn-mini"
                        >
                          DETAILS
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {runDetail.run.hosts && runDetail.run.hosts.length > 0 && (
              <div className="space-y-2">
                <h3 className="eyebrow">DISCOVERED HOSTS ({runDetail.run.hosts.length})</h3>
                <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                  {runDetail.run.hosts.map(host => (
                    <div key={host.ip} className="p-3 rounded-md border border-line bg-inset/30 text-xs mono space-y-1.5">
                      <div className="font-medium text-ink">
                        {host.ip} {host.hostname && <span className="text-soft font-normal">({host.hostname})</span>}
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {host.open_ports.map(p => (
                          <span key={`${host.ip}-${p.protocol}-${p.port}`} className="tag text-[10px]">
                            {p.port}/{p.service || p.protocol}
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </Drawer>
    </>
  );
}
