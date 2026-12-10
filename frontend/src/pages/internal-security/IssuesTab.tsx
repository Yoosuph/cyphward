import { useId } from 'react';
import { ArrowLeft, Search, ShieldAlert, ShieldCheck } from 'lucide-react';
import Drawer from '../../components/Drawer';
import StatusChip from '../../components/StatusChip';
import { EmptyPanel, ErrorPanel } from '../../components/ui/StatePanels';
import type {
  NetworkFindingCategory,
  NetworkFindingSeverity,
  NetworkFindingStatus,
  NetworkScannerOverview,
} from '../../lib/api';
import { FIELD_BOX, FIELD_LABEL, fmtTimeZone } from '../compliance/shared';
import { CARD, CATEGORY_LABELS, FINDINGS_PAGE_SIZE, FINDING_STATUS_CHIP, SEV_CHIP } from './shared';
import type { InternalSecurityData } from './useInternalSecurityData';

/** Issues tab: findings filters, findings table with pagination, and the finding detail drawer. */
export default function IssuesTab({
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
  const {
    findingsData,
    findingsLoading,
    findingsError,
    loadFindings,
    fStatus,
    setFStatus,
    fSeverity,
    setFSeverity,
    fCategory,
    setFCategory,
    fSensorId,
    setFSensorId,
    fQueryInput,
    setFQueryInput,
    fOffset,
    setFOffset,
    activeFinding,
    returnToRunId,
    acceptNote,
    setAcceptNote,
    updatingFinding,
    openFindingDetail,
    closeFindingDetail,
    handleFindingStatus,
    openRunDetail,
  } = data;

  // Accessible IDs
  const searchInputId = useId();
  const acceptNoteId = useId();
  const findingsTableCaptionId = useId();

  const findingsTotal = findingsData?.total ?? 0;
  const findingsStart = findingsTotal === 0 ? 0 : fOffset + 1;
  const findingsEnd = Math.min(fOffset + (findingsData?.findings.length ?? 0), findingsTotal);

  return (
    <>
      {/* ── TAB 2: FINDINGS ────────────────────────────────────────────────── */}
      {active && (
        <section
          id="ns-panel-issues"
          role="tabpanel"
          aria-labelledby="ns-tab-issues"
          tabIndex={0}
          className="space-y-4 focus:outline-none"
        >
          <h2 className="sr-only">Internal Network Findings</h2>
          <div className={`${CARD} p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3`}>
            <div>
              <label htmlFor={searchInputId} className={FIELD_LABEL}>Search</label>
              <div className="relative">
                <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-soft pointer-events-none" aria-hidden="true" />
                <input
                  id={searchInputId}
                  type="search"
                  maxLength={100}
                  value={fQueryInput}
                  onChange={e => setFQueryInput(e.target.value)}
                  placeholder="IP, hostname, check ID..."
                  className={`${FIELD_BOX} pl-8`}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
              </div>
            </div>

            <div>
              <label htmlFor="ns-filter-status" className={FIELD_LABEL}>Status</label>
              <select
                id="ns-filter-status"
                value={fStatus}
                onChange={e => setFStatus(e.target.value as NetworkFindingStatus | 'all')}
                className={FIELD_BOX}
              >
                <option value="open">Open</option>
                <option value="accepted">Accepted Risk</option>
                <option value="resolved">Resolved</option>
                <option value="all">All Statuses</option>
              </select>
            </div>

            <div>
              <label htmlFor="ns-filter-severity" className={FIELD_LABEL}>Severity</label>
              <select
                id="ns-filter-severity"
                value={fSeverity}
                onChange={e => setFSeverity(e.target.value as NetworkFindingSeverity | '')}
                className={FIELD_BOX}
              >
                <option value="">All Severities</option>
                <option value="critical">Critical</option>
                <option value="high">High</option>
                <option value="medium">Medium</option>
                <option value="low">Low</option>
                <option value="info">Info</option>
              </select>
            </div>

            <div>
              <label htmlFor="ns-filter-category" className={FIELD_LABEL}>Category</label>
              <select
                id="ns-filter-category"
                value={fCategory}
                onChange={e => setFCategory(e.target.value as NetworkFindingCategory | '')}
                className={FIELD_BOX}
              >
                <option value="">All Categories</option>
                <option value="active_directory">Active Directory</option>
                <option value="exposed_services">Exposed Services</option>
                <option value="remote_access">Remote Access</option>
                <option value="internal_tls">Internal TLS</option>
              </select>
            </div>

            <div>
              <label htmlFor="ns-filter-sensor" className={FIELD_LABEL}>Sensor</label>
              <select
                id="ns-filter-sensor"
                value={fSensorId}
                onChange={e => setFSensorId(e.target.value)}
                className={FIELD_BOX}
              >
                <option value="">All Sensors</option>
                {overview.sensors.map(s => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </div>
          </div>

          {findingsData === null && findingsError && !findingsLoading ? (
            // The first load failed: say so and offer a retry, never the skeleton or the empty state.
            <ErrorPanel
              title="Could not load internal findings"
              message={findingsError}
              onRetry={() => void loadFindings()}
            />
          ) : findingsData === null ? (
            // Findings have never loaded: keep the skeleton rather than flash the empty state.
            <div className={`${CARD} p-8 text-center text-xs mono text-soft`}>Loading internal findings…</div>
          ) : findingsData.findings.length === 0 ? (
            <EmptyPanel
              icon={<ShieldCheck size={22} />}
              title="No internal findings match these filters"
              help="Run a scan from any enrolled cyphward-sensor or relax the filters above."
            />
          ) : (
            <div className="space-y-3">
              <div className={`${CARD} overflow-hidden`}>
                <div
                  role="region"
                  tabIndex={0}
                  aria-labelledby={findingsTableCaptionId}
                  className="overflow-x-auto w-full"
                >
                  <table className="table-stack w-full text-left text-xs mono sm:min-w-[820px]">
                    <caption id={findingsTableCaptionId} className="sr-only">
                      Internal network security findings
                    </caption>
                    <thead>
                      <tr className="border-b border-line bg-inset/40 text-soft text-[11px]">
                        <th scope="col" className="py-3 px-4 font-medium">Severity</th>
                        <th scope="col" className="py-3 px-4 font-medium">Finding</th>
                        <th scope="col" className="py-3 px-4 font-medium">Target Host</th>
                        <th scope="col" className="py-3 px-4 font-medium">Category</th>
                        <th scope="col" className="py-3 px-4 font-medium">Status</th>
                        <th scope="col" className="py-3 px-4 font-medium">Last Seen</th>
                        <th scope="col" className="py-3 px-4 font-medium text-right">Details</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line/60">
                      {findingsData.findings.map(finding => {
                        const statusChip = FINDING_STATUS_CHIP[finding.status];
                        return (
                          <tr key={finding.id} className="hover:bg-inset/30 transition-colors">
                            <td data-label="Severity" className="py-3 px-4">
                              <StatusChip level={SEV_CHIP[finding.severity]}>
                                {finding.severity.toUpperCase()}
                              </StatusChip>
                            </td>
                            <td className="py-3 px-4 stack-title">
                              <div className="font-medium text-ink">{finding.title}</div>
                              <div className="text-[11px] text-soft mt-0.5">
                                {finding.check_id} · {finding.sensor_name || 'Sensor'}
                              </div>
                            </td>
                            <td data-label="Target Host" className="py-3 px-4">
                              <div className="text-ink">{finding.host_ip}:{finding.port}/{finding.protocol}</div>
                              {finding.hostname && (
                                <div className="text-[11px] text-soft">{finding.hostname}</div>
                              )}
                            </td>
                            <td data-label="Category" className="py-3 px-4">
                              <span className="tag text-[10px]">{CATEGORY_LABELS[finding.category]}</span>
                            </td>
                            <td data-label="Status" className="py-3 px-4">
                              <StatusChip level={statusChip.level}>{statusChip.label}</StatusChip>
                            </td>
                            <td data-label="Last Seen" className="py-3 px-4 text-soft">
                              {fmtTimeZone(finding.last_seen_at, zone)}
                            </td>
                            <td data-label="Details" className="py-3 px-4 text-right">
                              <button
                                type="button"
                                onClick={() => openFindingDetail(finding, null)}
                                aria-label={`Inspect ${finding.title} on ${finding.host_ip}:${finding.port}`}
                                className="btn-mini"
                              >
                                INSPECT
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-xs mono text-soft px-1">
                <span aria-live="polite">
                  Showing {findingsStart}–{findingsEnd} of {findingsTotal} finding{findingsTotal === 1 ? '' : 's'}
                </span>
                {findingsTotal > FINDINGS_PAGE_SIZE && (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={fOffset === 0 || findingsLoading}
                      onClick={() => setFOffset(prev => Math.max(0, prev - FINDINGS_PAGE_SIZE))}
                      className="btn-mini"
                    >
                      PREVIOUS
                    </button>
                    <button
                      type="button"
                      disabled={fOffset + FINDINGS_PAGE_SIZE >= findingsTotal || findingsLoading}
                      onClick={() => setFOffset(prev => prev + FINDINGS_PAGE_SIZE)}
                      className="btn-mini"
                    >
                      NEXT
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {/* ── DRAWER 5: FINDING DETAIL & ACCEPT RISK WORKFLOW ────────────────── */}
      <Drawer
        open={activeFinding !== null}
        onClose={closeFindingDetail}
        eyebrow={activeFinding ? `${activeFinding.check_id} · ${CATEGORY_LABELS[activeFinding.category]}` : 'FINDING'}
        title={activeFinding?.title || 'Finding Detail'}
        icon={<ShieldAlert size={16} />}
        size="lg"
      >
        {activeFinding && (
          <div className="space-y-5">
            {returnToRunId && (
              <button
                type="button"
                onClick={() => openRunDetail(returnToRunId)}
                className="btn-mini inline-flex items-center gap-1.5"
              >
                <ArrowLeft size={12} aria-hidden="true" />
                <span>BACK TO RUN DETAIL</span>
              </button>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <StatusChip level={SEV_CHIP[activeFinding.severity]}>
                {activeFinding.severity.toUpperCase()}
              </StatusChip>
              <StatusChip level={FINDING_STATUS_CHIP[activeFinding.status].level}>
                {FINDING_STATUS_CHIP[activeFinding.status].label}
              </StatusChip>
              <span className="tag text-[11px]">
                {activeFinding.host_ip}:{activeFinding.port}/{activeFinding.protocol}
              </span>
              {activeFinding.hostname && <span className="tag text-[11px]">{activeFinding.hostname}</span>}
            </div>

            <div className="space-y-1.5">
              <h3 className="eyebrow">WHAT WAS OBSERVED</h3>
              <p className="text-sm text-ink leading-relaxed">{activeFinding.description}</p>
            </div>

            <div className="space-y-1.5">
              <h3 className="eyebrow">REMEDIATION</h3>
              <p className="text-sm text-soft leading-relaxed">{activeFinding.remediation}</p>
            </div>

            <div className="space-y-1.5">
              <h3 className="eyebrow">PROTOCOL EVIDENCE</h3>
              <pre className="p-3 rounded-md border border-line bg-inset text-[11px] mono overflow-x-auto whitespace-pre-wrap break-all">
                {JSON.stringify(activeFinding.evidence, null, 2)}
              </pre>
            </div>

            <div className="text-[11px] mono text-soft grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2 border-t border-line">
              <div>First seen: {fmtTimeZone(activeFinding.first_seen_at, zone)}</div>
              <div>Last seen: {fmtTimeZone(activeFinding.last_seen_at, zone)}</div>
              {activeFinding.resolved_at && <div>Resolved: {fmtTimeZone(activeFinding.resolved_at, zone)}</div>}
              {activeFinding.accepted_at && <div>Accepted: {fmtTimeZone(activeFinding.accepted_at, zone)}</div>}
            </div>

            {activeFinding.accepted_note && (
              <div className="p-3 rounded-md border border-warn/30 bg-warn/10 text-xs">
                <strong className="text-ink">Accepted Risk Note:</strong>{' '}
                <span className="text-soft">{activeFinding.accepted_note}</span>
              </div>
            )}

            {isAdmin && !suspended && (
              <div className="space-y-3 pt-3 border-t border-line">
                <h3 className="eyebrow">MANAGE FINDING</h3>
                <div>
                  <label htmlFor={acceptNoteId} className={FIELD_LABEL}>
                    Risk acceptance note (optional)
                  </label>
                  <textarea
                    id={acceptNoteId}
                    rows={2}
                    maxLength={500}
                    value={acceptNote}
                    onChange={e => setAcceptNote(e.target.value)}
                    placeholder="Document compensating controls or target fix date..."
                    className={FIELD_BOX}
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {activeFinding.status !== 'accepted' && (
                    <button
                      type="button"
                      disabled={updatingFinding}
                      onClick={() => handleFindingStatus('accepted')}
                      className="btn btn-ghost text-xs"
                    >
                      ACCEPT RISK
                    </button>
                  )}
                  {activeFinding.status !== 'resolved' && (
                    <button
                      type="button"
                      disabled={updatingFinding}
                      onClick={() => handleFindingStatus('resolved')}
                      className="btn btn-ghost text-xs"
                    >
                      MARK RESOLVED
                    </button>
                  )}
                  {activeFinding.status !== 'open' && (
                    <button
                      type="button"
                      disabled={updatingFinding}
                      onClick={() => handleFindingStatus('open')}
                      className="btn btn-solid text-xs"
                    >
                      REOPEN FINDING
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </Drawer>
    </>
  );
}
