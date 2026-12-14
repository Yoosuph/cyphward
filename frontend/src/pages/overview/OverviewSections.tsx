import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  Cloud,
  Compass,
  Cpu,
  Lock,
  Scale,
  ShieldAlert,
} from 'lucide-react';
import type {
  ComplianceOverview,
  NetworkScannerOverview,
  PostureOverview,
  ReviewerGrant,
} from '../../lib/api';
import type { OverviewData, Scan } from '../../types';
import {
  formatRelativeAge,
  hasFullComplianceAccess,
  latestCloudCheckTime,
  latestInternalScan,
  planIncludesScaleModules,
  resolveEffectivePlan,
  summarizeComplianceGroups,
  summarizeReviewerGrant,
  type NextStepAction,
} from './overviewModel';

const SCAN_STAGES = [
  'discovery',
  'dns',
  'http',
  'ports',
  'tls',
  'nuclei',
  'security_checks',
  'normalization',
  'scoring',
  'ai_analysis',
] as const;

function postureChipTone(statusColor?: string | null): string {
  if (statusColor === 'ok') return 'ov-chip--ok';
  if (statusColor === 'warn') return 'ov-chip--warn';
  if (statusColor === 'accent') return 'ov-chip--bad';
  return '';
}

function CompactScoreRing({ score, max }: { score: number; max: number }) {
  const size = 54;
  const stroke = 5.5;
  const r = (size - stroke) / 2;
  const cx = size / 2;
  const cy = size / 2;
  const circumference = 2 * Math.PI * r;
  const pct = Math.max(0, Math.min(1, max > 0 ? score / max : 0));
  const tone = pct > 0.75 ? 'var(--ok)' : pct >= 0.6 ? 'var(--warn)' : 'var(--accent)';

  return (
    <div className="ov-mini-ring" aria-hidden="true">
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        <circle cx={cx} cy={cy} r={r} fill="none" stroke="var(--line)" strokeWidth={stroke} />
        <circle
          cx={cx}
          cy={cy}
          r={r}
          fill="none"
          stroke={tone}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - pct)}
          transform={`rotate(-90 ${cx} ${cy})`}
        />
      </svg>
    </div>
  );
}

export function NextStepStrip({
  step,
  onOpenScanModal,
  onStartTour,
}: {
  step: NextStepAction | null;
  onOpenScanModal: () => void;
  onStartTour: () => void;
}) {
  if (!step) return null;

  const isOnboarding = step.mode === 'onboarding';
  const pct =
    step.progressDone != null && step.progressTotal
      ? Math.round((step.progressDone / step.progressTotal) * 100)
      : null;

  return (
    <section
      className="ov-next-strip"
      data-tour={isOnboarding ? 'checklist' : 'next-step'}
      aria-labelledby="ov-next-step-title"
    >
      <div className="ov-next-copy">
        <p className="ov-next-eyebrow">{step.eyebrow}</p>
        <h2 id="ov-next-step-title" className="ov-next-title">
          {step.title}
        </h2>
        <p className="ov-next-detail">{step.detail}</p>
        {pct !== null && (
          <div className="ov-next-progress" aria-hidden="true">
            <span style={{ width: `${pct}%` }} />
          </div>
        )}
      </div>

      <div className="ov-next-actions">
        {isOnboarding && (
          <button type="button" className="ov-next-btn" onClick={onStartTour}>
            <Compass size={13} aria-hidden="true" />
            <span>TAKE THE TOUR</span>
          </button>
        )}

        {step.adminOnlyNote ? (
          <span className="ov-chip">ASK A WORKSPACE ADMIN</span>
        ) : step.ctaLabel && step.ctaKind === 'open_scan_modal' ? (
          <button type="button" className="ov-next-btn ov-next-btn--primary" onClick={onOpenScanModal}>
            <span>{step.ctaLabel}</span>
            <ArrowRight size={13} aria-hidden="true" />
          </button>
        ) : step.ctaLabel && step.ctaTo ? (
          <Link
            to={step.ctaTo}
            className={`ov-next-btn ${isOnboarding ? 'ov-next-btn--primary' : ''}`}
          >
            <span>{step.ctaLabel}</span>
            <ArrowRight size={13} aria-hidden="true" />
          </Link>
        ) : null}
      </div>
    </section>
  );
}

export function ExecutiveKpiGrid({
  data,
  compliance,
  verifiedCount,
}: {
  data: OverviewData;
  compliance: ComplianceOverview | null;
  verifiedCount: number;
}) {
  const { score, max_score, grade, posture_label, status_color, trend, counts, organization, assessed, assessment } = data;
  const hasScore = typeof score === 'number' && Number.isFinite(score);
  const scopeLabel = data.scope_label?.trim() || null;
  const domainCoverageLine = data.domain_coverage_line?.trim() || null;
  const nucleiLabel = assessment?.coverage?.version === 2 ? assessment.coverage.nuclei?.label?.trim() || null : null;

  const totalFindings = counts.total_findings ?? 0;
  const denomFindings = Math.max(1, totalFindings);
  const lowAndInfo = (counts.low ?? 0) + (counts.info ?? 0);
  const domainsCount = organization.domains_count ?? 0;

  const readiness = compliance?.readiness ?? null;
  const readinessApplicable = readiness ? Math.max(1, readiness.applicable) : 1;
  const presentPct = readiness ? (readiness.present / readinessApplicable) * 100 : 0;
  const gapPct = readiness ? (readiness.gap / readinessApplicable) * 100 : 0;

  return (
    <div className="ov-kpi-grid">
      {/* 1. Security Score */}
      <article className="ov-kpi-card" data-tour="score" aria-labelledby="ov-kpi-score-label">
        <div>
          <div className="ov-kpi-head">
            <h2 id="ov-kpi-score-label" className="ov-kpi-label">
              SECURITY SCORE
            </h2>
            <span className="ov-chip">
              {grade ? `${grade} RATING` : assessment?.coverage?.state === 'partial' ? 'PARTIAL' : 'NO RATING'}
            </span>
          </div>

          <div className="ov-kpi-main mt-2">
            <div className="min-w-0">
              {hasScore ? (
                <div className="flex items-baseline flex-wrap">
                  <span className="ring-num ov-kpi-num">{score.toFixed(1)}</span>
                  <span className="ov-kpi-unit">/ {max_score}</span>
                </div>
              ) : (
                <div>
                  <span className="ov-kpi-num">—</span>
                  <span className="block text-[10px] mono text-soft tracking-wider mt-1">NO SCORE YET</span>
                </div>
              )}
            </div>

            {hasScore && <CompactScoreRing score={score} max={max_score} />}
          </div>

          <div className="ov-kpi-badges">
            <span className={`ov-chip ov-chip--wrap ${postureChipTone(status_color)}`}>
              {posture_label}
              {grade && scopeLabel ? ' · within declared scope' : ''}
            </span>
            {assessed && trend != null && trend !== 0 && (
              <span className={`ov-chip ov-chip--wrap ${trend > 0 ? 'ov-chip--ok' : 'ov-chip--bad'}`}>
                {trend > 0 ? '▲ +' : '▼ '}
                {trend.toFixed(1)} pts this week
              </span>
            )}
          </div>
        </div>

        <div>
          <p className="ov-kpi-foot">
            {assessed
              ? assessment?.completed_at
                ? `Last scan ${new Date(assessment.completed_at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`
                : 'Score from your latest scan'
              : assessment
              ? 'Not enough evidence for a score yet.'
              : 'Run your first scan to get a score.'}
          </p>

          {!grade && domainCoverageLine && (
            <p className="text-[11px] mono text-soft mt-1 break-words">{domainCoverageLine}</p>
          )}

          {(assessment || nucleiLabel) && (
            <details className="score-details !mt-2.5 !pt-2">
              <summary className="!text-left">What this score covers</summary>
              <div className="space-y-1.5">
                {grade && domainCoverageLine && <p>{domainCoverageLine}</p>}
                {data.risk_points != null && (
                  <p>
                    {data.risk_points} risk {data.risk_points === 1 ? 'point' : 'points'} across {totalFindings} open{' '}
                    {totalFindings === 1 ? 'finding' : 'findings'}.
                  </p>
                )}
                {grade ? (
                  <p>
                    The grade applies to the checks we declare: SPF, DMARC, HTTP headers, TLS certificates and open ports on each verified domain.
                  </p>
                ) : (
                  <p>
                    Known-risk scores reflect recorded open findings. Partial coverage does not establish whole-organization security.
                  </p>
                )}
                {nucleiLabel && <p>{nucleiLabel}</p>}
              </div>
            </details>
          )}
        </div>
      </article>

      {/* 2. Critical Issues */}
      <Link
        to="/findings?severity=critical"
        className="ov-kpi-card ov-kpi-card--interactive ov-kpi-card--critical"
      >
        <div>
          <div className="ov-kpi-head">
            <h2 className={`ov-kpi-label ${counts.critical > 0 ? 'ov-kpi-label--accent' : ''}`}>
              CRITICAL ISSUES
            </h2>
            <ShieldAlert
              size={15}
              className={counts.critical > 0 ? 'text-accent' : 'text-soft'}
              aria-hidden="true"
            />
          </div>
          <div className="mt-2">
            <span className={`ov-kpi-num ${counts.critical > 0 ? 'ov-kpi-num--accent' : ''}`}>
              {counts.critical}
            </span>
          </div>
        </div>

        <div className="space-y-1.5">
          <p className="ov-kpi-foot">
            {counts.critical > 0 ? 'Fix these first' : 'Nothing urgent'} · Across {domainsCount}{' '}
            {domainsCount === 1 ? 'domain' : 'domains'}
          </p>
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <span className={`ov-kpi-link ${counts.critical > 0 ? 'ov-kpi-link--accent' : ''}`}>
              Review issues <ArrowUpRight size={11} aria-hidden="true" />
            </span>
            <span className="text-[10.5px] mono text-soft inline-flex items-center gap-1">
              {verifiedCount > 0 ? (
                <>
                  <CheckCircle2 size={10} className="text-ok shrink-0" aria-hidden="true" />
                  {verifiedCount} verified
                </>
              ) : (
                'Verification needed'
              )}
            </span>
          </div>
        </div>
      </Link>

      {/* 3. Open Issues + 5-segment severity bar */}
      <Link to="/findings" className="ov-kpi-card ov-kpi-card--interactive">
        <div>
          <div className="ov-kpi-head">
            <h2 className="ov-kpi-label">OPEN ISSUES</h2>
            <AlertTriangle size={15} className="text-soft" aria-hidden="true" />
          </div>
          <div className="mt-2">
            <span className="ov-kpi-num">{totalFindings}</span>
          </div>
        </div>

        <div className="space-y-2">
          <div className="ov-seg-track" aria-hidden="true">
            {counts.critical > 0 && (
              <span className="ov-seg ov-seg--accent" style={{ width: `${(counts.critical / denomFindings) * 100}%` }} />
            )}
            {counts.high > 0 && (
              <span className="ov-seg ov-seg--warn" style={{ width: `${(counts.high / denomFindings) * 100}%` }} />
            )}
            {counts.medium > 0 && (
              <span className="ov-seg ov-seg--med" style={{ width: `${(counts.medium / denomFindings) * 100}%` }} />
            )}
            {lowAndInfo > 0 && (
              <span className="ov-seg ov-seg--low" style={{ width: `${(lowAndInfo / denomFindings) * 100}%` }} />
            )}
          </div>
          <p className="ov-kpi-foot mono text-[11px]">
            {counts.critical} Crit · {counts.high} High · {counts.medium} Med · {lowAndInfo} Low
          </p>
        </div>
      </Link>

      {/* 4. NDPA Readiness */}
      <Link to="/comply" className="ov-kpi-card ov-kpi-card--interactive">
        <div>
          <div className="ov-kpi-head">
            <h2 className="ov-kpi-label">NDPA READINESS</h2>
            <Scale size={15} className="text-soft" aria-hidden="true" />
          </div>
          <div className="mt-2">
            {readiness ? (
              <div className="flex items-baseline flex-wrap">
                <span className="ov-kpi-num">{readiness.with_evidence}</span>
                <span className="ov-kpi-unit">/ {readiness.applicable} have evidence</span>
              </div>
            ) : (
              <span className="ov-kpi-num">—</span>
            )}
          </div>
        </div>

        <div className="space-y-2">
          {readiness ? (
            <>
              <div className="ov-seg-track" aria-hidden="true">
                {presentPct > 0 && <span className="ov-seg ov-seg--ok" style={{ width: `${presentPct}%` }} />}
                {gapPct > 0 && <span className="ov-seg ov-seg--accent" style={{ width: `${gapPct}%` }} />}
              </div>
              <p className="ov-kpi-foot text-[11px]">
                <span className="mono">
                  {readiness.present} present · {readiness.gap} {readiness.gap === 1 ? 'gap' : 'gaps'}
                </span>{' '}
                · Not a legal verdict
              </p>
            </>
          ) : (
            <p className="ov-kpi-foot">
              Review recorded NDPA readiness evidence · Not a legal verdict
            </p>
          )}
        </div>
      </Link>
    </div>
  );
}

export function ProductPillarGrid({
  data,
  compliance,
  network,
  networkGated,
  posture,
  postureGated,
  grants,
  isOwner,
}: {
  data: OverviewData;
  compliance: ComplianceOverview | null;
  network: NetworkScannerOverview | null;
  networkGated: boolean;
  posture: PostureOverview | null;
  postureGated: boolean;
  grants: ReviewerGrant[] | null;
  isOwner: boolean;
}) {
  const effectivePlan = resolveEffectivePlan(data.organization?.plan, compliance);
  const fullCompliance = hasFullComplianceAccess(effectivePlan, compliance);
  const scaleIncluded = planIncludesScaleModules(effectivePlan);
  const internalLocked = networkGated || (network ? !network.entitled : !scaleIncluded);
  const cloudLocked = postureGated || (!posture && !scaleIncluded);
  const anyScaleUnlocked = !internalLocked || !cloudLocked;

  const { rows: complianceGroups, hiddenCount, lockedCount } = summarizeComplianceGroups(compliance, 5);
  const reviewerSummary = isOwner ? summarizeReviewerGrant(grants) : null;

  const internalLatest = latestInternalScan(network);
  const cloudLastAt = latestCloudCheckTime(posture);

  return (
    <div className="ov-pillars-grid">
      {/* Pillar 1: External Security */}
      <section className="ov-card" aria-labelledby="ov-pillar-external">
        <div>
          <div className="ov-card-head">
            <h2 id="ov-pillar-external" className="ov-card-title">
              EXTERNAL SECURITY
            </h2>
            <Link to="/findings" className="ov-head-link">
              View findings <ArrowUpRight size={11} aria-hidden="true" />
            </Link>
          </div>

          {data.subscores.length === 0 ? (
            <p className="text-xs mono text-soft py-3">
              Category ratings require sufficient evaluated evidence. Unchecked areas remain unknown.
            </p>
          ) : (
            <ul className="ov-meter-list">
              {data.subscores.map(pillar => {
                const tone =
                  pillar.pct > 75
                    ? 'ov-progress--ok'
                    : pillar.pct >= 60
                    ? 'ov-progress--warn'
                    : 'ov-progress--bad';
                return (
                  <li key={pillar.name} className="ov-meter-row">
                    <span className="ov-meter-name">{pillar.name}</span>
                    <span className="ov-meter-val">
                      <strong>{pillar.score}</strong> / {pillar.max}
                    </span>
                    <progress
                      className={`ov-progress ${tone}`}
                      value={pillar.score}
                      max={pillar.max}
                      aria-label={`${pillar.name}: ${pillar.score} out of ${pillar.max}`}
                    />
                  </li>
                );
              })}
            </ul>
          )}

          <div className="ov-sub-divider">
            <h3 className="ov-sub-eyebrow">AFFECTING YOUR SCORE</h3>
            {data.factors.length === 0 ? (
              <p className="text-xs mono text-soft">
                Score drivers appear after your first completed scan.
              </p>
            ) : (
              <ul className="ov-factor-list">
                {data.factors.slice(0, 3).map((factor, idx) => (
                  <li key={`${factor.label}-${idx}`} className="ov-factor-item">
                    <span
                      className={`ov-impact-badge ${
                        factor.type === 'positive' ? 'ov-impact-badge--pos' : 'ov-impact-badge--neg'
                      }`}
                    >
                      {factor.impact}
                    </span>
                    <span>{factor.label}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </section>

      {/* Pillar 2: NDPA Compliance */}
      <section className="ov-card" aria-labelledby="ov-pillar-compliance">
        <div>
          <div className="ov-card-head">
            <h2 id="ov-pillar-compliance" className="ov-card-title">
              NDPA COMPLIANCE
            </h2>
            <Link to="/comply" className="ov-head-link">
              Open compliance <ArrowUpRight size={11} aria-hidden="true" />
            </Link>
          </div>

          <h3 className="ov-sub-eyebrow">READINESS BY GROUP</h3>

          {complianceGroups.length === 0 ? (
            <p className="text-xs mono text-soft py-3">
              Open Compliance to inspect requirement groups, record team practices, and prepare review packs.
            </p>
          ) : (
            <ul className="ov-group-list">
              {complianceGroups.map(group => {
                const denom = Math.max(1, group.applicable);
                const presentW = (group.present / denom) * 100;
                const gapW = (group.gap / denom) * 100;
                const gapWord = group.gap === 1 ? 'gap' : 'gaps';
                return (
                  <li key={group.key}>
                    <div className="ov-group-head">
                      <span className="ov-meter-name">{group.title}</span>
                      <span className="ov-meter-val">
                        <strong>{group.withEvidence}</strong>/{group.applicable}
                      </span>
                    </div>
                    <div
                      className="ov-group-bar"
                      role="img"
                      aria-label={`${group.title}: ${group.present} present, ${group.gap} ${gapWord}, ${group.withEvidence} of ${group.applicable} with evidence`}
                    >
                      {presentW > 0 && <span className="ov-seg ov-seg--ok" style={{ width: `${presentW}%` }} />}
                      {gapW > 0 && <span className="ov-seg ov-seg--accent" style={{ width: `${gapW}%` }} />}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          {hiddenCount > 0 && (
            <p className="text-[11px] mono text-soft mt-3">
              +{hiddenCount} more {hiddenCount === 1 ? 'group' : 'groups'} in the register
            </p>
          )}
        </div>

        {!fullCompliance || lockedCount > 0 ? (
          <div className="ov-plan-note mt-4">
            <span className="inline-flex items-center gap-1.5 min-w-0">
              <Lock size={12} className="shrink-0" aria-hidden="true" />
              <span>Full NDPA questionnaires &amp; DPCO access · Growth plan</span>
            </span>
            <Link to="/settings">See plans</Link>
          </div>
        ) : reviewerSummary ? (
          <div className="ov-inset-strip">
            <span className="inline-flex items-center gap-2 min-w-0">
              <span
                className={`live-dot !mr-0 shrink-0 ${reviewerSummary.state === 'pending' ? 'idle' : ''}`}
                aria-hidden="true"
              />
              <span className="truncate">{reviewerSummary.label}</span>
            </span>
            <Link to="/comply?section=reviewers" className="ov-inset-link">
              Manage
            </Link>
          </div>
        ) : isOwner && grants !== null ? (
          <div className="ov-inset-strip">
            <span className="text-soft">No active DPCO reviewer access</span>
            <Link to="/comply?section=reviewers" className="ov-inset-link">
              Invite reviewer
            </Link>
          </div>
        ) : null}
      </section>

      {/* Pillar 3: Internal & Cloud Security */}
      <section className="ov-card" aria-labelledby="ov-pillar-internal-cloud">
        <div className="flex-1 flex flex-col">
          <div className="ov-card-head">
            <h2 id="ov-pillar-internal-cloud" className="ov-card-title">
              INTERNAL &amp; CLOUD
            </h2>
            <Link
              to={!internalLocked ? '/internal-security' : !cloudLocked ? '/cloud-security' : '/settings'}
              className="ov-head-link"
            >
              {anyScaleUnlocked ? 'Inspect' : 'Plans'} <ArrowUpRight size={11} aria-hidden="true" />
            </Link>
          </div>

          <div className="ov-module-stack">
            {/* Internal Security sub-block */}
            <div className="ov-module-block">
              <div className="ov-module-head">
                <h3 className="ov-module-name inline-flex items-center gap-1.5">
                  <Cpu size={12} aria-hidden="true" />
                  INTERNAL NETWORK
                </h3>
                {network && !internalLocked && (
                  <span
                    className={`ov-chip ${
                      network.summary.sensors_online > 0 ? 'ov-chip--ok' : ''
                    }`}
                  >
                    <span
                      className={`live-dot !mr-0 ${network.summary.sensors_online > 0 ? '' : 'idle'}`}
                      aria-hidden="true"
                    />
                    {network.summary.sensors_online > 0
                      ? `${network.summary.sensors_online} ${network.summary.sensors_online === 1 ? 'sensor' : 'sensors'} online`
                      : `${network.summary.sensors_total} ${network.summary.sensors_total === 1 ? 'sensor' : 'sensors'}`}
                  </span>
                )}
              </div>

              {internalLocked ? (
                <div className="ov-plan-note">
                  <span className="inline-flex items-center gap-1.5 min-w-0">
                    <Lock size={12} className="shrink-0" aria-hidden="true" />
                    <span>Internal network sensors · Included on Scale</span>
                  </span>
                  <Link to="/settings">See plans</Link>
                </div>
              ) : network ? (
                <>
                  <p className="ov-module-stat">
                    {network.summary.sensors_total === 0
                      ? 'No internal sensor enrolled yet'
                      : internalLatest.hasCompleted
                      ? `${internalLatest.liveHosts} live ${internalLatest.liveHosts === 1 ? 'host' : 'hosts'} · ${network.summary.open_findings} open ${network.summary.open_findings === 1 ? 'finding' : 'findings'}`
                      : `${network.summary.open_findings} open ${network.summary.open_findings === 1 ? 'finding' : 'findings'}`}
                  </p>
                  <p className="ov-module-meta">
                    {internalLatest.running
                      ? 'Internal scan running now'
                      : internalLatest.latestNonCompletedStatus && !internalLatest.hasCompleted
                      ? `Last LAN scan ${internalLatest.latestNonCompletedStatus}`
                      : `Last LAN scan: ${formatRelativeAge(internalLatest.completedAt)}`}
                  </p>
                  <Link to="/internal-security" className="ov-module-link">
                    Open sensors <ArrowRight size={12} aria-hidden="true" />
                  </Link>
                </>
              ) : (
                <>
                  <p className="ov-module-meta">
                    Monitor internal LAN services and Active Directory with customer-controlled sensors.
                  </p>
                  <Link to="/internal-security" className="ov-module-link">
                    Open sensors <ArrowRight size={12} aria-hidden="true" />
                  </Link>
                </>
              )}
            </div>

            {/* Cloud Security sub-block */}
            <div className="ov-module-block">
              <div className="ov-module-head">
                <h3 className="ov-module-name inline-flex items-center gap-1.5">
                  <Cloud size={12} aria-hidden="true" />
                  CLOUD SECURITY · AWS &amp; M365
                </h3>
                {posture && !cloudLocked && (
                  <span className="ov-chip">
                    {posture.summary.active_connections}{' '}
                    {posture.summary.active_connections === 1 ? 'account' : 'accounts'}
                  </span>
                )}
              </div>

              {cloudLocked ? (
                <div className="ov-plan-note">
                  <span className="inline-flex items-center gap-1.5 min-w-0">
                    <Lock size={12} className="shrink-0" aria-hidden="true" />
                    <span>AWS &amp; Microsoft 365 checks · Included on Scale</span>
                  </span>
                  <Link to="/settings">See plans</Link>
                </div>
              ) : posture ? (
                <>
                  <p className="ov-module-stat">
                    {posture.summary.active_connections === 0
                      ? 'No cloud account connected yet'
                      : `${posture.summary.pass} passing · ${posture.summary.fail} failing ${posture.summary.fail === 1 ? 'check' : 'checks'}`}
                  </p>
                  <p className="ov-module-meta">
                    Last check: {formatRelativeAge(cloudLastAt)}
                  </p>
                  <Link to="/cloud-security" className="ov-module-link">
                    Open cloud checks <ArrowRight size={12} aria-hidden="true" />
                  </Link>
                </>
              ) : (
                <>
                  <p className="ov-module-meta">
                    Read-only security checks across connected AWS and Microsoft 365 accounts.
                  </p>
                  <Link to="/cloud-security" className="ov-module-link">
                    Open cloud checks <ArrowRight size={12} aria-hidden="true" />
                  </Link>
                </>
              )}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}

export function RecentScansCard({
  scans,
  totalAssets,
  domainsCount,
  canStartScan,
  onInspectScan,
}: {
  scans: Scan[];
  totalAssets: number;
  domainsCount: number;
  canStartScan: boolean;
  onInspectScan: (scanId: string) => void;
}) {
  return (
    <section className="ov-card" aria-labelledby="ov-recent-scans-heading">
      <div className="ov-card-head">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <h2 id="ov-recent-scans-heading" className="ov-card-title">
            RECENT SCANS
          </h2>
          <span className="ov-chip">
            {totalAssets} {totalAssets === 1 ? 'asset' : 'assets'} · {domainsCount}{' '}
            {domainsCount === 1 ? 'domain' : 'domains'}
          </span>
        </div>
        <Link to="/scans" className="ov-head-link">
          See all scans <ArrowUpRight size={11} aria-hidden="true" />
        </Link>
      </div>

      {scans.length === 0 ? (
        <p className="text-xs mono text-soft py-5 text-center">
          {canStartScan ? 'No scans yet. Click "Start scan" above.' : 'No scans yet.'}
        </p>
      ) : (
        <div className="ov-scans-wrap">
          <table className="ov-scans-table">
            <thead>
              <tr>
                <th scope="col">DOMAIN</th>
                <th scope="col">STATUS</th>
                <th scope="col">PROGRESS</th>
                <th scope="col">SCORE</th>
                <th scope="col">STARTED</th>
                <th scope="col">ACTION</th>
              </tr>
            </thead>
            <tbody>
              {scans.map((scan, idx) => (
                <tr
                  key={scan.id}
                  style={{ animationDelay: `calc(var(--motion-stagger) * ${Math.min(idx, 8)})` }}
                  className="stagger-row"
                >
                  <th scope="row">{scan.domain}</th>
                  <td data-label="Status">
                    <span
                      className={`ov-chip uppercase ${
                        scan.status === 'completed'
                          ? 'ov-chip--ok'
                          : scan.status === 'running'
                          ? 'ov-chip--warn'
                          : scan.status === 'failed'
                          ? 'ov-chip--bad'
                          : ''
                      }`}
                    >
                      {scan.status}
                    </span>
                  </td>
                  <td data-label="Progress">
                    {scan.status === 'queued' || scan.status === 'running' ? (
                      <div className="inline-flex flex-wrap items-center justify-end gap-1">
                        {SCAN_STAGES.map(stage => {
                          const stageData = (scan.stage_progress as unknown as Record<string, { status?: string } | undefined>)?.[stage];
                          const isDone = stageData?.status === 'completed';
                          const isRunning = stageData?.status === 'running';
                          return (
                            <span
                              key={stage}
                              title={`${stage}: ${stageData?.status || 'queued'}`}
                              className={`w-2.5 h-1.5 rounded-full ${
                                isDone ? 'bg-ok' : isRunning ? 'bg-accent animate-pulse' : 'bg-inset border border-line'
                              }`}
                            />
                          );
                        })}
                        <span className="text-[11px] text-soft ml-1.5 capitalize">
                          {scan.current_stage || 'Ready'}
                        </span>
                      </div>
                    ) : (
                      <span className={`text-[11.5px] ${scan.status === 'failed' ? 'text-accent' : 'text-soft'}`}>
                        {scan.status === 'failed' ? 'Failed' : scan.status === 'cancelled' ? 'Cancelled' : 'Finished'}
                      </span>
                    )}
                  </td>
                  <td data-label="Score">
                    <span className="font-semibold text-ink">
                      {scan.score != null ? `${scan.score}/100` : '—'}
                    </span>
                    {scan.score != null && scan.stage_progress?.scoring?.scope !== 'organization' && (
                      <div
                        className="text-[10px] font-normal text-soft"
                        title="Scored with an earlier model; not comparable with current scores"
                      >
                        Legacy score
                      </div>
                    )}
                  </td>
                  <td data-label="Started" className="text-soft text-[11.5px]">
                    {new Date(scan.created_at).toLocaleString([], {
                      day: 'numeric',
                      month: 'short',
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </td>
                  <td>
                    <button
                      type="button"
                      className="ov-inspect-btn"
                      aria-label={`Inspect scan for ${scan.domain}`}
                      onClick={() => onInspectScan(scan.id)}
                    >
                      Inspect
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
