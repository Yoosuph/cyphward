import { Link } from 'react-router-dom';
import { ArrowRight, ArrowUpRight, ChevronRight, Cloud, Compass, Globe, Scale, Server, X } from 'lucide-react';
import {
  formatRelativeAge,
  type ActivityItem,
  type AreaCard,
  type AreaKey,
  type AttentionItem,
  type AttentionSeverity,
  type NextStepAction,
} from './overviewModel';
import type { OverviewData } from '../../types';

const AREA_NAME: Record<AreaKey, string> = { external: 'External', internal: 'Internal', cloud: 'Cloud', compliance: 'Compliance' };
const AREA_ICON: Record<AreaKey, typeof Globe> = { external: Globe, internal: Server, cloud: Cloud, compliance: Scale };
const SEVERITY_PILL: Record<AttentionSeverity, { text: string; tone: string }> = {
  critical: { text: 'CRIT', tone: 'bad' },
  high: { text: 'HIGH', tone: 'warn' },
  gap: { text: 'GAP', tone: 'neutral' },
  medium: { text: 'MED', tone: 'neutral' },
  low: { text: 'LOW', tone: 'neutral' },
  todo: { text: 'TO DO', tone: 'neutral' },
};

export function NextStepStrip({
  step,
  onOpenScanModal,
  onStartTour,
  onDismiss,
}: {
  step: NextStepAction | null;
  onOpenScanModal: () => void;
  onStartTour: () => void;
  onDismiss: () => void;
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
        <button type="button" className="ov-next-dismiss" aria-label="Dismiss next step" title="Dismiss" onClick={onDismiss}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    </section>
  );
}

function ScoreCoverageDetails({ data }: { data: OverviewData }) {
  const { grade, assessment, counts } = data;
  const nucleiLabel = assessment?.coverage?.version === 2 ? assessment.coverage.nuclei?.label?.trim() || null : null;
  if (!assessment && !nucleiLabel) return null;
  const coverageLine = data.domain_coverage_line?.trim() || null;
  const totalFindings = counts.total_findings ?? 0;
  return (
    <details className="score-details ov-area-details">
      <summary className="!text-left">What this score covers</summary>
      <div className="space-y-1.5">
        {grade && coverageLine && <p>{coverageLine}</p>}
        {data.risk_points != null && (
          <p>
            {data.risk_points} risk {data.risk_points === 1 ? 'point' : 'points'} across {totalFindings} open{' '}
            {totalFindings === 1 ? 'finding' : 'findings'}.
          </p>
        )}
        {grade ? (
          <p>The grade applies to the checks we declare: SPF, DMARC, HTTP headers, TLS certificates and open ports on each verified domain.</p>
        ) : (
          <p>Known-risk scores reflect recorded open findings. Partial coverage does not establish whole-organization security.</p>
        )}
        {nucleiLabel && <p>{nucleiLabel}</p>}
      </div>
    </details>
  );
}

export function AreaCardGrid({ cards, data }: { cards: AreaCard[]; data: OverviewData }) {
  return (
    <ul className="ov-areas" aria-label="Areas">
      {cards.map(card => {
        const id = `ov-area-${card.area}`;
        return (
          <li key={card.area}>
            <article
              className={`ov-area ov-area--${card.state}`}
              aria-labelledby={id}
              aria-busy={card.state === 'loading' || undefined}
              data-tour={card.area === 'external' ? 'score' : undefined}
            >
              <Link to={card.to} className="ov-area-body">
                <div className="ov-area-top">
                  <h2 id={id} className="ov-eyebrow">{card.label}</h2>
                  {card.badge ? <span className="ov-chip">{card.badge}</span> : <ArrowUpRight size={14} aria-hidden="true" />}
                </div>
                <span className="ov-area-figure">
                  <span className={`ov-figure${card.scoreFigure ? ' ring-num' : ''}`}>{card.figure}</span>
                  {card.unit && <span className="ov-unit">{card.unit}</span>}
                </span>
                {card.meter !== undefined && (
                  <span className="ov-meter" aria-hidden="true">
                    {Array.from({ length: 10 }, (_, i) => (
                      <i key={i} className={i < Math.round(card.meter! / 10) ? 'on' : ''} />
                    ))}
                  </span>
                )}
                {card.pill && <span className={`ov-pill ov-pill--${card.pill.tone} ov-area-pill`}>{card.pill.text}</span>}
                {card.notes?.map(note => (
                  <span key={note} className="ov-area-note">{note}</span>
                ))}
                <span className="ov-area-context">{card.context}</span>
              </Link>
              {card.area === 'external' && <ScoreCoverageDetails data={data} />}
            </article>
          </li>
        );
      })}
    </ul>
  );
}

export function NeedsAttentionCard({ items, total }: { items: AttentionItem[]; total: number }) {
  return (
    <section className="ov-panel ov-attention" aria-labelledby="ov-attention-title">
      <div className="ov-panel-head">
        <h2 id="ov-attention-title">Needs attention</h2>
        {total > 0 && <p className="ov-panel-note">Showing {items.length} of {total}</p>}
      </div>
      {items.length === 0 ? (
        <p className="ov-empty">Nothing needs attention right now.</p>
      ) : (
        <ul className="ov-list">
          {items.map(item => {
            const pill = SEVERITY_PILL[item.severity];
            return (
              <li key={item.key}>
                <Link to={item.to} className="ov-row">
                  <span className={`ov-pill ov-pill--${pill.tone}`}>
                    <span className="ov-dot" aria-hidden="true" />
                    {pill.text}
                  </span>
                  <span className="ov-row-main">
                    <span className="ov-row-title">{item.title}</span>
                    <span className="ov-row-detail">
                      {item.detail}
                      <span className="ov-row-area-inline"> · {AREA_NAME[item.area]}</span>
                    </span>
                  </span>
                  <span className="ov-row-area">{AREA_NAME[item.area]}</span>
                  <ChevronRight size={16} aria-hidden="true" />
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function RecentActivityCard({ items, nowMs }: { items: ActivityItem[]; nowMs: number }) {
  return (
    <section className="ov-panel ov-activity" aria-labelledby="ov-activity-title">
      <div className="ov-panel-head">
        <h2 id="ov-activity-title">Recent activity</h2>
      </div>
      {items.length === 0 ? (
        <p className="ov-empty">No activity yet.</p>
      ) : (
        <ul className="ov-list">
          {items.map(item => {
            const Icon = AREA_ICON[item.area];
            return (
              <li key={item.key}>
                <Link to={item.to} className="ov-act">
                  <span className="ov-act-icon" aria-hidden="true"><Icon size={14} /></span>
                  <span className="ov-row-main">
                    <span className="ov-row-title">{item.title}</span>
                    <span className="ov-row-detail">
                      {item.detail}
                      {item.progress !== undefined && ` · ${item.progress}%`}
                    </span>
                    {item.progress !== undefined && (
                      <span className="ov-bar" aria-hidden="true"><span style={{ inlineSize: `${item.progress}%` }} /></span>
                    )}
                  </span>
                  <span className="ov-act-time">{formatRelativeAge(item.at, nowMs)}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
