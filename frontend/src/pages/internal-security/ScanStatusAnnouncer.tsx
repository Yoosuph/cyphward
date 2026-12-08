import { useEffect, useRef, useState } from 'react';
import type { NetworkScanRun } from '../../lib/api';
import { PROGRESS_PHASE_LABELS } from './shared';

const ENDED: Record<string, string> = {
  completed: 'Scan completed',
  failed: 'Scan failed',
  cancelled: 'Scan cancelled',
};

/**
 * Screen-reader announcements for live scans: a visually hidden `role="status"` that changes only when a run's
 * status or phase changes, or when a run ends. Percent and counters are left out on purpose: they change every
 * poll and would be re-announced continuously. Mounted for the whole page so completion is announced even after
 * the live panel unmounts.
 */
export default function ScanStatusAnnouncer({ runs }: { runs: NetworkScanRun[] }) {
  const [message, setMessage] = useState('');
  // Last announced phase per live run (id → { sensor name, phase text }); null until the first render is recorded.
  const liveRef = useRef<Map<string, { name: string; phase: string }> | null>(null);

  useEffect(() => {
    const live = new Map<string, { name: string; phase: string }>();
    for (const run of runs) {
      if (run.status !== 'queued' && run.status !== 'running') continue;
      const phase =
        run.status === 'queued' ? 'scan queued' : PROGRESS_PHASE_LABELS[run.progress?.phase || ''] || 'scan started';
      live.set(run.id, { name: run.sensor_name || 'Sensor', phase });
    }
    const before = liveRef.current;
    liveRef.current = live;
    // First render: record what is live without announcing it (the panel itself is on screen).
    if (before === null) return;

    const parts: string[] = [];
    for (const [id, prev] of before) {
      if (live.has(id)) continue;
      const ended = runs.find(r => r.id === id);
      parts.push(`${(ended && ENDED[ended.status]) || 'Scan finished'} on ${prev.name}.`);
    }
    for (const [id, now] of live) {
      if (before.get(id)?.phase !== now.phase) parts.push(`${now.name}: ${now.phase}.`);
    }
    // A quiet poll (same phases, nothing ended) leaves the previous text in place, so nothing is re-announced.
    if (parts.length > 0) setMessage(parts.join(' '));
  }, [runs]);

  return (
    <p role="status" className="sr-only" data-testid="is-scan-status">
      {message}
    </p>
  );
}
