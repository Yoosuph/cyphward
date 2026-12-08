import { ShieldCheck } from 'lucide-react';
import StatusChip from '../../components/StatusChip';
import type { NetworkScannerOverview } from '../../lib/api';
import { CARD, CATEGORY_LABELS, SEV_CHIP } from './shared';

/** Checks tab: the built-in check catalog. */
export default function ChecksTab({
  overview,
  active,
  standalone = false,
}: {
  overview: NetworkScannerOverview;
  active: boolean;
  /** Shown outside the tab bar (first-run view): a plain labelled section instead of a tab panel. */
  standalone?: boolean;
}) {
  return (
    <>
      {/* ── TAB 3: CHECK CATALOG ───────────────────────────────────────────── */}
      {active && (
        <section
          id="ns-panel-checks"
          {...(standalone
            ? { 'aria-label': 'Checks' }
            : { role: 'tabpanel', 'aria-labelledby': 'ns-tab-checks', tabIndex: 0 })}
          className="space-y-4 focus:outline-none"
        >
          <h2 className="sr-only">Built-in Internal Security Check Catalog</h2>
          <div className={`${CARD} p-4 flex items-start gap-3 text-xs text-soft`}>
            <ShieldCheck size={16} className="text-ok shrink-0 mt-0.5" aria-hidden="true" />
            <p>
              Every v1 check is implemented in pure Go (no external tools like <code className="mono">nmap</code> or <code className="mono">smbclient</code> required) and is strictly <strong>unauthenticated and non-destructive</strong> — zero password guessing, zero account lockouts, and zero raw-socket root requirement.
            </p>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
            {overview.checks_catalog.map(check => (
              <article key={check.id} className={`${CARD} p-4 space-y-2`}>
                <div className="flex items-center justify-between gap-2">
                  <span className="mono text-xs font-medium text-accent">{check.id}</span>
                  <StatusChip level={SEV_CHIP[check.severity]}>{check.severity.toUpperCase()}</StatusChip>
                </div>
                <h3 className="text-sm font-medium text-ink">{check.name}</h3>
                <p className="text-[11px] mono text-soft">{CATEGORY_LABELS[check.category]}</p>
              </article>
            ))}
          </div>
        </section>
      )}
    </>
  );
}
