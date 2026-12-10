import type { NetworkInventory, NetworkScannerOverview } from '../../lib/api';
import { fmtDayZone } from '../compliance/shared';
import { CARD, timeAgo } from './shared';
import { summaryTiles, type LastScanOutcome } from './summary';

export type SummaryTabTarget = 'issues' | 'devices' | 'history' | 'sensors';

const OUTCOME_LABEL: Record<LastScanOutcome, string> = {
  clean: 'No issues found',
  issues: 'Issues found',
  failed: 'Scan failed',
  cancelled: 'Scan cancelled',
  none: 'No scan has finished yet',
};

/**
 * Five tiles across the top of the page: sensors online, last scan, devices, open services, open issues.
 * Devices and services are the sums of each sensor's latest completed run counters (see summary.ts); while the
 * inventory is unavailable, or no scan has completed, they show "—" rather than a misleading 0.
 * Each tile opens the tab that holds its detail.
 */
export default function SummaryStrip({
  overview,
  inventory,
  inventoryLoaded,
  zone,
  onSelectTab,
}: {
  overview: NetworkScannerOverview;
  inventory: NetworkInventory | null;
  /** The first inventory request has settled; a null inventory after that means it could not be loaded. */
  inventoryLoaded: boolean;
  zone: string;
  onSelectTab: (tab: SummaryTabTarget) => void;
}) {
  const s = overview.summary;
  const tiles = summaryTiles(overview.sensors, inventory ?? { sensors: [] }, s.open_findings);
  const hasCompleted = inventory !== null && inventory.sensors.some(e => e.latest_completed_run);
  const lastScanKnown = inventory !== null && tiles.lastScanOutcome !== 'none';

  const outcomeLabel =
    tiles.lastScanOutcome === 'clean' && tiles.openIssues > 0
      ? 'No new issues found'
      : tiles.lastScanOutcome === 'issues' && tiles.lastScanIssues > 0
        ? `${tiles.lastScanIssues} ${tiles.lastScanIssues === 1 ? 'issue' : 'issues'} found`
        : OUTCOME_LABEL[tiles.lastScanOutcome];
  const outcomeTone =
    tiles.lastScanOutcome === 'failed' || tiles.lastScanOutcome === 'issues'
      ? 'text-bad'
      : tiles.lastScanOutcome === 'cancelled'
        ? 'text-warn'
        : tiles.lastScanOutcome === 'clean' && tiles.openIssues === 0
          ? 'text-ok'
          : 'text-soft';

  const severityParts = (
    [
      ['critical', s.critical_findings],
      ['high', s.high_findings],
      ['medium', s.medium_findings],
      ['low', s.low_findings],
      ['info', s.info_findings],
    ] as const
  )
    .filter(([, n]) => n > 0)
    .map(([label, n]) => `${n} ${label}`);
  const issuesTone = s.critical_findings > 0 ? 'text-bad' : tiles.openIssues > 0 ? 'text-warn' : '';

  const tileClass = `${CARD} p-4 text-left transition-colors hover:border-line-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 min-w-0`;
  const label = 'block mono text-[10px] tracking-[.16em] text-soft uppercase';
  const value = 'block text-2xl font-semibold text-ink mt-1 mono truncate';
  const note = 'block text-[11px] text-soft mt-0.5';

  return (
    <section aria-label="Internal Security summary" className="grid grid-cols-2 lg:grid-cols-5 gap-3" data-testid="is-summary-strip">
      <button type="button" className={tileClass} onClick={() => onSelectTab('sensors')}>
        <span className={label}>Sensors</span>
        <span className={value}>
          {tiles.sensorsOnline}
          <span className="text-sm text-soft font-normal"> of {tiles.sensorsTotal}</span>
        </span>
        <span className={note}>online</span>
      </button>

      <button type="button" className={tileClass} onClick={() => onSelectTab('history')}>
        <span className={label}>Last scan</span>
        <span className={value}>{lastScanKnown ? timeAgo(tiles.lastScanAt, iso => fmtDayZone(iso, zone)) : '—'}</span>
        <span className={`${note} ${lastScanKnown ? outcomeTone : ''}`}>
          {inventory === null ? (inventoryLoaded ? 'Results not available right now' : 'Loading results…') : outcomeLabel}
        </span>
      </button>

      <button type="button" className={tileClass} onClick={() => onSelectTab('devices')}>
        <span className={label}>Devices</span>
        <span className={value}>{hasCompleted ? tiles.devices : '—'}</span>
        <span className={note}>{hasCompleted ? 'found in the latest scans' : 'No completed scan yet'}</span>
      </button>

      <button type="button" className={tileClass} onClick={() => onSelectTab('devices')}>
        <span className={label}>Open services</span>
        <span className={value}>{hasCompleted ? tiles.services : '—'}</span>
        <span className={note}>{hasCompleted ? 'listening ports seen' : 'No completed scan yet'}</span>
      </button>

      <button
        type="button"
        className={`${tileClass} col-span-2 lg:col-span-1`}
        onClick={() => onSelectTab('issues')}
        title={severityParts.length > 0 ? `Open issues by severity: ${severityParts.join(', ')}` : undefined}
      >
        <span className={label}>Open issues</span>
        <span className={`${value} ${issuesTone}`}>{tiles.openIssues}</span>
        <span className={note}>
          {severityParts.length > 0 ? severityParts.join(' · ') : 'No open issues'}
        </span>
      </button>
    </section>
  );
}
