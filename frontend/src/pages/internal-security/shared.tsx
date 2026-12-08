import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { ChipLevel } from '../../components/StatusChip';
import type {
  NetworkFindingCategory,
  NetworkFindingSeverity,
  NetworkFindingStatus,
  NetworkRunStatus,
  NetworkSensorConnectivity,
} from '../../lib/api';

/** Shared building blocks for the Internal Security page and its tabs. */

export const CARD = 'rounded-lg border border-line bg-raised';
export const FINDINGS_PAGE_SIZE = 50;

export const CONNECTIVITY_CHIP: Record<NetworkSensorConnectivity, { level: ChipLevel; label: string }> = {
  online: { level: 'ok', label: 'Online' },
  offline: { level: 'idle', label: 'Offline' },
  pending_enrollment: { level: 'warn', label: 'Pending enrollment' },
  paused: { level: 'warn', label: 'Paused' },
  revoked: { level: 'idle', label: 'Revoked' },
};

export const RUN_CHIP: Record<NetworkRunStatus, { level: ChipLevel; label: string }> = {
  queued: { level: 'warn', label: 'Queued' },
  running: { level: 'warn', label: 'Running' },
  completed: { level: 'ok', label: 'Completed' },
  failed: { level: 'bad', label: 'Failed' },
  cancelled: { level: 'idle', label: 'Cancelled' },
};

export const PROGRESS_PHASE_LABELS: Record<string, string> = {
  discovering_hosts: 'Discovering live hosts',
  probing_ports: 'Probing open ports',
  running_checks: 'Running security checks',
  uploading: 'Uploading results',
  completed: 'Completed',
};

export const SEV_CHIP: Record<NetworkFindingSeverity, ChipLevel> = {
  critical: 'bad',
  high: 'warn',
  medium: 'warn',
  low: 'idle',
  info: 'idle',
};

export const FINDING_STATUS_CHIP: Record<NetworkFindingStatus, { level: ChipLevel; label: string }> = {
  open: { level: 'bad', label: 'Open' },
  accepted: { level: 'warn', label: 'Accepted risk' },
  resolved: { level: 'ok', label: 'Resolved' },
};

export const CATEGORY_LABELS: Record<NetworkFindingCategory, string> = {
  active_directory: 'Active Directory',
  exposed_services: 'Exposed Services',
  remote_access: 'Remote Access',
  internal_tls: 'Internal TLS',
};

export function CopyButton({
  text,
  label = 'Copy',
  onCopied,
}: {
  text: string;
  label?: string;
  onCopied?: () => void;
}) {
  const [done, setDone] = useState(false);
  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setDone(true);
      onCopied?.();
      window.setTimeout(() => setDone(false), 1800);
    } catch {
      // Clipboard API may be unavailable on non-HTTPS dev origins.
    }
  };
  return (
    <button
      type="button"
      onClick={handleCopy}
      className="btn-mini inline-flex items-center gap-1.5"
      aria-label={done ? 'Copied to clipboard' : label}
    >
      {done ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
      <span>{done ? 'COPIED' : label.toUpperCase()}</span>
    </button>
  );
}

/** Short relative time ("just now", "5m ago", "2h ago", "3d ago"); older or unparseable values fall back to `fallback`. */
export function timeAgo(iso: string | null | undefined, fallback: (iso: string) => string, now: number = Date.now()): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  const mins = Math.floor((now - ms) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return fallback(iso);
}
