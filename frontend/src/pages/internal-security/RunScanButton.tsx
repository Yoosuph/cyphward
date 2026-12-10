import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { ChevronDown, Play } from 'lucide-react';
import { humanError } from '../../components/ui/StatePanels';
import { useToast } from '../../components/Toast';
import { queueNetworkScanRun, type NetworkScannerOverview, type NetworkSensor } from '../../lib/api';
import type { InternalSecurityData } from './useInternalSecurityData';

/**
 * Header "Run scan" action. One active sensor: a plain button (it queues even while the sensor is offline;
 * the run waits for it to connect). Several active sensors: a menu of the online ones. A scan is queued with
 * the sensor's own allowed ranges (the queue-run call with no overrides); per-sensor scans with custom
 * ranges or ports stay in Sensors & setup.
 */
export default function RunScanButton({
  overview,
  loadOverview,
  suspended,
}: {
  overview: NetworkScannerOverview;
  loadOverview: InternalSecurityData['loadOverview'];
  suspended: boolean;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const activeSensors = overview.sensors.filter(s => s.status === 'active');
  const onlineSensors = activeSensors.filter(s => s.connectivity === 'online');
  const liveSensorIds = new Set(
    overview.recent_runs.filter(r => r.status === 'queued' || r.status === 'running').map(r => r.sensor_id),
  );

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [menuOpen]);

  useEffect(() => {
    if (menuOpen) itemRefs.current.find(el => el && !el.disabled)?.focus();
  }, [menuOpen]);

  if (activeSensors.length === 0) return null;

  const queue = async (sensor: NetworkSensor) => {
    setMenuOpen(false);
    setBusy(true);
    try {
      await queueNetworkScanRun(sensor.id, {});
      toast(`Queued scan for "${sensor.name}". Watching live progress…`);
      // Not a background poll: a poll already in flight predates the POST, and this reload must not be skipped,
      // or the live panel (and the disabled state) could wait for the next 30s poll.
      await loadOverview(true, false);
    } catch (err) {
      toast(humanError(err, 'Could not queue scan run.'));
    } finally {
      setBusy(false);
    }
  };

  if (activeSensors.length === 1) {
    const sensor = activeSensors[0];
    const live = liveSensorIds.has(sensor.id);
    return (
      <button
        type="button"
        className="btn btn-solid inline-flex items-center gap-1.5"
        disabled={busy || suspended || live}
        title={
          suspended
            ? 'Organization is suspended'
            : live
              ? 'A scan is already queued or running on this sensor'
              : sensor.connectivity === 'online'
                ? `Scan the allowed ranges of ${sensor.name}`
                : `${sensor.name} is offline; the scan will start when it connects`
        }
        onClick={() => void queue(sensor)}
        data-testid="is-run-scan"
      >
        <Play size={14} aria-hidden="true" />
        <span>RUN SCAN</span>
      </button>
    );
  }

  const noneOnline = onlineSensors.length === 0;
  // Every online sensor already has a queued or running scan: the menu would only hold disabled items.
  const allBusy = !noneOnline && onlineSensors.every(s => liveSensorIds.has(s.id));
  itemRefs.current.length = onlineSensors.length;

  const onMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = itemRefs.current.filter((el): el is HTMLButtonElement => Boolean(el && !el.disabled));
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      setMenuOpen(false);
      triggerRef.current?.focus();
    } else if (e.key === 'ArrowDown' && items.length > 0) {
      e.preventDefault();
      items[(idx + 1) % items.length].focus();
    } else if (e.key === 'ArrowUp' && items.length > 0) {
      e.preventDefault();
      items[(idx - 1 + items.length) % items.length].focus();
    } else if (e.key === 'Tab') {
      setMenuOpen(false);
    }
  };

  return (
    <div ref={wrapRef} className="relative" onKeyDown={menuOpen ? onMenuKeyDown : undefined}>
      <button
        ref={triggerRef}
        type="button"
        className="btn btn-solid inline-flex items-center gap-1.5"
        disabled={busy || suspended || noneOnline || allBusy}
        title={
          suspended
            ? 'Organization is suspended'
            : noneOnline
              ? 'No sensor is online right now'
              : allBusy
                ? 'A scan is already queued or running on every online sensor'
                : 'Choose a sensor to scan'
        }
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen(v => !v)}
        data-testid="is-run-scan"
      >
        <Play size={14} aria-hidden="true" />
        <span>RUN SCAN</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {menuOpen && (
        <div
          role="menu"
          aria-label="Choose a sensor to scan"
          className="absolute right-0 z-30 mt-1.5 min-w-[240px] max-w-[min(320px,calc(100vw-2rem))] rounded-lg border border-line bg-raised shadow-lg p-1"
        >
          {onlineSensors.map((sensor, i) => {
            const live = liveSensorIds.has(sensor.id);
            return (
              <button
                key={sensor.id}
                ref={el => {
                  itemRefs.current[i] = el;
                }}
                type="button"
                role="menuitem"
                disabled={live}
                onClick={() => void queue(sensor)}
                className="w-full text-left px-3 py-2 rounded-md text-xs mono text-ink hover:bg-inset/60 focus:bg-inset/60 focus:outline-none disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <span className="block font-medium truncate">{sensor.name}</span>
                <span className="block text-[11px] text-soft truncate">
                  {live ? 'Scan already queued or running' : sensor.allowed_cidrs.join(', ') || 'Allowed ranges not reported yet'}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
