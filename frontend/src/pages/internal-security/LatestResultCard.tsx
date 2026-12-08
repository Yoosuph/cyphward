import { AlertTriangle, CheckCircle2, Info, XCircle } from 'lucide-react';
import type { NetworkInventory } from '../../lib/api';
import { fmtDayZone } from '../compliance/shared';
import { CARD, timeAgo } from './shared';
import { resultLine } from './summary';

const TONE_ICON = {
  ok: { Icon: CheckCircle2, cls: 'text-ok' },
  warn: { Icon: AlertTriangle, cls: 'text-warn' },
  bad: { Icon: XCircle, cls: 'text-bad' },
} as const;

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Latest result card (shown when no scan is live): one sentence per sensor about its newest finished run,
 * from summary.ts `resultLine`. It reports what the scan observed and never claims the network is safe.
 */
export default function LatestResultCard({
  inventory,
  openFindings,
  zone,
}: {
  inventory: NetworkInventory | null;
  openFindings: number;
  zone: string;
}) {
  if (inventory === null) return null;
  const finished = inventory.sensors.filter(e => e.latest_finished_run);

  return (
    <section aria-label="Latest result" className={`${CARD} p-4 sm:p-5 space-y-3`} data-testid="is-latest-result">
      <p className="mono text-[10px] tracking-[.16em] text-soft uppercase">Latest result</p>
      {finished.length === 0 ? (
        <div className="flex items-start gap-2.5">
          <Info size={16} className="text-soft shrink-0 mt-0.5" aria-hidden="true" />
          <div className="space-y-0.5">
            <p className="text-sm text-ink">No scan has finished yet.</p>
            <p className="text-xs text-soft">Results appear here when a sensor finishes its first scan.</p>
          </div>
        </div>
      ) : (
        <ul className="space-y-3">
          {finished.map(entry => {
            const run = entry.latest_finished_run!;
            const line = resultLine(entry, openFindings, iso => fmtDayZone(iso, zone));
            const { Icon, cls } = TONE_ICON[line.tone];
            const ago = timeAgo(run.completed_at, iso => fmtDayZone(iso, zone));
            const when = ago === '—' ? '' : ` ${ago}`;
            const detail =
              run.status === 'completed'
                ? `${count(run.hosts_discovered, 'device', 'devices')} with ${count(run.open_ports_count, 'open service', 'open services')}. Completed${when} by ${entry.sensor_name}.`
                : `${run.status === 'failed' ? 'Failed' : 'Cancelled'}${when} on ${entry.sensor_name}.`;
            return (
              <li key={entry.sensor_id} className="flex items-start gap-2.5 min-w-0">
                <Icon size={16} className={`${cls} shrink-0 mt-0.5`} aria-hidden="true" />
                <div className="space-y-0.5 min-w-0">
                  <p className="text-sm text-ink break-words" data-testid="is-result-line">{line.text}</p>
                  <p className="text-xs text-soft break-words">{detail}</p>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
