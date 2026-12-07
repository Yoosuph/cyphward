import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Check,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  KeyRound,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Server,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
  XCircle,
} from 'lucide-react';
import { PageHead } from '../components/ui';
import { EmptyPanel, ErrorPanel, humanError } from '../components/ui/StatePanels';
import { NetworkScannerSkeleton } from '../components/skeletons/RouteSkeleton';
import Drawer from '../components/Drawer';
import StatusChip, { type ChipLevel } from '../components/StatusChip';
import { useConfirm } from '../components/ConfirmDialog';
import { useToast } from '../components/Toast';
import { useAuth } from '../lib/auth';
import { useOrgZone } from '../lib/orgZone';
import { useOrgSuspended } from '../lib/useOrgSuspended';
import {
  cancelNetworkScanRun,
  createNetworkSensor,
  getNetworkScannerOverview,
  getNetworkScanRun,
  listAdminNetworkSensors,
  listNetworkFindings,
  queueNetworkScanRun,
  revokeNetworkSensor,
  updateNetworkFinding,
  updateNetworkSensor,
  type CreateNetworkSensorResponse,
  type NetworkFinding,
  type NetworkFindingCategory,
  type NetworkFindingSeverity,
  type NetworkFindingStatus,
  type NetworkFindingsResponse,
  type NetworkRunDetail,
  type NetworkRunStatus,
  type NetworkScanRun,
  type NetworkScannerOverview,
  type NetworkSensor,
  type NetworkSensorConnectivity,
} from '../lib/api';
import {
  FIELD_BOX,
  FIELD_LABEL,
  GrowthGate,
  ReadOnlyNote,
  fmtTimeZone,
  isGrowthGate,
} from './compliance/shared';

/**
 * Network Scanner (/network-scanner): Customer-controlled internal LAN & Active Directory sensor.
 *
 * Security invariants:
 * - One-time enrollment tokens (`cws_enroll_...`) are shown once in the enrollment wizard,
 *   never persisted in browser storage, and cleared immediately via `clearOnClose` + state reset.
 * - Generated setup commands pass tokens via `CYPHWARD_ENROLL_TOKEN` (never CLI `--token` flags)
 *   and strictly validate any user-edited CIDR preview before interpolating into shell snippets.
 * - Protective revocation (`DELETE /sensors/{id}` + `GET /sensors`) stays available to admins
 *   even while suspended or on downgraded/lapsed plans.
 */

const CARD = 'rounded-lg border border-line bg-raised';
const SAFE_CIDR_RE = /^[0-9a-fA-F:./]+$/;
const FINDINGS_PAGE_SIZE = 50;

const TABS = ['sensors', 'findings', 'catalog'] as const;
type TabId = (typeof TABS)[number];

const CONNECTIVITY_CHIP: Record<NetworkSensorConnectivity, { level: ChipLevel; label: string }> = {
  online: { level: 'ok', label: 'Online' },
  offline: { level: 'idle', label: 'Offline' },
  pending_enrollment: { level: 'warn', label: 'Pending enrollment' },
  paused: { level: 'warn', label: 'Paused' },
  revoked: { level: 'idle', label: 'Revoked' },
};

const RUN_CHIP: Record<NetworkRunStatus, { level: ChipLevel; label: string }> = {
  queued: { level: 'warn', label: 'Queued' },
  running: { level: 'warn', label: 'Running' },
  completed: { level: 'ok', label: 'Completed' },
  failed: { level: 'bad', label: 'Failed' },
  cancelled: { level: 'idle', label: 'Cancelled' },
};

const SEV_CHIP: Record<NetworkFindingSeverity, ChipLevel> = {
  critical: 'bad',
  high: 'warn',
  medium: 'warn',
  low: 'idle',
  info: 'idle',
};

const FINDING_STATUS_CHIP: Record<NetworkFindingStatus, { level: ChipLevel; label: string }> = {
  open: { level: 'bad', label: 'Open' },
  accepted: { level: 'warn', label: 'Accepted risk' },
  resolved: { level: 'ok', label: 'Resolved' },
};

const CATEGORY_LABELS: Record<NetworkFindingCategory, string> = {
  active_directory: 'Active Directory',
  exposed_services: 'Exposed Services',
  remote_access: 'Remote Access',
  internal_tls: 'Internal TLS',
};

const V1_PREVIEW_HIGHLIGHTS = [
  'Single static Go binary for Linux (amd64/arm64) and Windows (.exe) — zero dependencies, zero inbound firewall ports.',
  'Customer-owned local scope file (sensor-config.yaml) hard-enforces RFC1918 CIDRs, exclusions, and rate limits; cloud sessions cannot expand scope.',
  '12 pure-Go, zero-lockout exposure checks: SMBv1, SMB Signing, Anonymous/Cleartext LDAP, Telnet/WinRM/VNC/RDP-NLA, unauthenticated Redis/Docker/MongoDB/Elasticsearch/Memcached/FTP, internal admin panels, and weak internal TLS.',
  'Supports both on-demand one-shot CLI scans and background daemon/service operation (systemd / Windows Service).',
];

function stripControls(value: string): string {
  return value.replace(/[\x00-\x1f\x7f]/g, '');
}

function shellSingleQuote(value: string): string {
  return `'${stripControls(value).replace(/'/g, "'\\''")}'`;
}

function psSingleQuote(value: string): string {
  // PowerShell treats ASCII ' and Unicode smart single quotes as string delimiters.
  return `'${stripControls(value).replace(/['\u2018\u2019\u201a\u201b]/g, "''")}'`;
}

function sanitizeNoteForApi(raw: string): string | null {
  const collapsed = raw.replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '').replace(/\s{2,}/g, ' ').trim();
  return collapsed ? collapsed.slice(0, 500) : null;
}

function buildEnrollSnippets(
  platform: 'linux' | 'windows',
  mode: 'oneshot' | 'service',
  apiUrl: string,
  token: string,
  cidr: string,
): { enrollCmd: string; runCmd: string } {
  const safeCidr = SAFE_CIDR_RE.test(cidr.trim()) && cidr.trim().length > 0 ? cidr.trim() : '192.168.1.0/24';
  if (platform === 'windows') {
    const enrollCmd = [
      `$env:CYPHWARD_ENROLL_TOKEN = ${psSingleQuote(token)}`,
      `.\\cyphward-sensor-windows-amd64.exe enroll --api ${psSingleQuote(apiUrl)} --allow-cidr ${psSingleQuote(safeCidr)}`,
      `Remove-Item Env:CYPHWARD_ENROLL_TOKEN`,
    ].join('\n');
    const runCmd =
      mode === 'service'
        ? [
            `# Run in an elevated (Administrator) PowerShell to install as NT AUTHORITY\\LocalService:`,
            `.\\cyphward-sensor-windows-amd64.exe service install`,
          ].join('\n')
        : `.\\cyphward-sensor-windows-amd64.exe scan`;
    return { enrollCmd, runCmd };
  }

  if (mode === 'service') {
    return {
      enrollCmd: [
        `# 1. Install root-owned binary (use cyphward-sensor-linux-arm64 on ARM64 hosts):`,
        `sudo install -m 0755 -o root -g root ./cyphward-sensor-linux-amd64 /usr/local/bin/cyphward-sensor`,
        `sudo install -d -m 0755 /etc/cyphward-sensor`,
        `export CYPHWARD_ENROLL_TOKEN=${shellSingleQuote(token)}`,
        `sudo --preserve-env=CYPHWARD_ENROLL_TOKEN /usr/local/bin/cyphward-sensor enroll --api ${shellSingleQuote(apiUrl)} --allow-cidr ${shellSingleQuote(safeCidr)} --config /etc/cyphward-sensor/sensor-config.yaml`,
        `unset CYPHWARD_ENROLL_TOKEN`,
      ].join('\n'),
      runCmd: `sudo /usr/local/bin/cyphward-sensor service install --config /etc/cyphward-sensor/sensor-config.yaml`,
    };
  }

  return {
    enrollCmd: [
      `# Use cyphward-sensor-linux-arm64 on ARM64 hosts:`,
      `chmod +x ./cyphward-sensor-linux-amd64`,
      `export CYPHWARD_ENROLL_TOKEN=${shellSingleQuote(token)}`,
      `./cyphward-sensor-linux-amd64 enroll --api ${shellSingleQuote(apiUrl)} --allow-cidr ${shellSingleQuote(safeCidr)}`,
      `unset CYPHWARD_ENROLL_TOKEN`,
    ].join('\n'),
    runCmd: `./cyphward-sensor-linux-amd64 scan`,
  };
}

function CopyButton({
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

export default function NetworkScanner() {
  const { organization } = useAuth();
  const zone = useOrgZone();
  const suspended = useOrgSuspended();
  const confirm = useConfirm();
  const toast = useToast();

  const isAdmin = ['owner', 'admin'].includes((organization?.membership_role || 'member').toLowerCase());

  // Core data state
  const [overview, setOverview] = useState<NetworkScannerOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadErr, setLoadErr] = useState<unknown>(null);
  const [disabledFlag, setDisabledFlag] = useState(false);
  const [downgradedSensors, setDowngradedSensors] = useState<NetworkSensor[]>([]);

  // Active tab & view toggles
  const [tab, setTab] = useState<TabId>('sensors');
  const [showDownloads, setShowDownloads] = useState(false);
  const [includeRevoked, setIncludeRevoked] = useState(false);

  // Findings tab state (debounced search + pagination)
  const [findingsData, setFindingsData] = useState<NetworkFindingsResponse | null>(null);
  const [findingsLoading, setFindingsLoading] = useState(false);
  const [fStatus, setFStatus] = useState<NetworkFindingStatus | 'all'>('open');
  const [fSeverity, setFSeverity] = useState<NetworkFindingSeverity | ''>('');
  const [fCategory, setFCategory] = useState<NetworkFindingCategory | ''>('');
  const [fSensorId, setFSensorId] = useState<string>('');
  const [fQueryInput, setFQueryInput] = useState<string>('');
  const [fQuery, setFQuery] = useState<string>('');
  const [fOffset, setFOffset] = useState<number>(0);

  // Add Sensor & Enrollment Wizard drawer
  const [addOpen, setAddOpen] = useState(false);
  const [newSensorName, setNewSensorName] = useState('');
  const [creatingSensor, setCreatingSensor] = useState(false);
  const [createErr, setCreateErr] = useState<string | null>(null);
  const [createdEnrollment, setCreatedEnrollment] = useState<CreateNetworkSensorResponse | null>(null);
  const [enrollPlatform, setEnrollPlatform] = useState<'linux' | 'windows'>('linux');
  const [enrollMode, setEnrollMode] = useState<'oneshot' | 'service'>('oneshot');
  const [cidrPreview, setCidrPreview] = useState('192.168.1.0/24');

  // Rename sensor drawer
  const [renameTarget, setRenameTarget] = useState<NetworkSensor | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renaming, setRenaming] = useState(false);

  // Queue Run drawer
  const [queueTarget, setQueueTarget] = useState<NetworkSensor | null>(null);
  const [queueCidrsText, setQueueCidrsText] = useState('');
  const [queuePortsText, setQueuePortsText] = useState('');
  const [queueing, setQueueing] = useState(false);
  const [queueErr, setQueueErr] = useState<string | null>(null);

  // Run Detail drawer (never stacked behind Finding Detail — tracks returnToRunId cleanly)
  const [runDrawerId, setRunDrawerId] = useState<string | null>(null);
  const [runDetail, setRunDetail] = useState<NetworkRunDetail | null>(null);
  const [runDetailLoading, setRunDetailLoading] = useState(false);

  // Finding Detail drawer
  const [activeFinding, setActiveFinding] = useState<NetworkFinding | null>(null);
  const [returnToRunId, setReturnToRunId] = useState<string | null>(null);
  const [acceptNote, setAcceptNote] = useState('');
  const [updatingFinding, setUpdatingFinding] = useState(false);

  // Busy states for inline row buttons
  const [busySensorId, setBusySensorId] = useState<string | null>(null);
  const [busyRunId, setBusyRunId] = useState<string | null>(null);

  // Request sequence refs & one-time auto-open flag
  const overviewSeqRef = useRef(0);
  const findingsSeqRef = useRef(0);
  const runSeqRef = useRef(0);
  const initializedDownloadsRef = useRef(false);
  const overviewLoadedRef = useRef(false);
  const tabRefs = useRef<Record<TabId, HTMLButtonElement | null>>({
    sensors: null,
    findings: null,
    catalog: null,
  });

  // Accessible IDs
  const sensorNameId = useId();
  const cidrPreviewId = useId();
  const osGroupLabelId = useId();
  const modeGroupLabelId = useId();
  const renameInputId = useId();
  const queueCidrsId = useId();
  const queuePortsId = useId();
  const queueErrId = useId();
  const searchInputId = useId();
  const acceptNoteId = useId();
  const sensorsTableCaptionId = useId();
  const runsTableCaptionId = useId();
  const findingsTableCaptionId = useId();

  // Debounce findings search query (300ms) and reset pagination on filter changes.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setFQuery(fQueryInput.trim());
    }, 300);
    return () => window.clearTimeout(timer);
  }, [fQueryInput]);

  useEffect(() => {
    setFOffset(0);
  }, [fStatus, fSeverity, fCategory, fSensorId, fQuery]);

  // Clear hidden revoked sensor filter if the selected sensor is no longer in the list.
  useEffect(() => {
    if (!overview || !fSensorId) return;
    if (!overview.sensors.some(s => s.id === fSensorId)) {
      setFSensorId('');
    }
  }, [overview, fSensorId]);

  const loadOverview = useCallback(async (silent = false, notifyOnSilentFailure = false) => {
    const seq = ++overviewSeqRef.current;
    if (!silent) setLoading(true);
    else setRefreshing(true);
    try {
      const data = await getNetworkScannerOverview(includeRevoked);
      if (seq !== overviewSeqRef.current) return;
      setOverview(data);
      overviewLoadedRef.current = true;
      setLoadErr(null);
      setDisabledFlag(false);
      setDowngradedSensors([]);
      if (!initializedDownloadsRef.current) {
        initializedDownloadsRef.current = true;
        if (data.sensors.length === 0) {
          setShowDownloads(true);
        }
      }
    } catch (err) {
      if (seq !== overviewSeqRef.current) return;
      const status = (err as { status?: number })?.status;
      if (status === 404) {
        setDisabledFlag(true);
        setLoadErr(null);
      } else if (isGrowthGate(err)) {
        setLoadErr(err);
        if (isAdmin) {
          try {
            const inv = await listAdminNetworkSensors(false);
            if (seq === overviewSeqRef.current) setDowngradedSensors(inv.sensors || []);
          } catch {
            if (seq === overviewSeqRef.current) setDowngradedSensors([]);
          }
        }
      } else if (!silent || !overviewLoadedRef.current) {
        // Only unmount into ErrorPanel on initial load; transient background poll errors never wipe active drawers.
        setLoadErr(err);
      } else if (notifyOnSilentFailure) {
        toast(humanError(err, 'Could not refresh Network Scanner data.'));
      }
    } finally {
      if (seq === overviewSeqRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [includeRevoked, isAdmin, toast]);

  const loadFindings = useCallback(async () => {
    const seq = ++findingsSeqRef.current;
    setFindingsLoading(true);
    try {
      const res = await listNetworkFindings({
        status: fStatus,
        severity: fSeverity || undefined,
        category: fCategory || undefined,
        sensor_id: fSensorId || undefined,
        q: fQuery || undefined,
        limit: FINDINGS_PAGE_SIZE,
        offset: fOffset,
      });
      if (seq !== findingsSeqRef.current) return;
      if (res.findings.length === 0 && fOffset > 0 && res.total > 0) {
        setFOffset(Math.max(0, fOffset - FINDINGS_PAGE_SIZE));
        return;
      }
      setFindingsData(res);
    } catch (err) {
      if (seq !== findingsSeqRef.current) return;
      toast(humanError(err, 'Could not load internal network findings.'));
    } finally {
      if (seq === findingsSeqRef.current) {
        setFindingsLoading(false);
      }
    }
  }, [fStatus, fSeverity, fCategory, fSensorId, fQuery, fOffset, toast]);

  const fetchRunDetail = useCallback(async (runId: string, silent = false) => {
    const seq = ++runSeqRef.current;
    if (!silent) {
      setRunDetail(null);
      setRunDetailLoading(true);
    }
    try {
      const detail = await getNetworkScanRun(runId);
      if (seq !== runSeqRef.current) return;
      setRunDetail(detail);
    } catch (err) {
      if (seq !== runSeqRef.current) return;
      if (!silent) {
        toast(humanError(err, 'Could not load scan run details.'));
        setRunDrawerId(null);
      }
    } finally {
      if (seq === runSeqRef.current && !silent) {
        setRunDetailLoading(false);
      }
    }
  }, [toast]);

  useEffect(() => {
    void loadOverview(false);
  }, [loadOverview]);

  useEffect(() => {
    if (tab === 'findings' && overview) {
      void loadFindings();
    }
  }, [tab, overview, loadFindings]);

  // Clear one-time enrollment secret on unmount.
  useEffect(() => {
    return () => {
      setCreatedEnrollment(null);
    };
  }, []);

  // Gentle auto-polling while runs are queued/running or an enrollment wizard is open.
  const hasActiveWork = useMemo(() => {
    if (!overview) return false;
    const activeRun = overview.recent_runs.some(r => r.status === 'queued' || r.status === 'running');
    const pendingWaiting = addOpen && createdEnrollment !== null;
    const activeOpenRun = runDetail !== null && (runDetail.run.status === 'queued' || runDetail.run.status === 'running');
    return activeRun || pendingWaiting || activeOpenRun;
  }, [overview, addOpen, createdEnrollment, runDetail]);

  useEffect(() => {
    if (!hasActiveWork) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadOverview(true, false);
        if (runDrawerId && runDetail && (runDetail.run.status === 'queued' || runDetail.run.status === 'running')) {
          void fetchRunDetail(runDrawerId, true);
        }
      }
    }, 10000);
    return () => window.clearInterval(id);
  }, [hasActiveWork, loadOverview, runDrawerId, runDetail, fetchRunDetail]);

  const handleTabKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight') nextIdx = (currentIndex + 1) % TABS.length;
    else if (e.key === 'ArrowLeft') nextIdx = (currentIndex - 1 + TABS.length) % TABS.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = TABS.length - 1;
    if (nextIdx !== null) {
      e.preventDefault();
      const nextTab = TABS[nextIdx];
      setTab(nextTab);
      tabRefs.current[nextTab]?.focus();
    }
  };

  const closeAddDrawer = () => {
    setAddOpen(false);
    setCreatedEnrollment(null);
    setNewSensorName('');
    setCreateErr(null);
  };

  const handleCreateSensor = async (e: FormEvent) => {
    e.preventDefault();
    const cleaned = newSensorName.trim();
    if (cleaned.length < 2) {
      setCreateErr('Enter a sensor name (at least 2 characters).');
      return;
    }
    setCreatingSensor(true);
    setCreateErr(null);
    try {
      const created = await createNetworkSensor(cleaned);
      setCreatedEnrollment(created);
      setNewSensorName('');
      toast(`Sensor "${created.sensor.name}" created. Copy its 15-minute enrollment token now.`);
      void loadOverview(true, false);
    } catch (err) {
      setCreateErr(humanError(err, 'Could not create network sensor.'));
    } finally {
      setCreatingSensor(false);
    }
  };

  const handleTogglePause = async (sensor: NetworkSensor) => {
    const nextStatus = sensor.status === 'paused' ? 'active' : 'paused';
    setBusySensorId(sensor.id);
    try {
      await updateNetworkSensor(sensor.id, { status: nextStatus });
      toast(nextStatus === 'paused' ? `Paused "${sensor.name}".` : `Resumed "${sensor.name}".`);
      await loadOverview(true, true);
    } catch (err) {
      toast(humanError(err, 'Could not update sensor status.'));
    } finally {
      setBusySensorId(null);
    }
  };

  const handleRenameSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!renameTarget) return;
    const cleaned = renameValue.trim();
    if (cleaned.length < 2) {
      toast('Sensor name must be at least 2 characters.');
      return;
    }
    setRenaming(true);
    try {
      await updateNetworkSensor(renameTarget.id, { name: cleaned });
      toast(`Renamed sensor to "${cleaned}".`);
      setRenameTarget(null);
      await loadOverview(true, true);
    } catch (err) {
      toast(humanError(err, 'Could not rename sensor.'));
    } finally {
      setRenaming(false);
    }
  };

  const handleRevoke = async (sensor: NetworkSensor) => {
    const ok = await confirm({
      title: `Revoke "${sensor.name}"?`,
      body: 'This immediately invalidates the sensor API key, cancels any queued or running scans for this sensor, and cannot be undone. Existing historical findings remain visible.',
      confirmLabel: 'Revoke sensor',
      danger: true,
    });
    if (!ok) return;
    setBusySensorId(sensor.id);
    try {
      const res = await revokeNetworkSensor(sensor.id);
      toast(
        res.runs_cancelled > 0
          ? `Revoked "${sensor.name}" and cancelled ${res.runs_cancelled} active run(s).`
          : `Revoked "${sensor.name}".`,
      );
      await loadOverview(true, false);
    } catch (err) {
      toast(humanError(err, 'Could not revoke sensor.'));
    } finally {
      setBusySensorId(null);
    }
  };

  const openQueueDrawer = (sensor: NetworkSensor) => {
    setQueueTarget(sensor);
    setQueueCidrsText((sensor.allowed_cidrs || []).join(', '));
    setQueuePortsText('');
    setQueueErr(null);
  };

  const handleQueueRun = async (e: FormEvent) => {
    e.preventDefault();
    if (!queueTarget) return;
    const cidrs = queueCidrsText
      .split(/[\s,]+/)
      .map(s => s.trim())
      .filter(Boolean);
    const rawPorts = queuePortsText
      .split(/[\s,]+/)
      .map(s => s.trim())
      .filter(Boolean);
    const ports: number[] = [];
    for (const token of rawPorts) {
      if (!/^\d+$/.test(token)) {
        setQueueErr(`Invalid port "${token}". Enter comma-separated TCP ports (1–65535).`);
        return;
      }
      const num = Number(token);
      if (num < 1 || num > 65535) {
        setQueueErr(`Port ${num} is out of range (1–65535).`);
        return;
      }
      ports.push(num);
    }
    setQueueing(true);
    setQueueErr(null);
    try {
      await queueNetworkScanRun(queueTarget.id, {
        ...(cidrs.length > 0 ? { requested_cidrs: cidrs } : {}),
        ...(ports.length > 0 ? { ports } : {}),
      });
      toast(`Queued scan for "${queueTarget.name}".`);
      setQueueTarget(null);
      await loadOverview(true, true);
    } catch (err) {
      setQueueErr(humanError(err, 'Could not queue scan run.'));
    } finally {
      setQueueing(false);
    }
  };

  const handleCancelRun = async (run: NetworkScanRun) => {
    setBusyRunId(run.id);
    try {
      await cancelNetworkScanRun(run.id);
      toast('Scan run cancelled.');
      await loadOverview(true, false);
      if (runDrawerId === run.id) {
        await fetchRunDetail(run.id, true);
      }
    } catch (err) {
      toast(humanError(err, 'Could not cancel scan run.'));
    } finally {
      setBusyRunId(null);
    }
  };

  const openRunDetail = (runId: string) => {
    setActiveFinding(null);
    setReturnToRunId(null);
    setRunDrawerId(runId);
    void fetchRunDetail(runId, false);
  };

  const openFindingDetail = (finding: NetworkFinding, fromRunId: string | null = null) => {
    // Avoid stacking two Drawers on top of each other; store returnToRunId for a clean back link.
    if (fromRunId) {
      setRunDrawerId(null);
      setReturnToRunId(fromRunId);
    } else {
      setReturnToRunId(null);
    }
    setActiveFinding(finding);
    setAcceptNote(finding.accepted_note || '');
  };

  const closeFindingDetail = () => {
    setActiveFinding(null);
    setReturnToRunId(null);
  };

  const handleFindingStatus = async (status: NetworkFindingStatus) => {
    if (!activeFinding) return;
    setUpdatingFinding(true);
    try {
      const normalizedNote = status === 'accepted' ? sanitizeNoteForApi(acceptNote) : null;
      const res = await updateNetworkFinding(activeFinding.id, {
        status,
        accepted_note: normalizedNote,
      });
      setActiveFinding(res.finding);
      setAcceptNote(res.finding.accepted_note || '');
      setRunDetail(prev =>
        prev
          ? {
              ...prev,
              findings: prev.findings.map(f => (f.id === res.finding.id ? res.finding : f)),
            }
          : prev,
      );
      toast(
        status === 'accepted'
          ? 'Finding marked as accepted risk.'
          : status === 'resolved'
            ? 'Finding marked as resolved.'
            : 'Finding reopened.',
      );
      void loadOverview(true, false);
      if (tab === 'findings') void loadFindings();
    } catch (err) {
      toast(humanError(err, 'Could not update finding status.'));
    } finally {
      setUpdatingFinding(false);
    }
  };

  // ── Loading, Disabled & Plan Gate States ────────────────────────────────
  if (loading) return <NetworkScannerSkeleton />;

  if (disabledFlag) {
    return (
      <div className="space-y-6 max-w-7xl mx-auto pb-12">
        <PageHead
          title="Network Scanner"
          note="Customer-controlled internal LAN & Active Directory sensor."
        />
        <div className={`${CARD} p-6 space-y-2`}>
          <p className="eyebrow">NOT ENABLED</p>
          <p className="text-sm text-soft">
            Network Scanner is currently disabled in this environment. Contact your workspace administrator or Cyphward support if you expect it to be available.
          </p>
        </div>
      </div>
    );
  }

  if (loadErr && isGrowthGate(loadErr)) {
    return (
      <div className="space-y-6 max-w-7xl mx-auto pb-12">
        <PageHead
          title="Network Scanner"
          note="Customer-controlled internal LAN & Active Directory sensor — runs inside your private network with zero inbound firewall ports."
        />
        <GrowthGate what="Network Scanner (internal network & Active Directory sensor)" plan="Scale" />

        <section className={`${CARD} p-6 space-y-4`}>
          <div>
            <p className="eyebrow">HOW IT WORKS</p>
            <h2 className="text-lg font-medium mt-1">Audit private office &amp; server networks safely</h2>
          </div>
          <ul className="space-y-2.5 text-sm text-soft">
            {V1_PREVIEW_HIGHLIGHTS.map(item => (
              <li key={item} className="flex items-start gap-2.5">
                <ShieldCheck size={16} className="text-ok shrink-0 mt-0.5" aria-hidden="true" />
                <span>{item}</span>
              </li>
            ))}
          </ul>
        </section>

        {isAdmin && downgradedSensors.length > 0 && (
          <section className={`${CARD} p-6 space-y-4`}>
            <div>
              <p className="eyebrow">PROTECTIVE ACCESS CONTROL</p>
              <h2 className="text-base font-medium mt-1">Previously deployed sensors</h2>
              <p className="text-xs text-soft mt-1">
                New scans are paused while your plan is outside Scale/Enterprise, but you can revoke deployed sensor credentials at any time.
              </p>
            </div>
            <div className="space-y-2">
              {downgradedSensors.map(sensor => {
                const chip = CONNECTIVITY_CHIP[sensor.connectivity] || CONNECTIVITY_CHIP.offline;
                return (
                  <div key={sensor.id} className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-md border border-line bg-inset/40">
                    <div className="space-y-0.5">
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-sm">{sensor.name}</span>
                        <StatusChip level={chip.level}>{chip.label}</StatusChip>
                      </div>
                      <p className="text-xs mono text-soft">
                        {sensor.hostname || 'Not enrolled yet'} · {sensor.api_key_prefix || 'Pending key'}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={busySensorId === sensor.id}
                      onClick={() => handleRevoke(sensor)}
                      aria-label={`Revoke sensor ${sensor.name}`}
                      className="btn-mini text-bad border-bad/40 hover:bg-bad/10 inline-flex items-center gap-1.5"
                    >
                      <Trash2 size={12} aria-hidden="true" />
                      <span>REVOKE</span>
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
        )}
      </div>
    );
  }

  if (loadErr || !overview) {
    return (
      <div className="space-y-6 max-w-7xl mx-auto pb-12">
        <PageHead
          title="Network Scanner"
          note="Customer-controlled internal LAN & Active Directory sensor."
        />
        <ErrorPanel
          title="We could not load Network Scanner"
          message={humanError(loadErr, 'The Network Scanner service did not respond.')}
          onRetry={() => loadOverview(false)}
        />
      </div>
    );
  }

  const atSensorCap = overview.active_sensor_count >= overview.max_sensors;
  const cidrPreviewValid = SAFE_CIDR_RE.test(cidrPreview.trim()) && cidrPreview.trim().length > 0;
  const enrollSnippets = createdEnrollment
    ? buildEnrollSnippets(enrollPlatform, enrollMode, createdEnrollment.api_url, createdEnrollment.enrollment_token, cidrPreview)
    : null;

  const findingsTotal = findingsData?.total ?? 0;
  const findingsStart = findingsTotal === 0 ? 0 : fOffset + 1;
  const findingsEnd = Math.min(fOffset + (findingsData?.findings.length ?? 0), findingsTotal);

  return (
    <div className="space-y-6 max-w-7xl mx-auto pb-12">
      <PageHead
        title="Network Scanner"
        note="Customer-controlled internal network & Active Directory sensor — runs inside your private LAN with zero inbound firewall ports and zero account-lockout risk."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setShowDownloads(v => !v)}
              aria-expanded={showDownloads}
              className="btn btn-ghost inline-flex items-center gap-1.5"
            >
              <Download size={14} aria-hidden="true" />
              <span>DOWNLOAD SENSOR</span>
            </button>
            <button
              type="button"
              onClick={() => {
                void loadOverview(true, true);
                if (tab === 'findings') void loadFindings();
              }}
              disabled={refreshing}
              className="btn btn-ghost inline-flex items-center gap-1.5"
              aria-label="Refresh Network Scanner data"
            >
              <RefreshCw size={14} className={refreshing ? 'animate-spin' : ''} aria-hidden="true" />
              <span>REFRESH</span>
            </button>
            {isAdmin && (
              <button
                type="button"
                disabled={suspended || atSensorCap}
                title={
                  suspended
                    ? 'Organization is suspended'
                    : atSensorCap
                      ? `Plan sensor limit reached (${overview.active_sensor_count}/${overview.max_sensors})`
                      : 'Register a new network sensor'
                }
                onClick={() => {
                  setCreatedEnrollment(null);
                  setCreateErr(null);
                  setNewSensorName('');
                  setAddOpen(true);
                }}
                className="btn btn-solid inline-flex items-center gap-1.5"
              >
                <Plus size={14} aria-hidden="true" />
                <span>ADD SENSOR</span>
              </button>
            )}
          </div>
        }
      />

      {!isAdmin && <ReadOnlyNote />}

      {/* ── KPI Strip ──────────────────────────────────────────────────────── */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3" aria-live="polite">
        <div className={`${CARD} p-4`}>
          <p className="eyebrow">SENSORS</p>
          <p className="mt-1.5 text-2xl font-display font-medium">
            {overview.summary.sensors_online}
            <span className="text-sm text-soft font-normal mono"> / {overview.summary.sensors_total}</span>
          </p>
          <p className="text-[11px] mono text-soft mt-1">
            Online · Plan cap {overview.active_sensor_count}/{overview.max_sensors}
          </p>
        </div>

        <div className={`${CARD} p-4`}>
          <p className="eyebrow">OPEN FINDINGS</p>
          <p className="mt-1.5 text-2xl font-display font-medium">{overview.summary.open_findings}</p>
          <p className="text-[11px] mono text-soft mt-1">
            {overview.summary.accepted_findings} accepted · {overview.summary.resolved_findings} resolved
          </p>
        </div>

        <div className={`${CARD} p-4`}>
          <p className="eyebrow">CRITICAL</p>
          <p className={`mt-1.5 text-2xl font-display font-medium ${overview.summary.critical_findings > 0 ? 'text-bad' : ''}`}>
            {overview.summary.critical_findings}
          </p>
          <p className="text-[11px] mono text-soft mt-1">SMBv1, Redis, Docker, MongoDB</p>
        </div>

        <div className={`${CARD} p-4`}>
          <p className="eyebrow">HIGH</p>
          <p className={`mt-1.5 text-2xl font-display font-medium ${overview.summary.high_findings > 0 ? 'text-warn' : ''}`}>
            {overview.summary.high_findings}
          </p>
          <p className="text-[11px] mono text-soft mt-1">SMB signing, LDAP, RDP, Panels</p>
        </div>

        <div className={`${CARD} p-4 col-span-2 lg:col-span-1`}>
          <p className="eyebrow">SCAN RUNS</p>
          <p className="mt-1.5 text-2xl font-display font-medium">{overview.summary.total_runs}</p>
          <p className="text-[11px] mono text-soft mt-1">CLI one-shot &amp; daemon runs</p>
        </div>
      </div>

      {/* ── Sensor Binary Download & SHA-256 Verification Panel ───────────── */}
      {showDownloads && (
        <section className={`${CARD} p-5 space-y-4`} aria-label="Sensor binary downloads">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="eyebrow flex items-center gap-1.5">
                <Download size={12} className="text-accent" aria-hidden="true" />
                CYPHWARD-SENSOR {overview.downloads.version.toUpperCase()} · ZERO DEPENDENCIES
              </p>
              <h2 className="text-base font-medium mt-1">Download single static binary for your internal network</h2>
              <p className="text-xs text-soft mt-1 max-w-2xl">
                Run on any Linux host or Windows workstation inside your private LAN. One executable supports both on-demand CLI scans and background service mode. Scope is hard-enforced locally in <code className="mono">sensor-config.yaml</code>.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <a
                href={overview.downloads.checksums_url}
                target="_blank"
                rel="noopener noreferrer"
                className="btn-mini inline-flex items-center gap-1.5"
              >
                <span>SHA256SUMS.TXT</span>
                <ExternalLink size={11} aria-hidden="true" />
              </a>
              <a
                href={overview.downloads.release_url}
                target="_blank"
                rel="noopener noreferrer"
                className="btn-mini inline-flex items-center gap-1.5"
              >
                <span>RELEASE NOTES</span>
                <ArrowUpRight size={11} aria-hidden="true" />
              </a>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {overview.downloads.binaries.map(bin => (
              <div key={bin.id} className="rounded-md border border-line bg-inset/40 p-4 flex flex-col justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium">{bin.label}</span>
                    <span className="tag text-[10px] uppercase">{bin.os}/{bin.arch}</span>
                  </div>
                  <p className="text-[11px] mono text-soft break-all">{bin.filename}</p>
                  {bin.sha256 && (
                    <p className="text-[10px] mono text-soft/80 break-all" title={bin.sha256}>
                      SHA-256: {bin.sha256.slice(0, 24)}…
                    </p>
                  )}
                </div>
                <a
                  href={bin.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-ghost w-full justify-center text-xs inline-flex items-center gap-1.5"
                >
                  <Download size={13} aria-hidden="true" />
                  <span>DOWNLOAD {bin.os === 'windows' ? '.EXE' : 'BINARY'}</span>
                </a>
              </div>
            ))}
          </div>

          <div className="rounded-md border border-line bg-inset/60 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs mono text-soft">
            <span className="break-all">
              Verify integrity: <code className="text-ink">sha256sum -c SHA256SUMS.txt --ignore-missing</code> (Linux) · <code className="text-ink">Get-FileHash .\cyphward-sensor-windows-amd64.exe -Algorithm SHA256</code> (Windows)
            </span>
          </div>
        </section>
      )}

      {/* ── Navigation Tabs (WAI-ARIA compliant) ──────────────────────────── */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3">
        <div role="tablist" aria-label="Network Scanner views" className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: 'sensors' as const, label: `Sensors & Runs (${overview.sensors.length})`, icon: Cpu },
              { id: 'findings' as const, label: `Findings (${overview.summary.open_findings} open)`, icon: ShieldAlert },
              { id: 'catalog' as const, label: `Check Catalog (${overview.checks_catalog.length})`, icon: ShieldCheck },
            ]
          ).map((item, idx) => {
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                ref={el => {
                  tabRefs.current[item.id] = el;
                }}
                id={`ns-tab-${item.id}`}
                type="button"
                role="tab"
                aria-selected={active}
                aria-controls={`ns-panel-${item.id}`}
                tabIndex={active ? 0 : -1}
                onKeyDown={e => handleTabKeyDown(e, idx)}
                onClick={() => setTab(item.id)}
                className={`px-3.5 py-2 rounded-md text-xs mono inline-flex items-center gap-1.5 border transition-colors ${
                  active
                    ? 'border-accent/60 bg-accent/10 text-ink font-medium'
                    : 'border-transparent text-soft hover:text-ink hover:bg-inset/60'
                }`}
              >
                <item.icon size={13} aria-hidden="true" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>

        {tab === 'sensors' && (
          <label className="inline-flex items-center gap-2 text-xs mono text-soft cursor-pointer">
            <input
              type="checkbox"
              checked={includeRevoked}
              onChange={e => setIncludeRevoked(e.target.checked)}
              className="rounded border-line"
            />
            <span>Show revoked sensors</span>
          </label>
        )}
      </div>

      {/* ── TAB 1: SENSORS & RUNS ──────────────────────────────────────────── */}
      {tab === 'sensors' && (
        <div
          id="ns-panel-sensors"
          role="tabpanel"
          aria-labelledby="ns-tab-sensors"
          tabIndex={0}
          className="space-y-6 focus:outline-none"
        >
          {/* Sensors table */}
          <section className="space-y-3">
            <h2 id={sensorsTableCaptionId} className="text-sm font-medium mono uppercase tracking-wider text-soft">
              Registered Sensors
            </h2>

            {overview.sensors.length === 0 ? (
              <EmptyPanel
                icon={<Cpu size={22} />}
                title="No internal network sensors registered yet"
                help="Register your first sensor to generate a 15-minute single-use enrollment token, then run cyphward-sensor inside your private network."
                action={
                  isAdmin ? (
                    <button
                      type="button"
                      disabled={suspended}
                      onClick={() => {
                        setCreatedEnrollment(null);
                        setCreateErr(null);
                        setAddOpen(true);
                      }}
                      className="btn btn-solid inline-flex items-center gap-1.5"
                    >
                      <Plus size={14} aria-hidden="true" />
                      <span>ADD FIRST SENSOR</span>
                    </button>
                  ) : undefined
                }
              />
            ) : (
              <div className={`${CARD} overflow-hidden`}>
                <div
                  role="region"
                  tabIndex={0}
                  aria-labelledby={sensorsTableCaptionId}
                  className="overflow-x-auto w-full"
                >
                  <table className="table-stack w-full text-left text-xs mono sm:min-w-[780px]">
                    <caption className="sr-only">Registered internal network sensors</caption>
                    <thead>
                      <tr className="border-b border-line bg-inset/40 text-soft text-[11px]">
                        <th scope="col" className="py-3 px-4 font-medium">Sensor</th>
                        <th scope="col" className="py-3 px-4 font-medium">Status</th>
                        <th scope="col" className="py-3 px-4 font-medium">Host / Platform</th>
                        <th scope="col" className="py-3 px-4 font-medium">Local Allowed CIDRs</th>
                        <th scope="col" className="py-3 px-4 font-medium">Last Seen</th>
                        <th scope="col" className="py-3 px-4 font-medium text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line/60">
                      {overview.sensors.map(sensor => {
                        const chip = CONNECTIVITY_CHIP[sensor.connectivity] || CONNECTIVITY_CHIP.offline;
                        const busy = busySensorId === sensor.id;
                        const canQueue = isAdmin && !suspended && sensor.status === 'active';
                        const canTogglePause =
                          isAdmin && !suspended && (sensor.status === 'active' || sensor.status === 'paused');
                        const canRename = isAdmin && !suspended && sensor.status !== 'revoked';
                        const canRevoke = isAdmin && sensor.status !== 'revoked';

                        return (
                          <tr key={sensor.id} className="hover:bg-inset/30 transition-colors">
                            <td className="py-3 px-4 stack-title">
                              <div className="font-medium text-ink text-sm">{sensor.name}</div>
                              <div className="text-[11px] text-soft mt-0.5">
                                {sensor.api_key_prefix
                                  ? `Key: ${sensor.api_key_prefix}…`
                                  : sensor.status === 'pending_enrollment' && sensor.enrollment_expires_at
                                    ? `Enroll expires: ${fmtTimeZone(sensor.enrollment_expires_at, zone)}`
                                    : 'No active key'}
                              </div>
                            </td>
                            <td data-label="Status" className="py-3 px-4">
                              <StatusChip level={chip.level}>{chip.label}</StatusChip>
                            </td>
                            <td data-label="Host / Platform" className="py-3 px-4">
                              {sensor.hostname ? (
                                <div>
                                  <div className="text-ink">{sensor.hostname}</div>
                                  <div className="text-[11px] text-soft">
                                    {sensor.os}/{sensor.arch} · {sensor.sensor_version || 'unknown'}
                                  </div>
                                </div>
                              ) : (
                                <span className="text-soft">Awaiting enrollment</span>
                              )}
                            </td>
                            <td data-label="Local Allowed CIDRs" className="py-3 px-4">
                              {sensor.allowed_cidrs.length > 0 ? (
                                <div className="flex flex-wrap gap-1 max-w-[220px]">
                                  {sensor.allowed_cidrs.slice(0, 4).map(cidr => (
                                    <span key={cidr} className="tag text-[10px]">{cidr}</span>
                                  ))}
                                  {sensor.allowed_cidrs.length > 4 && (
                                    <span className="tag text-[10px]">+{sensor.allowed_cidrs.length - 4}</span>
                                  )}
                                </div>
                              ) : (
                                <span className="text-soft">—</span>
                              )}
                            </td>
                            <td data-label="Last Seen" className="py-3 px-4 text-soft">
                              {fmtTimeZone(sensor.last_seen_at, zone)}
                            </td>
                            <td data-label="Actions" className="py-3 px-4">
                              <div className="flex flex-wrap items-center justify-end gap-1.5">
                                {canQueue && (
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => openQueueDrawer(sensor)}
                                    className="btn-mini inline-flex items-center gap-1"
                                    aria-label={`Run scan on ${sensor.name}`}
                                  >
                                    <Play size={11} aria-hidden="true" />
                                    <span>RUN SCAN</span>
                                  </button>
                                )}
                                {canTogglePause && (
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => handleTogglePause(sensor)}
                                    className="btn-mini inline-flex items-center gap-1"
                                    aria-label={sensor.status === 'paused' ? `Resume ${sensor.name}` : `Pause ${sensor.name}`}
                                  >
                                    {sensor.status === 'paused' ? (
                                      <Play size={11} aria-hidden="true" />
                                    ) : (
                                      <Pause size={11} aria-hidden="true" />
                                    )}
                                    <span>{sensor.status === 'paused' ? 'RESUME' : 'PAUSE'}</span>
                                  </button>
                                )}
                                {canRename && (
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => {
                                      setRenameTarget(sensor);
                                      setRenameValue(sensor.name);
                                    }}
                                    className="btn-mini inline-flex items-center gap-1"
                                    aria-label={`Rename ${sensor.name}`}
                                  >
                                    <Pencil size={11} aria-hidden="true" />
                                  </button>
                                )}
                                {canRevoke && (
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => handleRevoke(sensor)}
                                    className="btn-mini text-bad border-bad/30 hover:bg-bad/10 inline-flex items-center gap-1"
                                    aria-label={`Revoke ${sensor.name}`}
                                  >
                                    <Trash2 size={11} aria-hidden="true" />
                                    <span>REVOKE</span>
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>

          {/* Recent Runs Table */}
          <section className="space-y-3">
            <h2 id={runsTableCaptionId} className="text-sm font-medium mono uppercase tracking-wider text-soft">
              Recent Scan Runs
            </h2>
            {overview.recent_runs.length === 0 ? (
              <div className={`${CARD} p-6 text-center text-xs mono text-soft`}>
                No scan runs recorded yet. Run <code className="text-ink">cyphward-sensor scan</code> on an enrolled host or click <strong>Run Scan</strong> on an online daemon sensor.
              </div>
            ) : (
              <div className={`${CARD} overflow-hidden`}>
                <div
                  role="region"
                  tabIndex={0}
                  aria-labelledby={runsTableCaptionId}
                  className="overflow-x-auto w-full"
                >
                  <table className="table-stack w-full text-left text-xs mono sm:min-w-[780px]">
                    <caption className="sr-only">Recent internal network scan runs</caption>
                    <thead>
                      <tr className="border-b border-line bg-inset/40 text-soft text-[11px]">
                        <th scope="col" className="py-3 px-4 font-medium">Sensor / Mode</th>
                        <th scope="col" className="py-3 px-4 font-medium">Status</th>
                        <th scope="col" className="py-3 px-4 font-medium">Target Scope</th>
                        <th scope="col" className="py-3 px-4 font-medium">Discovered</th>
                        <th scope="col" className="py-3 px-4 font-medium">Findings</th>
                        <th scope="col" className="py-3 px-4 font-medium">Timestamp</th>
                        <th scope="col" className="py-3 px-4 font-medium text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line/60">
                      {overview.recent_runs.map(run => {
                        const chip = RUN_CHIP[run.status] || RUN_CHIP.queued;
                        const cidrs = run.effective_cidrs.length > 0 ? run.effective_cidrs : run.requested_cidrs;
                        const canCancel = isAdmin && !suspended && (run.status === 'queued' || run.status === 'running');
                        const runLabel = `${run.sensor_name || 'Sensor'} run from ${fmtTimeZone(run.completed_at || run.started_at || run.requested_at, zone)}`;
                        return (
                          <tr key={run.id} className="hover:bg-inset/30 transition-colors">
                            <td className="py-3 px-4 stack-title">
                              <div className="font-medium text-ink">{run.sensor_name || 'Sensor'}</div>
                              <div className="text-[11px] text-soft">
                                {run.trigger_mode === 'cli_oneshot' ? 'CLI one-shot' : 'Dashboard queued'}
                              </div>
                            </td>
                            <td data-label="Status" className="py-3 px-4">
                              <StatusChip level={chip.level}>{chip.label}</StatusChip>
                            </td>
                            <td data-label="Target Scope" className="py-3 px-4">
                              <div className="flex flex-wrap gap-1 max-w-[200px]">
                                {cidrs.slice(0, 3).map(c => (
                                  <span key={c} className="tag text-[10px]">{c}</span>
                                ))}
                                {cidrs.length > 3 && <span className="tag text-[10px]">+{cidrs.length - 3}</span>}
                                {cidrs.length === 0 && <span className="text-soft">—</span>}
                              </div>
                            </td>
                            <td data-label="Discovered" className="py-3 px-4 text-soft">
                              {run.hosts_discovered}/{run.hosts_targeted} hosts · {run.open_ports_count} ports
                            </td>
                            <td data-label="Findings" className="py-3 px-4">
                              <span className="text-bad font-medium">{run.findings_summary.critical}C</span>
                              {' · '}
                              <span className="text-warn font-medium">{run.findings_summary.high}H</span>
                              {' · '}
                              <span className="text-soft">{run.findings_summary.medium}M</span>
                              {run.truncated && (
                                <span className="ml-1.5 tag text-[9px] text-warn" title="Payload truncated at 1.8 MB / 1000 findings">
                                  TRUNCATED
                                </span>
                              )}
                            </td>
                            <td data-label="Timestamp" className="py-3 px-4 text-soft">
                              {fmtTimeZone(run.completed_at || run.started_at || run.requested_at, zone)}
                            </td>
                            <td data-label="Action" className="py-3 px-4">
                              <div className="flex items-center justify-end gap-1.5">
                                {canCancel && (
                                  <button
                                    type="button"
                                    disabled={busyRunId === run.id}
                                    onClick={() => handleCancelRun(run)}
                                    aria-label={`Cancel ${runLabel}`}
                                    className="btn-mini text-bad border-bad/30 hover:bg-bad/10 inline-flex items-center gap-1"
                                  >
                                    <XCircle size={11} aria-hidden="true" />
                                    <span>CANCEL</span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => openRunDetail(run.id)}
                                  aria-label={`Inspect ${runLabel}`}
                                  className="btn-mini"
                                >
                                  INSPECT
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>
        </div>
      )}

      {/* ── TAB 2: FINDINGS ────────────────────────────────────────────────── */}
      {tab === 'findings' && (
        <section
          id="ns-panel-findings"
          role="tabpanel"
          aria-labelledby="ns-tab-findings"
          tabIndex={0}
          className="space-y-4 focus:outline-none"
        >
          <h2 className="sr-only">Internal Network Findings</h2>
          <div className={`${CARD} p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3`}>
            <div>
              <label htmlFor={searchInputId} className={FIELD_LABEL}>Search</label>
              <div className="relative">
                <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-soft pointer-events-none" aria-hidden="true" />
                <input
                  id={searchInputId}
                  type="search"
                  maxLength={100}
                  value={fQueryInput}
                  onChange={e => setFQueryInput(e.target.value)}
                  placeholder="IP, hostname, check ID..."
                  className={`${FIELD_BOX} pl-8`}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
              </div>
            </div>

            <div>
              <label htmlFor="ns-filter-status" className={FIELD_LABEL}>Status</label>
              <select
                id="ns-filter-status"
                value={fStatus}
                onChange={e => setFStatus(e.target.value as NetworkFindingStatus | 'all')}
                className={FIELD_BOX}
              >
                <option value="open">Open</option>
                <option value="accepted">Accepted Risk</option>
                <option value="resolved">Resolved</option>
                <option value="all">All Statuses</option>
              </select>
            </div>

            <div>
              <label htmlFor="ns-filter-severity" className={FIELD_LABEL}>Severity</label>
              <select
                id="ns-filter-severity"
                value={fSeverity}
                onChange={e => setFSeverity(e.target.value as NetworkFindingSeverity | '')}
                className={FIELD_BOX}
              >
                <option value="">All Severities</option>
                <option value="critical">Critical</option>
                <option value="high">High</option>
                <option value="medium">Medium</option>
                <option value="low">Low</option>
                <option value="info">Info</option>
              </select>
            </div>

            <div>
              <label htmlFor="ns-filter-category" className={FIELD_LABEL}>Category</label>
              <select
                id="ns-filter-category"
                value={fCategory}
                onChange={e => setFCategory(e.target.value as NetworkFindingCategory | '')}
                className={FIELD_BOX}
              >
                <option value="">All Categories</option>
                <option value="active_directory">Active Directory</option>
                <option value="exposed_services">Exposed Services</option>
                <option value="remote_access">Remote Access</option>
                <option value="internal_tls">Internal TLS</option>
              </select>
            </div>

            <div>
              <label htmlFor="ns-filter-sensor" className={FIELD_LABEL}>Sensor</label>
              <select
                id="ns-filter-sensor"
                value={fSensorId}
                onChange={e => setFSensorId(e.target.value)}
                className={FIELD_BOX}
              >
                <option value="">All Sensors</option>
                {overview.sensors.map(s => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </div>
          </div>

          {findingsLoading && !findingsData ? (
            <div className={`${CARD} p-8 text-center text-xs mono text-soft`}>Loading internal findings…</div>
          ) : !findingsData || findingsData.findings.length === 0 ? (
            <EmptyPanel
              icon={<ShieldCheck size={22} />}
              title="No internal findings match these filters"
              help="Run a scan from any enrolled cyphward-sensor or relax the filters above."
            />
          ) : (
            <div className="space-y-3">
              <div className={`${CARD} overflow-hidden`}>
                <div
                  role="region"
                  tabIndex={0}
                  aria-labelledby={findingsTableCaptionId}
                  className="overflow-x-auto w-full"
                >
                  <table className="table-stack w-full text-left text-xs mono sm:min-w-[820px]">
                    <caption id={findingsTableCaptionId} className="sr-only">
                      Internal network security findings
                    </caption>
                    <thead>
                      <tr className="border-b border-line bg-inset/40 text-soft text-[11px]">
                        <th scope="col" className="py-3 px-4 font-medium">Severity</th>
                        <th scope="col" className="py-3 px-4 font-medium">Finding</th>
                        <th scope="col" className="py-3 px-4 font-medium">Target Host</th>
                        <th scope="col" className="py-3 px-4 font-medium">Category</th>
                        <th scope="col" className="py-3 px-4 font-medium">Status</th>
                        <th scope="col" className="py-3 px-4 font-medium">Last Seen</th>
                        <th scope="col" className="py-3 px-4 font-medium text-right">Details</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line/60">
                      {findingsData.findings.map(finding => {
                        const statusChip = FINDING_STATUS_CHIP[finding.status];
                        return (
                          <tr key={finding.id} className="hover:bg-inset/30 transition-colors">
                            <td data-label="Severity" className="py-3 px-4">
                              <StatusChip level={SEV_CHIP[finding.severity]}>
                                {finding.severity.toUpperCase()}
                              </StatusChip>
                            </td>
                            <td className="py-3 px-4 stack-title">
                              <div className="font-medium text-ink">{finding.title}</div>
                              <div className="text-[11px] text-soft mt-0.5">
                                {finding.check_id} · {finding.sensor_name || 'Sensor'}
                              </div>
                            </td>
                            <td data-label="Target Host" className="py-3 px-4">
                              <div className="text-ink">{finding.host_ip}:{finding.port}/{finding.protocol}</div>
                              {finding.hostname && (
                                <div className="text-[11px] text-soft">{finding.hostname}</div>
                              )}
                            </td>
                            <td data-label="Category" className="py-3 px-4">
                              <span className="tag text-[10px]">{CATEGORY_LABELS[finding.category]}</span>
                            </td>
                            <td data-label="Status" className="py-3 px-4">
                              <StatusChip level={statusChip.level}>{statusChip.label}</StatusChip>
                            </td>
                            <td data-label="Last Seen" className="py-3 px-4 text-soft">
                              {fmtTimeZone(finding.last_seen_at, zone)}
                            </td>
                            <td data-label="Details" className="py-3 px-4 text-right">
                              <button
                                type="button"
                                onClick={() => openFindingDetail(finding, null)}
                                aria-label={`Inspect ${finding.title} on ${finding.host_ip}:${finding.port}`}
                                className="btn-mini"
                              >
                                INSPECT
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-xs mono text-soft px-1">
                <span aria-live="polite">
                  Showing {findingsStart}–{findingsEnd} of {findingsTotal} finding{findingsTotal === 1 ? '' : 's'}
                </span>
                {findingsTotal > FINDINGS_PAGE_SIZE && (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={fOffset === 0 || findingsLoading}
                      onClick={() => setFOffset(prev => Math.max(0, prev - FINDINGS_PAGE_SIZE))}
                      className="btn-mini"
                    >
                      PREVIOUS
                    </button>
                    <button
                      type="button"
                      disabled={fOffset + FINDINGS_PAGE_SIZE >= findingsTotal || findingsLoading}
                      onClick={() => setFOffset(prev => prev + FINDINGS_PAGE_SIZE)}
                      className="btn-mini"
                    >
                      NEXT
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {/* ── TAB 3: CHECK CATALOG ───────────────────────────────────────────── */}
      {tab === 'catalog' && (
        <section
          id="ns-panel-catalog"
          role="tabpanel"
          aria-labelledby="ns-tab-catalog"
          tabIndex={0}
          className="space-y-4 focus:outline-none"
        >
          <h2 className="sr-only">Built-in Network Scanner Check Catalog</h2>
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

      {/* ── DRAWER 1: ADD SENSOR & ONE-TIME ENROLLMENT WIZARD ──────────────── */}
      <Drawer
        open={addOpen}
        onClose={closeAddDrawer}
        eyebrow="NETWORK SCANNER"
        title={createdEnrollment ? 'Enroll Your Network Sensor' : 'Add Network Sensor'}
        icon={<KeyRound size={16} />}
        size="lg"
        clearOnClose
      >
        {!createdEnrollment ? (
          <form onSubmit={handleCreateSensor} className="space-y-5">
            <p className="text-sm text-soft leading-relaxed">
              Give this sensor a clear location or environment name (for example, <em>Lagos HQ LAN</em> or <em>Core Server VLAN</em>). Cyphward will mint a single-use, 15-minute enrollment token that you run on your internal machine.
            </p>

            <div>
              <label htmlFor={sensorNameId} className={FIELD_LABEL}>
                Sensor name <span aria-hidden="true">*</span>
              </label>
              <input
                id={sensorNameId}
                name="sensor_name"
                type="text"
                required
                minLength={2}
                maxLength={100}
                value={newSensorName}
                onChange={e => {
                  setNewSensorName(e.target.value);
                  if (createErr) setCreateErr(null);
                }}
                placeholder="e.g. Lagos HQ Office LAN"
                className={FIELD_BOX}
                aria-invalid={createErr ? 'true' : undefined}
                aria-describedby={createErr ? `${sensorNameId}-err` : `${sensorNameId}-help`}
              />
              <p id={`${sensorNameId}-help`} className="text-[11px] mono text-soft mt-1.5">
                2–100 characters. You will configure allowed RFC1918 CIDRs locally on the sensor host.
              </p>
              {createErr && (
                <p id={`${sensorNameId}-err`} role="alert" className="text-xs text-bad mt-1.5">
                  {createErr}
                </p>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-line">
              <button type="button" onClick={closeAddDrawer} className="btn btn-ghost">
                CANCEL
              </button>
              <button type="submit" disabled={creatingSensor} className="btn btn-solid">
                {creatingSensor ? 'MINTING TOKEN…' : 'GENERATE ENROLLMENT TOKEN'}
              </button>
            </div>
          </form>
        ) : (
          <div className="space-y-5">
            <div className="rounded-md border border-warn/40 bg-warn/10 p-3.5 flex items-start gap-2.5 text-xs">
              <AlertTriangle size={16} className="text-warn shrink-0 mt-0.5" aria-hidden="true" />
              <div className="space-y-1">
                <p className="font-medium text-ink">Copy this enrollment command now — shown once only</p>
                <p className="text-soft">
                  Closing this drawer hides the token from the UI permanently (it cannot be viewed again). The token itself remains valid until used once, until <strong>{fmtTimeZone(createdEnrollment.enrollment_expires_at, zone)}</strong>, or until you click <strong>Revoke</strong> on this pending sensor.
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <span id={osGroupLabelId} className={FIELD_LABEL}>Target Host OS</span>
                <div role="group" aria-labelledby={osGroupLabelId} className="flex items-center gap-2 mt-1">
                  <button
                    type="button"
                    onClick={() => setEnrollPlatform('linux')}
                    aria-pressed={enrollPlatform === 'linux'}
                    className={`btn-mini flex-1 justify-center ${enrollPlatform === 'linux' ? 'border-accent text-ink bg-accent/10' : ''}`}
                  >
                    LINUX (BASH)
                  </button>
                  <button
                    type="button"
                    onClick={() => setEnrollPlatform('windows')}
                    aria-pressed={enrollPlatform === 'windows'}
                    className={`btn-mini flex-1 justify-center ${enrollPlatform === 'windows' ? 'border-accent text-ink bg-accent/10' : ''}`}
                  >
                    WINDOWS (POWERSHELL)
                  </button>
                </div>
              </div>

              <div>
                <span id={modeGroupLabelId} className={FIELD_LABEL}>Deployment Mode</span>
                <div role="group" aria-labelledby={modeGroupLabelId} className="flex items-center gap-2 mt-1">
                  <button
                    type="button"
                    onClick={() => setEnrollMode('oneshot')}
                    aria-pressed={enrollMode === 'oneshot'}
                    className={`btn-mini flex-1 justify-center ${enrollMode === 'oneshot' ? 'border-accent text-ink bg-accent/10' : ''}`}
                  >
                    CLI ONE-SHOT
                  </button>
                  <button
                    type="button"
                    onClick={() => setEnrollMode('service')}
                    aria-pressed={enrollMode === 'service'}
                    className={`btn-mini flex-1 justify-center ${enrollMode === 'service' ? 'border-accent text-ink bg-accent/10' : ''}`}
                  >
                    BACKGROUND SERVICE
                  </button>
                </div>
              </div>
            </div>

            <div>
              <label htmlFor={cidrPreviewId} className={FIELD_LABEL}>
                Initial Private CIDR
              </label>
              <input
                id={cidrPreviewId}
                type="text"
                value={cidrPreview}
                onChange={e => setCidrPreview(e.target.value)}
                className={`${FIELD_BOX} mono text-xs`}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                aria-invalid={!cidrPreviewValid ? 'true' : undefined}
                aria-describedby={!cidrPreviewValid ? `${cidrPreviewId}-warn` : undefined}
              />
              {!cidrPreviewValid && (
                <p id={`${cidrPreviewId}-warn`} aria-live="polite" className="text-[11px] text-warn mt-1">
                  Using 192.168.1.0/24 in the snippet below until a valid CIDR is entered.
                </p>
              )}
            </div>

            {enrollSnippets && (
              <>
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="eyebrow flex items-center gap-1.5">
                      <Terminal size={12} aria-hidden="true" />
                      STEP 1 · ENROLL SENSOR (USES ENVIRONMENT VARIABLE)
                    </span>
                    <CopyButton
                      text={enrollSnippets.enrollCmd}
                      label="Copy step 1"
                      onCopied={() => toast('Enrollment command copied to clipboard.')}
                    />
                  </div>
                  <pre className="p-3.5 rounded-md border border-line bg-inset text-[11px] mono overflow-x-auto whitespace-pre leading-relaxed text-ink">
                    {enrollSnippets.enrollCmd}
                  </pre>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="eyebrow flex items-center gap-1.5">
                      <Play size={12} aria-hidden="true" />
                      STEP 2 · {enrollMode === 'service' ? 'INSTALL BACKGROUND SERVICE' : 'RUN YOUR FIRST SCAN'}
                    </span>
                    <CopyButton
                      text={enrollSnippets.runCmd}
                      label="Copy step 2"
                      onCopied={() => toast('Run command copied to clipboard.')}
                    />
                  </div>
                  <pre className="p-3.5 rounded-md border border-line bg-inset text-[11px] mono overflow-x-auto whitespace-pre leading-relaxed text-ink">
                    {enrollSnippets.runCmd}
                  </pre>
                </div>
              </>
            )}

            <div className="rounded-md border border-line bg-inset/40 p-3 text-xs text-soft space-y-1">
              <p className="font-medium text-ink">Need the binary first?</p>
              <div className="flex flex-wrap gap-3 pt-1">
                {overview.downloads.binaries.map(b => (
                  <a
                    key={b.id}
                    href={b.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-accent underline inline-flex items-center gap-1"
                  >
                    <span>{b.label}</span>
                    <ExternalLink size={11} aria-hidden="true" />
                  </a>
                ))}
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-line">
              <button type="button" onClick={closeAddDrawer} className="btn btn-solid">
                DONE (HIDE TOKEN)
              </button>
            </div>
          </div>
        )}
      </Drawer>

      {/* ── DRAWER 2: QUEUE SCAN RUN ───────────────────────────────────────── */}
      <Drawer
        open={queueTarget !== null}
        onClose={() => setQueueTarget(null)}
        eyebrow="RUN SCAN"
        title={queueTarget ? `Queue Scan — ${queueTarget.name}` : 'Queue Scan'}
        icon={<Play size={16} />}
      >
        <form onSubmit={handleQueueRun} className="space-y-4">
          <p className="text-xs text-soft leading-relaxed">
            Your daemon sensor claims this job over outbound HTTPS and intersects it with its local <code className="mono">sensor-config.yaml</code> scope. Cloud requests can narrow scope, never expand it.
          </p>

          <div>
            <label htmlFor={queueCidrsId} className={FIELD_LABEL}>Target Private CIDRs (optional)</label>
            <input
              id={queueCidrsId}
              type="text"
              value={queueCidrsText}
              onChange={e => {
                setQueueCidrsText(e.target.value);
                if (queueErr) setQueueErr(null);
              }}
              placeholder="192.168.1.0/24, 10.0.20.0/24"
              className={`${FIELD_BOX} mono text-xs`}
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              aria-invalid={queueErr ? 'true' : undefined}
              aria-describedby={queueErr ? `${queueCidrsId}-help ${queueErrId}` : `${queueCidrsId}-help`}
            />
            <p id={`${queueCidrsId}-help`} className="text-[11px] mono text-soft mt-1">
              Leave as default to scan all CIDRs reported by the sensor.
            </p>
          </div>

          <div>
            <label htmlFor={queuePortsId} className={FIELD_LABEL}>Custom TCP Ports (optional)</label>
            <input
              id={queuePortsId}
              type="text"
              value={queuePortsText}
              onChange={e => {
                setQueuePortsText(e.target.value);
                if (queueErr) setQueueErr(null);
              }}
              placeholder="Leave blank for all 35 default TCP ports (e.g. 445, 389, 6379)"
              className={`${FIELD_BOX} mono text-xs`}
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              aria-invalid={queueErr ? 'true' : undefined}
              aria-describedby={queueErr ? queueErrId : undefined}
            />
          </div>

          {queueErr && (
            <p id={queueErrId} role="alert" className="text-xs text-bad">{queueErr}</p>
          )}

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-line">
            <button type="button" onClick={() => setQueueTarget(null)} className="btn btn-ghost">
              CANCEL
            </button>
            <button type="submit" disabled={queueing} className="btn btn-solid">
              {queueing ? 'QUEUING…' : 'QUEUE SCAN'}
            </button>
          </div>
        </form>
      </Drawer>

      {/* ── DRAWER 3: RENAME SENSOR ────────────────────────────────────────── */}
      <Drawer
        open={renameTarget !== null}
        onClose={() => setRenameTarget(null)}
        eyebrow="SENSOR SETTINGS"
        title="Rename Sensor"
        icon={<Pencil size={16} />}
      >
        <form onSubmit={handleRenameSubmit} className="space-y-4">
          <div>
            <label htmlFor={renameInputId} className={FIELD_LABEL}>Sensor Name</label>
            <input
              id={renameInputId}
              type="text"
              required
              minLength={2}
              maxLength={100}
              value={renameValue}
              onChange={e => setRenameValue(e.target.value)}
              className={FIELD_BOX}
            />
          </div>
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-line">
            <button type="button" onClick={() => setRenameTarget(null)} className="btn btn-ghost">
              CANCEL
            </button>
            <button type="submit" disabled={renaming} className="btn btn-solid">
              {renaming ? 'SAVING…' : 'SAVE NAME'}
            </button>
          </div>
        </form>
      </Drawer>

      {/* ── DRAWER 4: RUN DETAIL INSPECTOR ─────────────────────────────────── */}
      <Drawer
        open={runDrawerId !== null}
        onClose={() => {
          setRunDrawerId(null);
          setRunDetail(null);
        }}
        eyebrow="SCAN RUN DETAIL"
        title={runDetail ? `${runDetail.run.sensor_name || 'Sensor'} · ${RUN_CHIP[runDetail.run.status].label}` : 'Loading run…'}
        icon={<Server size={16} />}
        size="xl"
      >
        {runDetailLoading || !runDetail ? (
          <p className="text-xs mono text-soft">Loading run inventory and findings…</p>
        ) : (
          <div className="space-y-5">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs mono">
              <div className="p-3 rounded-md border border-line bg-inset/40">
                <p className="text-soft text-[10px]">STATUS</p>
                <div className="mt-1">
                  <StatusChip level={RUN_CHIP[runDetail.run.status].level}>
                    {RUN_CHIP[runDetail.run.status].label}
                  </StatusChip>
                </div>
              </div>
              <div className="p-3 rounded-md border border-line bg-inset/40">
                <p className="text-soft text-[10px]">HOSTS</p>
                <p className="mt-1 text-ink font-medium">
                  {runDetail.run.hosts_discovered} / {runDetail.run.hosts_targeted}
                </p>
              </div>
              <div className="p-3 rounded-md border border-line bg-inset/40">
                <p className="text-soft text-[10px]">OPEN PORTS</p>
                <p className="mt-1 text-ink font-medium">{runDetail.run.open_ports_count}</p>
              </div>
              <div className="p-3 rounded-md border border-line bg-inset/40">
                <p className="text-soft text-[10px]">FINDINGS</p>
                <p className="mt-1 text-ink font-medium">{runDetail.run.findings_summary.total}</p>
              </div>
            </div>

            {runDetail.run.error_message && (
              <div className="p-3 rounded-md border border-bad/40 bg-bad/10 text-xs text-bad">
                <strong>Error:</strong> {runDetail.run.error_message}
              </div>
            )}

            {runDetail.run.truncated && (
              <div className="p-3 rounded-md border border-warn/40 bg-warn/10 text-xs text-soft">
                <strong className="text-warn">Report truncated:</strong> {runDetail.run.total_findings_before_truncation} total findings exceeded the per-run payload limit; highest-severity findings were preserved and automatic finding resolution was safely skipped for this run.
              </div>
            )}

            <div className="text-xs mono space-y-1.5">
              <p className="text-soft">
                Effective CIDRs:{' '}
                <span className="text-ink">
                  {(runDetail.run.effective_cidrs.length > 0 ? runDetail.run.effective_cidrs : runDetail.run.requested_cidrs).join(', ') || '—'}
                </span>
              </p>
              {runDetail.run.effective_ports.length > 0 && (
                <p className="text-soft">
                  Probed Ports ({runDetail.run.effective_ports.length}):{' '}
                  <span className="text-ink">{runDetail.run.effective_ports.join(', ')}</span>
                </p>
              )}
              <p className="text-soft">
                Completed:{' '}
                <span className="text-ink">{fmtTimeZone(runDetail.run.completed_at, zone)}</span>
              </p>
            </div>

            <div className="space-y-2">
              <h3 className="eyebrow">FINDINGS OBSERVED IN THIS RUN ({runDetail.findings.length})</h3>
              {runDetail.findings.length === 0 ? (
                <p className="text-xs mono text-soft">No findings currently reference this run as their latest observation.</p>
              ) : (
                <div className="space-y-2">
                  {runDetail.findings.map(f => {
                    const stChip = FINDING_STATUS_CHIP[f.status];
                    return (
                      <div key={f.id} className="p-3 rounded-md border border-line bg-inset/40 flex flex-wrap items-center justify-between gap-2">
                        <div className="space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <StatusChip level={SEV_CHIP[f.severity]}>{f.severity.toUpperCase()}</StatusChip>
                            <StatusChip level={stChip.level}>{stChip.label}</StatusChip>
                            <span className="text-xs font-medium text-ink">{f.title}</span>
                          </div>
                          <p className="text-[11px] mono text-soft">
                            {f.check_id} · {f.host_ip}:{f.port}/{f.protocol} {f.hostname ? `(${f.hostname})` : ''}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => openFindingDetail(f, runDetail.run.id)}
                          aria-label={`Inspect ${f.title} on ${f.host_ip}:${f.port}`}
                          className="btn-mini"
                        >
                          DETAILS
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {runDetail.run.hosts && runDetail.run.hosts.length > 0 && (
              <div className="space-y-2">
                <h3 className="eyebrow">DISCOVERED HOSTS ({runDetail.run.hosts.length})</h3>
                <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                  {runDetail.run.hosts.map(host => (
                    <div key={host.ip} className="p-3 rounded-md border border-line bg-inset/30 text-xs mono space-y-1.5">
                      <div className="font-medium text-ink">
                        {host.ip} {host.hostname && <span className="text-soft font-normal">({host.hostname})</span>}
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {host.open_ports.map(p => (
                          <span key={`${host.ip}-${p.protocol}-${p.port}`} className="tag text-[10px]">
                            {p.port}/{p.service || p.protocol}
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </Drawer>

      {/* ── DRAWER 5: FINDING DETAIL & ACCEPT RISK WORKFLOW ────────────────── */}
      <Drawer
        open={activeFinding !== null}
        onClose={closeFindingDetail}
        eyebrow={activeFinding ? `${activeFinding.check_id} · ${CATEGORY_LABELS[activeFinding.category]}` : 'FINDING'}
        title={activeFinding?.title || 'Finding Detail'}
        icon={<ShieldAlert size={16} />}
        size="lg"
      >
        {activeFinding && (
          <div className="space-y-5">
            {returnToRunId && (
              <button
                type="button"
                onClick={() => openRunDetail(returnToRunId)}
                className="btn-mini inline-flex items-center gap-1.5"
              >
                <ArrowLeft size={12} aria-hidden="true" />
                <span>BACK TO RUN DETAIL</span>
              </button>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <StatusChip level={SEV_CHIP[activeFinding.severity]}>
                {activeFinding.severity.toUpperCase()}
              </StatusChip>
              <StatusChip level={FINDING_STATUS_CHIP[activeFinding.status].level}>
                {FINDING_STATUS_CHIP[activeFinding.status].label}
              </StatusChip>
              <span className="tag text-[11px]">
                {activeFinding.host_ip}:{activeFinding.port}/{activeFinding.protocol}
              </span>
              {activeFinding.hostname && <span className="tag text-[11px]">{activeFinding.hostname}</span>}
            </div>

            <div className="space-y-1.5">
              <h3 className="eyebrow">WHAT WAS OBSERVED</h3>
              <p className="text-sm text-ink leading-relaxed">{activeFinding.description}</p>
            </div>

            <div className="space-y-1.5">
              <h3 className="eyebrow">REMEDIATION</h3>
              <p className="text-sm text-soft leading-relaxed">{activeFinding.remediation}</p>
            </div>

            <div className="space-y-1.5">
              <h3 className="eyebrow">PROTOCOL EVIDENCE</h3>
              <pre className="p-3 rounded-md border border-line bg-inset text-[11px] mono overflow-x-auto whitespace-pre-wrap break-all">
                {JSON.stringify(activeFinding.evidence, null, 2)}
              </pre>
            </div>

            <div className="text-[11px] mono text-soft grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2 border-t border-line">
              <div>First seen: {fmtTimeZone(activeFinding.first_seen_at, zone)}</div>
              <div>Last seen: {fmtTimeZone(activeFinding.last_seen_at, zone)}</div>
              {activeFinding.resolved_at && <div>Resolved: {fmtTimeZone(activeFinding.resolved_at, zone)}</div>}
              {activeFinding.accepted_at && <div>Accepted: {fmtTimeZone(activeFinding.accepted_at, zone)}</div>}
            </div>

            {activeFinding.accepted_note && (
              <div className="p-3 rounded-md border border-warn/30 bg-warn/10 text-xs">
                <strong className="text-ink">Accepted Risk Note:</strong>{' '}
                <span className="text-soft">{activeFinding.accepted_note}</span>
              </div>
            )}

            {isAdmin && !suspended && (
              <div className="space-y-3 pt-3 border-t border-line">
                <h3 className="eyebrow">MANAGE FINDING</h3>
                <div>
                  <label htmlFor={acceptNoteId} className={FIELD_LABEL}>
                    Risk acceptance note (optional)
                  </label>
                  <textarea
                    id={acceptNoteId}
                    rows={2}
                    maxLength={500}
                    value={acceptNote}
                    onChange={e => setAcceptNote(e.target.value)}
                    placeholder="Document compensating controls or target fix date..."
                    className={FIELD_BOX}
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {activeFinding.status !== 'accepted' && (
                    <button
                      type="button"
                      disabled={updatingFinding}
                      onClick={() => handleFindingStatus('accepted')}
                      className="btn btn-ghost text-xs"
                    >
                      ACCEPT RISK
                    </button>
                  )}
                  {activeFinding.status !== 'resolved' && (
                    <button
                      type="button"
                      disabled={updatingFinding}
                      onClick={() => handleFindingStatus('resolved')}
                      className="btn btn-ghost text-xs"
                    >
                      MARK RESOLVED
                    </button>
                  )}
                  {activeFinding.status !== 'open' && (
                    <button
                      type="button"
                      disabled={updatingFinding}
                      onClick={() => handleFindingStatus('open')}
                      className="btn btn-solid text-xs"
                    >
                      REOPEN FINDING
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </Drawer>
    </div>
  );
}
