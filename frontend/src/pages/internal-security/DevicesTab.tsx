import { Fragment, useId, useState } from 'react';
import { ChevronDown, ChevronRight, Network } from 'lucide-react';
import { EmptyPanel } from '../../components/ui/StatePanels';
import type { NetworkInventory, NetworkRunHost } from '../../lib/api';
import { fmtTimeZone } from '../compliance/shared';
import { CARD } from './shared';
import { devicesNote } from './summary';

interface DeviceRow {
  key: string;
  host: NetworkRunHost;
  sensorName: string;
  completedAt: string | null | undefined;
}

/** Numeric IPv4 ordering (other strings sort after, alphabetically). */
function ipSortKey(ip: string): string {
  const parts = ip.split('.');
  if (parts.length === 4 && parts.every(p => /^\d{1,3}$/.test(p))) {
    return parts.map(p => p.padStart(3, '0')).join('.');
  }
  return `~${ip}`;
}

/**
 * Devices & services tab: one row per device in each sensor's latest completed scan (inventory
 * `latest_completed_run.hosts`). Banners are text the sensor read from the network; they are shown as
 * plain text behind a per-row toggle.
 */
export default function DevicesTab({
  inventory,
  active,
  zone,
}: {
  inventory: NetworkInventory | null;
  active: boolean;
  zone: string;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const captionId = useId();
  if (!active) return null;

  const completed = (inventory?.sensors ?? []).filter(e => e.latest_completed_run);
  const notes = completed
    .map(e => ({ sensorId: e.sensor_id, sensorName: e.sensor_name, text: devicesNote(e.latest_completed_run!) }))
    .filter((n): n is { sensorId: string; sensorName: string; text: string } => n.text !== null);
  const rows: DeviceRow[] = completed
    .flatMap(e =>
      (e.latest_completed_run!.hosts ?? []).map(host => ({
        key: `${e.sensor_id}|${host.ip}`,
        host,
        sensorName: e.sensor_name,
        completedAt: e.latest_completed_run!.completed_at,
      })),
    )
    .sort((a, b) => {
      const byIp = ipSortKey(a.host.ip).localeCompare(ipSortKey(b.host.ip));
      return byIp !== 0 ? byIp : a.sensorName.localeCompare(b.sensorName);
    });

  return (
    <div
      id="ns-panel-devices"
      role="tabpanel"
      aria-labelledby="ns-tab-devices"
      tabIndex={0}
      className="space-y-3 focus:outline-none"
    >
      <h2 id={captionId} className="text-sm font-medium mono uppercase tracking-wider text-soft">
        Devices &amp; services
      </h2>

      {notes.length > 0 && (
        <div className="space-y-1" data-testid="is-devices-note">
          {notes.map(n => (
            <p key={n.sensorId} className="text-xs text-soft">
              {completed.length > 1 && <span className="mono text-ink">{n.sensorName}: </span>}
              <span>{n.text}</span>
            </p>
          ))}
        </div>
      )}

      {completed.length === 0 ? (
        <EmptyPanel
          icon={<Network size={22} />}
          title="No scan has completed yet"
          help="Devices and open services appear here after a sensor completes a scan."
        />
      ) : rows.length === 0 ? (
        notes.length === 0 && (
          <EmptyPanel icon={<Network size={22} />} title="No devices found in the latest scan." help="The latest completed scan of each sensor reported no responding devices." />
        )
      ) : (
        <div className={`${CARD} overflow-hidden`}>
          <div role="region" tabIndex={0} aria-labelledby={captionId} className="overflow-x-auto w-full">
            <table className="table-stack w-full text-left text-xs mono sm:min-w-[720px]">
              <caption className="sr-only">Devices and open services from the latest completed scans</caption>
              <thead>
                <tr className="border-b border-line bg-inset/40 text-soft text-[11px]">
                  <th scope="col" className="py-3 px-4 font-medium">IP address</th>
                  <th scope="col" className="py-3 px-4 font-medium">Hostname</th>
                  <th scope="col" className="py-3 px-4 font-medium">Open services</th>
                  <th scope="col" className="py-3 px-4 font-medium">Sensor</th>
                  <th scope="col" className="py-3 px-4 font-medium">Seen in scan</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line/60">
                {rows.map(row => {
                  const banners = row.host.open_ports.filter(p => p.banner && p.banner.trim());
                  const isOpen = Boolean(expanded[row.key]);
                  const detailId = `is-device-${row.key.replace(/[^a-zA-Z0-9-]/g, '-')}`;
                  return (
                    <Fragment key={row.key}>
                      <tr className="hover:bg-inset/30 transition-colors" data-testid="is-device-row">
                        <td className="py-3 px-4 stack-title">
                          <div className="flex items-center gap-1.5">
                            {banners.length > 0 ? (
                              <button
                                type="button"
                                className="inline-flex items-center gap-1 font-medium text-ink hover:text-accent"
                                aria-expanded={isOpen}
                                aria-controls={isOpen ? detailId : undefined}
                                aria-label={`${isOpen ? 'Hide' : 'Show'} service banners for ${row.host.ip}`}
                                onClick={() => setExpanded(prev => ({ ...prev, [row.key]: !prev[row.key] }))}
                              >
                                {isOpen ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
                                <span>{row.host.ip}</span>
                              </button>
                            ) : (
                              <span className="font-medium text-ink">{row.host.ip}</span>
                            )}
                          </div>
                        </td>
                        <td data-label="Hostname" className="py-3 px-4 text-soft break-all">
                          {row.host.hostname || '—'}
                        </td>
                        <td data-label="Open services" className="py-3 px-4">
                          {row.host.open_ports.length > 0 ? (
                            <div className="flex flex-wrap gap-1 max-w-[280px]">
                              {row.host.open_ports.map(p => (
                                <span key={`${p.protocol}-${p.port}`} className="tag text-[10px]">
                                  {p.port}/{p.service || p.protocol}
                                </span>
                              ))}
                            </div>
                          ) : (
                            <span className="text-soft">None seen</span>
                          )}
                        </td>
                        <td data-label="Sensor" className="py-3 px-4 text-soft break-words">
                          {row.sensorName}
                        </td>
                        <td data-label="Seen in scan" className="py-3 px-4 text-soft">
                          {fmtTimeZone(row.completedAt, zone)}
                        </td>
                      </tr>
                      {isOpen && banners.length > 0 && (
                        <tr id={detailId}>
                          <td colSpan={5} className="py-3 px-4 bg-inset/40 text-left">
                            <p className="text-[10px] uppercase tracking-wider text-soft mb-1.5">Service banners</p>
                            <ul className="space-y-1.5">
                              {banners.map(p => (
                                <li key={`${p.protocol}-${p.port}`} className="space-y-0.5">
                                  <span className="tag text-[10px]">{p.port}/{p.service || p.protocol}</span>
                                  <pre className="p-2 rounded-md border border-line bg-inset text-[11px] whitespace-pre-wrap break-all text-ink max-h-32 overflow-y-auto">
                                    {p.banner}
                                  </pre>
                                </li>
                              ))}
                            </ul>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
