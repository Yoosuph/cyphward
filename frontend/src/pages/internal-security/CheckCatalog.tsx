import { ShieldCheck } from 'lucide-react';
import StatusChip from '../../components/StatusChip';
import type { NetworkScannerOverview } from '../../lib/api';
import { CARD, CATEGORY_LABELS, SEV_CHIP } from './shared';

/** The built-in check catalog, collapsed by default: what a sensor looks for on the network. */
export default function CheckCatalog({ overview }: { overview: NetworkScannerOverview }) {
  const checks = overview.checks_catalog;
  return (
    <details className={`${CARD} group`} data-testid="is-check-catalog">
      <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden px-4 py-3 min-h-[44px] flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-ink">
        <ShieldCheck size={15} className="text-ok shrink-0" aria-hidden="true" />
        <span>What does the sensor check?</span>
        <span className="mono text-xs text-soft whitespace-nowrap">({checks.length} checks)</span>
        <span className="ml-auto mono text-xs text-accent group-open:hidden">SHOW</span>
        <span className="ml-auto mono text-xs text-accent hidden group-open:inline">HIDE</span>
      </summary>
      <div className="px-4 pb-4 space-y-3">
        <p className="text-xs text-soft">
          Every check is built into the sensor (no external tools like <code className="mono">nmap</code> or <code className="mono">smbclient</code> required) and is strictly <strong>unauthenticated and non-destructive</strong>: no password guessing, no account lockouts, and no raw-socket root requirement.
        </p>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
          {checks.map(check => (
            <article key={check.id} className="rounded-md border border-line p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="mono text-xs font-medium text-accent">{check.id}</span>
                <StatusChip level={SEV_CHIP[check.severity]}>{check.severity.toUpperCase()}</StatusChip>
              </div>
              <h3 className="text-sm font-medium text-ink">{check.name}</h3>
              <p className="text-[11px] mono text-soft">{CATEGORY_LABELS[check.category]}</p>
            </article>
          ))}
        </div>
      </div>
    </details>
  );
}
