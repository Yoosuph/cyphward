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
import { PageHead } from '../../components/ui';
import { EmptyPanel, ErrorPanel, humanError } from '../../components/ui/StatePanels';
import { InternalSecuritySkeleton } from '../../components/skeletons/RouteSkeleton';
import Drawer from '../../components/Drawer';
import StatusChip, { type ChipLevel } from '../../components/StatusChip';
import { useConfirm } from '../../components/ConfirmDialog';
import { useToast } from '../../components/Toast';
import { useAuth } from '../../lib/auth';
import { useOrgZone } from '../../lib/orgZone';
import { useOrgSuspended } from '../../lib/useOrgSuspended';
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
} from '../../lib/api';
import {
  FIELD_BOX,
  FIELD_LABEL,
  GrowthGate,
  ReadOnlyNote,
  fmtTimeZone,
  isGrowthGate,
} from '../compliance/shared';

/**
 * Internal Security (/internal-security): Customer-controlled internal LAN & Active Directory sensor.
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

type InstallMethod = 'unix' | 'windows' | 'homebrew' | 'manual';

const INSTALL_METHOD_LABELS: { id: InstallMethod; label: string }[] = [
  { id: 'unix', label: 'LINUX / MACOS (CURL)' },
  { id: 'windows', label: 'WINDOWS (POWERSHELL)' },
  { id: 'homebrew', label: 'HOMEBREW (BREW)' },
  { id: 'manual', label: 'MANUAL BINARY' },
];

function detectDefaultInstallMethod(): InstallMethod {
  if (typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent || '')) {
    return 'windows';
  }
  return 'unix';
}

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

const PROGRESS_PHASE_LABELS: Record<string, string> = {
  discovering_hosts: 'Discovering live hosts',
  probing_ports: 'Probing open ports',
  running_checks: 'Running security checks',
  uploading: 'Uploading results',
  completed: 'Completed',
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
  'Single static Go binary for Linux (amd64/arm64), macOS (Apple Silicon/Intel), and Windows (.exe) — one-line SHA-256 verified install, zero dependencies, zero inbound firewall ports.',
  'Customer-owned local scope file (sensor-config.yaml) hard-enforces RFC1918 CIDRs, exclusions, and rate limits; cloud sessions cannot expand scope.',
  '12 pure-Go, zero-lockout exposure checks: SMBv1, SMB Signing, Anonymous/Cleartext LDAP, Telnet/WinRM/VNC/RDP-NLA, unauthenticated Redis/Docker/MongoDB/Elasticsearch/Memcached/FTP, internal admin panels, and weak internal TLS.',
  'Supports both on-demand one-shot CLI scans (with live terminal progress) and background daemon/service operation (systemd / Windows Service).',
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
  method: InstallMethod,
  mode: 'auto' | 'oneshot',
  apiUrl: string,
  token: string,
  cidr: string,
  installers?: NetworkScannerOverview['downloads']['installers'],
): { quickCmd: string | null; installCmd: string | null; enrollCmd: string; runCmd: string } {
  const trimmedCidr = cidr.trim();
  const hasExplicitCidr = trimmedCidr.length > 0 && SAFE_CIDR_RE.test(trimmedCidr);
  const unixCidrFlag = hasExplicitCidr ? ` --allow-cidr ${shellSingleQuote(trimmedCidr)}` : '';
  const unixEnrollCidrFlag = hasExplicitCidr ? ` --allow-cidr ${shellSingleQuote(trimmedCidr)}` : ' --auto-cidr';
  const psCidrFlag = hasExplicitCidr ? ` --allow-cidr ${psSingleQuote(trimmedCidr)}` : '';
  const psEnrollCidrFlag = hasExplicitCidr ? ` --allow-cidr ${psSingleQuote(trimmedCidr)}` : ' --auto-cidr';

  const unixCmd = installers?.unix_cmd || 'curl -fsSL https://cyphward.com/install-sensor.sh | sh';
  const unixServiceCmd = installers?.unix_service_cmd || 'curl -fsSL https://cyphward.com/install-sensor.sh | sudo sh';
  const windowsCmd = installers?.windows_cmd || 'irm https://cyphward.com/install-sensor.ps1 | iex';
  const brewCmd = installers?.homebrew_cmd || 'brew install Yoosuph/tap/cyphward-sensor';

  if (method === 'windows') {
    if (mode === 'auto') {
      const strictWindowsCmd = windowsCmd.replace(/^irm /, 'irm -ErrorAction Stop ').replace(/; irm /, '; irm -ErrorAction Stop ');
      const quickCmd = [
        `# Run in an elevated (Administrator) PowerShell — installs, auto-detects LAN, enrolls & starts Windows Service:`,
        `$env:CYPHWARD_ENROLL_TOKEN = ${psSingleQuote(token)}`,
        `try {`,
        `  ${strictWindowsCmd}`,
        `  cyphward-sensor setup --replace --api ${psSingleQuote(apiUrl)}${psCidrFlag}`,
        `} finally {`,
        `  Remove-Item Env:CYPHWARD_ENROLL_TOKEN -ErrorAction SilentlyContinue`,
        `}`,
      ].join('\n');
      return {
        quickCmd,
        installCmd: windowsCmd,
        enrollCmd: quickCmd,
        runCmd: `Get-Service CyphwardNetworkSensor`,
      };
    }
    return {
      quickCmd: null,
      installCmd: windowsCmd,
      enrollCmd: [
        `$env:CYPHWARD_ENROLL_TOKEN = ${psSingleQuote(token)}`,
        `try { cyphward-sensor enroll --api ${psSingleQuote(apiUrl)}${psEnrollCidrFlag} } finally { Remove-Item Env:CYPHWARD_ENROLL_TOKEN -ErrorAction SilentlyContinue }`,
      ].join('\n'),
      runCmd: `cyphward-sensor scan`,
    };
  }

  if (method === 'homebrew') {
    if (mode === 'auto') {
      const quickCmd = [
        `export CYPHWARD_ENROLL_TOKEN=${shellSingleQuote(token)}`,
        `if ${brewCmd}; then`,
        `  cyphward-sensor setup --api ${shellSingleQuote(apiUrl)}${unixCidrFlag}`,
        `fi`,
        `unset CYPHWARD_ENROLL_TOKEN`,
      ].join('\n');
      return {
        quickCmd,
        installCmd: brewCmd,
        enrollCmd: quickCmd,
        runCmd: [
          `# Start daemon on macOS / non-systemd Linux so this sensor stays Online for dashboard scans:`,
          `cyphward-sensor daemon`,
        ].join('\n'),
      };
    }
    return {
      quickCmd: null,
      installCmd: brewCmd,
      enrollCmd: [
        `export CYPHWARD_ENROLL_TOKEN=${shellSingleQuote(token)}`,
        `cyphward-sensor enroll --api ${shellSingleQuote(apiUrl)}${unixEnrollCidrFlag}`,
        `unset CYPHWARD_ENROLL_TOKEN`,
      ].join('\n'),
      runCmd: `cyphward-sensor scan`,
    };
  }

  if (method === 'unix') {
    if (mode === 'auto') {
      const quickCmd = [
        `# Installs/upgrades the binary (SHA-256 verified), auto-detects your LAN, enrolls & starts the systemd service on Linux.`,
        `# If this machine already has a sensor, --replace backs up its files and retires the old sensor.`,
        `export CYPHWARD_ENROLL_TOKEN=${shellSingleQuote(token)}`,
        `if ${unixServiceCmd}; then`,
        `  if [ "$(uname -s)" = "Linux" ] && [ -d /run/systemd/system ]; then`,
        `    printf '%s\\n' "$CYPHWARD_ENROLL_TOKEN" | sudo /usr/local/bin/cyphward-sensor setup --replace --token-stdin --api ${shellSingleQuote(apiUrl)}${unixCidrFlag}`,
        `  else`,
        `    printf '%s\\n' "$CYPHWARD_ENROLL_TOKEN" | /usr/local/bin/cyphward-sensor setup --replace --token-stdin --api ${shellSingleQuote(apiUrl)}${unixCidrFlag}`,
        `  fi`,
        `fi`,
        `unset CYPHWARD_ENROLL_TOKEN`,
      ].join('\n');
      return {
        quickCmd,
        installCmd: unixServiceCmd,
        enrollCmd: quickCmd,
        runCmd: [
          `# On Linux with systemd the service is already started & Online. Check status anytime:`,
          `sudo systemctl status cyphward-sensor --no-pager`,
          `# On macOS (no systemd), start the listener to stay Online:`,
          `# cyphward-sensor daemon`,
        ].join('\n'),
      };
    }
    return {
      quickCmd: null,
      installCmd: unixCmd,
      enrollCmd: [
        `export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"`,
        `export CYPHWARD_ENROLL_TOKEN=${shellSingleQuote(token)}`,
        `cyphward-sensor enroll --api ${shellSingleQuote(apiUrl)}${unixEnrollCidrFlag}`,
        `unset CYPHWARD_ENROLL_TOKEN`,
      ].join('\n'),
      runCmd: `export PATH="$HOME/.local/bin:/usr/local/bin:$PATH" && cyphward-sensor scan`,
    };
  }

  // Manual binary fallback (air-gapped or strict corporate policies that prohibit curl | sh).
  if (mode === 'auto') {
    return {
      quickCmd: null,
      installCmd: null,
      enrollCmd: [
        `# After downloading & verifying SHA256SUMS.txt (replace filename for arm64/macOS/Windows):`,
        `# macOS browser downloads: run 'xattr -d com.apple.quarantine ./cyphward-sensor-darwin-*' first`,
        `sudo install -m 0755 -o root -g root ./cyphward-sensor-linux-amd64 /usr/local/bin/cyphward-sensor`,
        `export CYPHWARD_ENROLL_TOKEN=${shellSingleQuote(token)}`,
        `printf '%s\\n' "$CYPHWARD_ENROLL_TOKEN" | sudo /usr/local/bin/cyphward-sensor setup --replace --token-stdin --api ${shellSingleQuote(apiUrl)}${unixCidrFlag}`,
        `unset CYPHWARD_ENROLL_TOKEN`,
      ].join('\n'),
      runCmd: `sudo systemctl status cyphward-sensor --no-pager`,
    };
  }

  return {
    quickCmd: null,
    installCmd: null,
    enrollCmd: [
      `# Run from the folder containing your SHA-256 verified binary (adjust filename for arm64/macOS/Windows):`,
      `# macOS browser downloads: run 'xattr -d com.apple.quarantine ./cyphward-sensor-darwin-*' first`,
      `chmod +x ./cyphward-sensor-linux-amd64`,
      `export CYPHWARD_ENROLL_TOKEN=${shellSingleQuote(token)}`,
      `./cyphward-sensor-linux-amd64 enroll --api ${shellSingleQuote(apiUrl)}${unixEnrollCidrFlag}`,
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

export default function InternalSecurity() {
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
  const [installTab, setInstallTab] = useState<InstallMethod>(detectDefaultInstallMethod);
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
  const [enrollMethod, setEnrollMethod] = useState<InstallMethod>(detectDefaultInstallMethod);
  const [enrollMode, setEnrollMode] = useState<'auto' | 'oneshot'>('auto');
  const [cidrPreview, setCidrPreview] = useState('');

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
  const overviewInFlightRef = useRef(false);
  const findingsSeqRef = useRef(0);
  const runSeqRef = useRef(0);
  const runInFlightRef = useRef(false);
  const runDetailStatusRef = useRef<NetworkRunStatus | null>(null);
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

  const loadOverview = useCallback(async (silent = false, notifyOnSilentFailure = false, backgroundPoll = false) => {
    if (backgroundPoll && overviewInFlightRef.current) return;
    const seq = ++overviewSeqRef.current;
    overviewInFlightRef.current = true;
    if (!silent) setLoading(true);
    else if (!backgroundPoll) setRefreshing(true);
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
        toast(humanError(err, 'Could not refresh Internal Security data.'));
      }
    } finally {
      if (seq === overviewSeqRef.current) {
        overviewInFlightRef.current = false;
        setLoading(false);
        if (!backgroundPoll) setRefreshing(false);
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
    if (silent && runInFlightRef.current) return;
    const seq = ++runSeqRef.current;
    runInFlightRef.current = true;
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
      if (seq === runSeqRef.current) {
        runInFlightRef.current = false;
        if (!silent) setRunDetailLoading(false);
      }
    }
  }, [toast]);

  useEffect(() => {
    runDetailStatusRef.current = runDetail?.run.status ?? null;
  }, [runDetail]);

  const hasOverview = overview !== null;
  const totalRunsCount = overview?.summary.total_runs ?? 0;

  useEffect(() => {
    void loadOverview(false);
  }, [loadOverview]);

  useEffect(() => {
    if (tab === 'findings' && hasOverview) {
      void loadFindings();
    }
  }, [tab, hasOverview, totalRunsCount, loadFindings]);

  // Clear one-time enrollment secret on unmount.
  useEffect(() => {
    return () => {
      setCreatedEnrollment(null);
    };
  }, []);

  // Live auto-polling: 3s while a scan is running (real-time progress bar & event log), 10s while
  // scans are only queued (a queued run for an offline sensor can wait a long time), 5s while the
  // enrollment wizard waits for a new sensor, or 30s on the Sensors tab.
  const waitingForEnrollment = addOpen && createdEnrollment !== null;
  const runStatuses = useMemo(() => {
    const statuses = overview ? overview.recent_runs.map(r => r.status) : [];
    if (runDetail !== null) statuses.push(runDetail.run.status);
    return statuses;
  }, [overview, runDetail]);
  const hasRunningRun = runStatuses.includes('running');
  const hasQueuedRun = runStatuses.includes('queued');

  const pollIntervalMs = hasRunningRun
    ? 3000
    : hasQueuedRun
      ? 10000
        : waitingForEnrollment
          ? 5000
          : tab === 'sensors' && (overview?.sensors.length ?? 0) > 0
            ? 30000
            : 0;

  useEffect(() => {
    if (pollIntervalMs <= 0) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadOverview(true, false, true);
        if (runDrawerId && (runDetailStatusRef.current === 'queued' || runDetailStatusRef.current === 'running')) {
          void fetchRunDetail(runDrawerId, true);
        }
      }
    }, pollIntervalMs);
    return () => window.clearInterval(id);
  }, [pollIntervalMs, loadOverview, runDrawerId, fetchRunDetail]);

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
      const queued = await queueNetworkScanRun(queueTarget.id, {
        ...(cidrs.length > 0 ? { requested_cidrs: cidrs } : {}),
        ...(ports.length > 0 ? { ports } : {}),
      });
      toast(`Queued scan for "${queueTarget.name}". Watching live progress…`);
      setQueueTarget(null);
      void loadOverview(true, false, true);
      if (queued?.run?.id) {
        openRunDetail(queued.run.id);
      }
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
  if (loading) return <InternalSecuritySkeleton />;

  if (disabledFlag) {
    return (
      <div className="space-y-6 max-w-7xl mx-auto pb-12">
        <PageHead
          title="Internal Security"
          note="Customer-controlled internal LAN & Active Directory sensor."
        />
        <div className={`${CARD} p-6 space-y-2`}>
          <p className="eyebrow">NOT ENABLED</p>
          <p className="text-sm text-soft">
            Internal Security is currently disabled in this environment. Contact your workspace administrator or Cyphward support if you expect it to be available.
          </p>
        </div>
      </div>
    );
  }

  if (loadErr && isGrowthGate(loadErr)) {
    return (
      <div className="space-y-6 max-w-7xl mx-auto pb-12">
        <PageHead
          title="Internal Security"
          note="Customer-controlled internal LAN & Active Directory sensor — runs inside your private network with zero inbound firewall ports."
        />
        <GrowthGate what="Internal Security (internal network & Active Directory sensor)" plan="Scale" />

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
          title="Internal Security"
          note="Customer-controlled internal LAN & Active Directory sensor."
        />
        <ErrorPanel
          title="We could not load Internal Security"
          message={humanError(loadErr, 'The Internal Security service did not respond.')}
          onRetry={() => loadOverview(false)}
        />
      </div>
    );
  }

  const atSensorCap = overview.active_sensor_count >= overview.max_sensors;
  const cidrPreviewTrimmed = cidrPreview.trim();
  const cidrPreviewValid = cidrPreviewTrimmed.length === 0 || SAFE_CIDR_RE.test(cidrPreviewTrimmed);
  const enrollSnippets = createdEnrollment
    ? buildEnrollSnippets(
        enrollMethod,
        enrollMode,
        createdEnrollment.api_url,
        createdEnrollment.enrollment_token,
        cidrPreview,
        overview.downloads.installers,
      )
    : null;
  const liveCreatedSensor = createdEnrollment
    ? overview.sensors.find(s => s.id === createdEnrollment.sensor.id) ?? null
    : null;
  const hasOfflineActiveSensor = overview.sensors.some(
    s => s.status === 'active' && s.connectivity === 'offline',
  );
  const unixInstallCmd =
    overview.downloads.installers?.unix_cmd || 'curl -fsSL https://cyphward.com/install-sensor.sh | sh';
  const unixServiceInstallCmd =
    overview.downloads.installers?.unix_service_cmd || 'curl -fsSL https://cyphward.com/install-sensor.sh | sudo sh';
  const windowsInstallCmd =
    overview.downloads.installers?.windows_cmd || 'irm https://cyphward.com/install-sensor.ps1 | iex';
  const homebrewInstallCmd =
    overview.downloads.installers?.homebrew_cmd || 'brew install Yoosuph/tap/cyphward-sensor';

  const findingsTotal = findingsData?.total ?? 0;
  const findingsStart = findingsTotal === 0 ? 0 : fOffset + 1;
  const findingsEnd = Math.min(fOffset + (findingsData?.findings.length ?? 0), findingsTotal);

  return (
    <div className="space-y-6 max-w-7xl mx-auto pb-12">
      <PageHead
        title="Internal Security"
        note="Customer-controlled internal network & Active Directory sensor — runs inside your private LAN with zero inbound firewall ports and zero account-lockout risk."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setShowDownloads(v => !v)}
              aria-expanded={showDownloads}
              className="btn btn-ghost inline-flex items-center gap-1.5"
            >
              <Terminal size={14} aria-hidden="true" />
              <span>INSTALL SENSOR</span>
            </button>
            <button
              type="button"
              onClick={() => {
                void loadOverview(true, true);
                if (tab === 'findings') void loadFindings();
              }}
              disabled={refreshing}
              className="btn btn-ghost inline-flex items-center gap-1.5"
              aria-label="Refresh Internal Security data"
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

      {/* ── Sensor Install & Binary Download Panel ────────────────────────── */}
      {showDownloads && (
        <section className={`${CARD} p-5 space-y-4`} aria-label="Install cyphward-sensor">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="eyebrow flex items-center gap-1.5">
                <Terminal size={12} className="text-accent" aria-hidden="true" />
                CYPHWARD-SENSOR {overview.downloads.version.toUpperCase()} · ONE-LINE INSTALL &amp; SHA-256 VERIFIED
              </p>
              <h2 className="text-base font-medium mt-1">Install directly from your terminal — no browser download required</h2>
              <p className="text-xs text-soft mt-1 max-w-2xl">
                Every installer automatically downloads the matching static binary for your OS/architecture, verifies its SHA-256 hash against <code className="mono">SHA256SUMS.txt</code>, and places <code className="mono">cyphward-sensor</code> on your <code className="mono">PATH</code>.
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

          <div role="group" aria-label="Sensor installation method" className="flex flex-wrap items-center gap-1.5">
            {INSTALL_METHOD_LABELS.map(item => {
              const active = installTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setInstallTab(item.id)}
                  className={`btn-mini ${active ? 'border-accent text-ink bg-accent/10' : ''}`}
                >
                  {item.label}
                </button>
              );
            })}
          </div>

          {installTab === 'unix' && (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="eyebrow">USER INSTALL (LINUX / MACOS · AMD64 &amp; ARM64)</span>
                  <CopyButton
                    text={unixInstallCmd}
                    label="Copy command"
                    onCopied={() => toast('Linux/macOS install command copied.')}
                  />
                </div>
                <pre className="p-3 rounded-md border border-line bg-inset text-xs mono overflow-x-auto text-ink">
                  {unixInstallCmd}
                </pre>
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="eyebrow">SYSTEM-WIDE INSTALL (/USR/LOCAL/BIN — REQUIRED FOR SYSTEMD SERVICE)</span>
                  <CopyButton
                    text={unixServiceInstallCmd}
                    label="Copy sudo command"
                    onCopied={() => toast('System-wide install command copied.')}
                  />
                </div>
                <pre className="p-3 rounded-md border border-line bg-inset text-xs mono overflow-x-auto text-ink">
                  {unixServiceInstallCmd}
                </pre>
              </div>
              <p className="text-[11px] mono text-soft">
                Verifies SHA-256 against GitHub Releases before installing. Inspect the script anytime at{' '}
                <a
                  href={overview.downloads.installers?.unix_url || 'https://cyphward.com/install-sensor.sh'}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-accent underline"
                >
                  cyphward.com/install-sensor.sh
                </a>
                .
              </p>
            </div>
          )}

          {installTab === 'windows' && (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="eyebrow">POWERSHELL ONE-LINE INSTALL (WINDOWS 64-BIT)</span>
                  <CopyButton
                    text={windowsInstallCmd}
                    label="Copy command"
                    onCopied={() => toast('PowerShell install command copied.')}
                  />
                </div>
                <pre className="p-3 rounded-md border border-line bg-inset text-xs mono overflow-x-auto text-ink">
                  {windowsInstallCmd}
                </pre>
              </div>
              <p className="text-[11px] mono text-soft">
                Downloads <code className="text-ink">cyphward-sensor-windows-amd64.exe</code>, verifies SHA-256, and adds <code className="text-ink">cyphward-sensor</code> to PATH (installs into <code className="text-ink">Program Files\Cyphward\Sensor</code> when run as Administrator for Windows Service mode). Inspect at{' '}
                <a
                  href={overview.downloads.installers?.windows_url || 'https://cyphward.com/install-sensor.ps1'}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-accent underline"
                >
                  cyphward.com/install-sensor.ps1
                </a>
                .
              </p>
            </div>
          )}

          {installTab === 'homebrew' && (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="eyebrow">HOMEBREW TAP (MACOS APPLE SILICON / INTEL &amp; LINUX)</span>
                  <CopyButton
                    text={homebrewInstallCmd}
                    label="Copy command"
                    onCopied={() => toast('Homebrew install command copied.')}
                  />
                </div>
                <pre className="p-3 rounded-md border border-line bg-inset text-xs mono overflow-x-auto text-ink">
                  {homebrewInstallCmd}
                </pre>
              </div>
              <p className="text-[11px] mono text-soft">
                Installs the pinned, SHA-256 verified Go binary from <code className="text-ink">Yoosuph/homebrew-tap</code> straight onto your PATH. Upgrade later with <code className="text-ink">brew upgrade cyphward-sensor</code>.
              </p>
            </div>
          )}

          {installTab === 'manual' && (
            <div className="space-y-3">
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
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
              <div className="rounded-md border border-line bg-inset/60 p-3 text-xs mono text-soft break-all">
                Verify integrity: <code className="text-ink">sha256sum -c SHA256SUMS.txt --ignore-missing</code> (Linux) · <code className="text-ink">shasum -a 256 -c SHA256SUMS.txt --ignore-missing</code> (macOS) · <code className="text-ink">Get-FileHash .\cyphward-sensor-windows-amd64.exe -Algorithm SHA256</code> (Windows)
              </div>
            </div>
          )}
        </section>
      )}

      {/* ── Navigation Tabs (WAI-ARIA compliant) ──────────────────────────── */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3">
        <div role="tablist" aria-label="Internal Security views" className="flex flex-wrap items-center gap-1.5">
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
                              <div className="space-y-0.5">
                                <StatusChip level={chip.level}>{chip.label}</StatusChip>
                                {sensor.connectivity === 'online' && (
                                  <div className="text-[10px] text-soft">Connected</div>
                                )}
                                {sensor.connectivity === 'offline' && (
                                  <div className="text-[10px] text-soft">
                                    {sensor.latest_run?.trigger_mode === 'cli_oneshot'
                                      ? 'CLI one-shot · idle'
                                      : 'No live daemon'}
                                  </div>
                                )}
                              </div>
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

            {hasOfflineActiveSensor && (
              <div className="rounded-md border border-line bg-inset/40 px-3.5 py-2.5 text-xs text-soft flex items-start gap-2.5">
                <Terminal size={14} className="text-accent shrink-0 mt-0.5" aria-hidden="true" />
                <p>
                  <strong className="text-ink">Enrolled sensor showing Offline?</strong> One-shot{' '}
                  <code className="mono text-ink">cyphward-sensor scan</code> runs show{' '}
                  <strong className="text-ink">Online</strong> while scanning and disconnect after uploading results. To keep a sensor <strong className="text-ink">Online</strong> 24/7 and trigger scans from this dashboard, run{' '}
                  <code className="mono text-ink">cyphward-sensor daemon</code> (or install it as a background service).
                </p>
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
                              <div className="space-y-1">
                                <StatusChip level={chip.level}>{chip.label}</StatusChip>
                                {run.status === 'running' && (
                                  <div className="space-y-1 max-w-[160px]">
                                    <div
                                      className="h-1.5 w-full rounded-full bg-inset overflow-hidden border border-line/60"
                                      role="progressbar"
                                      aria-label={`Scan progress for ${run.sensor_name || 'sensor'}`}
                                      aria-valuemin={0}
                                      aria-valuemax={100}
                                      aria-valuenow={Math.min(100, Math.max(0, run.progress?.percent ?? 0))}
                                    >
                                      <div
                                        className="h-full bg-accent transition-all duration-300"
                                        style={{ width: `${Math.min(100, Math.max(4, run.progress?.percent ?? 4))}%` }}
                                      />
                                    </div>
                                    <div className="text-[10px] text-soft truncate">
                                      {PROGRESS_PHASE_LABELS[run.progress?.phase || ''] || 'Starting'}
                                      {typeof run.progress?.percent === 'number' ? ` · ${run.progress.percent}%` : ''}
                                    </div>
                                  </div>
                                )}
                              </div>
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
                              {run.status === 'running' ? (
                                <span className="text-soft">
                                  {(run.progress?.findings_so_far ?? 0) > 0
                                    ? `${run.progress?.findings_so_far} detected so far`
                                    : 'Scanning…'}
                                </span>
                              ) : (
                                <>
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
                                </>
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

      {/* ── DRAWER 1: ADD SENSOR & ONE-TIME ENROLLMENT WIZARD ──────────────── */}
      <Drawer
        open={addOpen}
        onClose={closeAddDrawer}
        eyebrow="INTERNAL SECURITY"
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
            {liveCreatedSensor && liveCreatedSensor.status === 'active' ? (() => {
              const autoServiceActive =
                enrollMode === 'auto' &&
                enrollMethod !== 'homebrew' &&
                liveCreatedSensor.os !== 'darwin' &&
                liveCreatedSensor.connectivity === 'online';
              return (
                <div className="rounded-md border border-ok/40 bg-ok/10 p-4 space-y-3" role="status" aria-live="polite">
                  <div className="flex items-start gap-2.5">
                    <ShieldCheck size={17} className="text-ok shrink-0 mt-0.5" aria-hidden="true" />
                    <div className="space-y-1 text-xs">
                      <p className="font-medium text-ink">
                        {autoServiceActive ? 'Sensor connected & Online!' : 'Sensor enrolled!'}
                      </p>
                      <p className="text-soft">
                        <span className="mono text-ink">{liveCreatedSensor.hostname || liveCreatedSensor.name}</span>
                        {liveCreatedSensor.os && ` (${liveCreatedSensor.os}/${liveCreatedSensor.arch})`}
                        {liveCreatedSensor.allowed_cidrs.length > 0 && (
                          <>
                            {' '}· Auto-configured scope:{' '}
                            <span className="mono text-ink">{liveCreatedSensor.allowed_cidrs.join(', ')}</span>
                          </>
                        )}
                      </p>
                      {!autoServiceActive && (
                        <p className="text-soft">
                          Run <code className="mono text-ink">cyphward-sensor daemon</code> on that host to keep it Online for dashboard-triggered scans, or run <code className="mono text-ink">cyphward-sensor scan</code> directly in your terminal.
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {autoServiceActive && isAdmin && !suspended && (
                      <button
                        type="button"
                        onClick={() => {
                          const target = liveCreatedSensor;
                          closeAddDrawer();
                          openQueueDrawer(target);
                        }}
                        className="btn btn-solid inline-flex items-center gap-1.5 text-xs"
                      >
                        <Play size={13} aria-hidden="true" />
                        <span>RUN SCAN FROM DASHBOARD</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={closeAddDrawer}
                      className={autoServiceActive ? 'btn btn-ghost text-xs' : 'btn btn-solid text-xs'}
                    >
                      {autoServiceActive ? 'CLOSE WIZARD' : 'DONE'}
                    </button>
                  </div>
                </div>
              );
            })() : (
              <div className="rounded-md border border-warn/40 bg-warn/10 p-3.5 flex items-start gap-2.5 text-xs">
                <AlertTriangle size={16} className="text-warn shrink-0 mt-0.5" aria-hidden="true" />
                <div className="space-y-1">
                  <p className="font-medium text-ink">Copy this setup command now — token shown once only</p>
                  <p className="text-soft">
                    Closing this drawer hides the token from the UI permanently. Valid until used once, until <strong>{fmtTimeZone(createdEnrollment.enrollment_expires_at, zone)}</strong>, or until revoked. Waiting for your sensor to connect (auto-checking every 5s)…
                  </p>
                </div>
              </div>
            )}

            <div className="space-y-3">
              <div>
                <span id={osGroupLabelId} className={FIELD_LABEL}>Install Method / Host OS</span>
                <div role="group" aria-labelledby={osGroupLabelId} className="grid grid-cols-2 gap-2 mt-1">
                  {INSTALL_METHOD_LABELS.map(item => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setEnrollMethod(item.id)}
                      aria-pressed={enrollMethod === item.id}
                      className={`btn-mini justify-center ${enrollMethod === item.id ? 'border-accent text-ink bg-accent/10' : ''}`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <span id={modeGroupLabelId} className={FIELD_LABEL}>Setup Mode</span>
                <div role="group" aria-labelledby={modeGroupLabelId} className="flex items-center gap-2 mt-1">
                  <button
                    type="button"
                    onClick={() => setEnrollMode('auto')}
                    aria-pressed={enrollMode === 'auto'}
                    className={`btn-mini flex-1 justify-center ${enrollMode === 'auto' ? 'border-accent text-ink bg-accent/10' : ''}`}
                  >
                    AUTO-SETUP (RECOMMENDED)
                  </button>
                  <button
                    type="button"
                    onClick={() => setEnrollMode('oneshot')}
                    aria-pressed={enrollMode === 'oneshot'}
                    className={`btn-mini flex-1 justify-center ${enrollMode === 'oneshot' ? 'border-accent text-ink bg-accent/10' : ''}`}
                  >
                    CLI ONE-SHOT
                  </button>
                </div>
                <p className="text-[11px] text-soft mt-1">
                  {enrollMode === 'auto'
                    ? 'Automatically installs the binary, detects your local private LAN subnet, enrolls, and starts the background service so you can trigger scans straight from this dashboard.'
                    : 'Installs & enrolls for manual terminal scans with live real-time progress output.'}
                </p>
              </div>
            </div>

            <div>
              <label htmlFor={cidrPreviewId} className={FIELD_LABEL}>
                Private LAN CIDR Override (optional — leave blank to auto-detect)
              </label>
              <input
                id={cidrPreviewId}
                type="text"
                value={cidrPreview}
                onChange={e => setCidrPreview(e.target.value)}
                placeholder="Auto-detect local private RFC1918 LAN subnet (e.g. 192.168.1.0/24)"
                className={`${FIELD_BOX} mono text-xs`}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                aria-invalid={!cidrPreviewValid ? 'true' : undefined}
                aria-describedby={!cidrPreviewValid ? `${cidrPreviewId}-warn` : undefined}
              />
              {!cidrPreviewValid && (
                <p id={`${cidrPreviewId}-warn`} aria-live="polite" className="text-[11px] text-warn mt-1">
                  Invalid CIDR format — using automatic local LAN detection until a valid CIDR is entered.
                </p>
              )}
            </div>

            {enrollSnippets && (
              <>
                {enrollSnippets.quickCmd ? (
                  <>
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="eyebrow flex items-center gap-1.5">
                          <Terminal size={12} aria-hidden="true" />
                          ONE-COMMAND AUTO-SETUP (INSTALL + AUTO-CIDR + ENROLL + SERVICE)
                        </span>
                        <CopyButton
                          text={enrollSnippets.quickCmd}
                          label="Copy setup command"
                          onCopied={() => toast('Auto-setup command copied to clipboard.')}
                        />
                      </div>
                      <pre className="p-3.5 rounded-md border border-line bg-inset text-[11px] mono overflow-x-auto whitespace-pre leading-relaxed text-ink">
                        {enrollSnippets.quickCmd}
                      </pre>
                    </div>

                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="eyebrow flex items-center gap-1.5">
                          <Play size={12} aria-hidden="true" />
                          {enrollMethod === 'homebrew' ? 'KEEP ONLINE (DAEMON)' : 'VERIFY STATUS (OPTIONAL)'}
                        </span>
                        <CopyButton
                          text={enrollSnippets.runCmd}
                          label="Copy command"
                          onCopied={() => toast('Command copied to clipboard.')}
                        />
                      </div>
                      <pre className="p-3.5 rounded-md border border-line bg-inset text-[11px] mono overflow-x-auto whitespace-pre leading-relaxed text-ink">
                        {enrollSnippets.runCmd}
                      </pre>
                    </div>
                  </>
                ) : (
                  <>
                    {enrollSnippets.installCmd && (
                      <div className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="eyebrow flex items-center gap-1.5">
                            <Download size={12} aria-hidden="true" />
                            STEP 1 · INSTALL CYPHWARD-SENSOR (SKIP IF ALREADY INSTALLED)
                          </span>
                          <CopyButton
                            text={enrollSnippets.installCmd}
                            label="Copy step 1"
                            onCopied={() => toast('Install command copied to clipboard.')}
                          />
                        </div>
                        <pre className="p-3.5 rounded-md border border-line bg-inset text-[11px] mono overflow-x-auto whitespace-pre leading-relaxed text-ink">
                          {enrollSnippets.installCmd}
                        </pre>
                      </div>
                    )}

                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="eyebrow flex items-center gap-1.5">
                          <Terminal size={12} aria-hidden="true" />
                          STEP {enrollSnippets.installCmd ? '2' : '1'} · ENROLL SENSOR (USES ENVIRONMENT VARIABLE)
                        </span>
                        <CopyButton
                          text={enrollSnippets.enrollCmd}
                          label={enrollSnippets.installCmd ? 'Copy step 2' : 'Copy step 1'}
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
                          STEP {enrollSnippets.installCmd ? '3' : '2'} · {enrollMode === 'auto' ? 'VERIFY SERVICE STATUS' : 'RUN YOUR FIRST SCAN'}
                        </span>
                        <CopyButton
                          text={enrollSnippets.runCmd}
                          label={enrollSnippets.installCmd ? 'Copy step 3' : 'Copy step 2'}
                          onCopied={() => toast('Run command copied to clipboard.')}
                        />
                      </div>
                      <pre className="p-3.5 rounded-md border border-line bg-inset text-[11px] mono overflow-x-auto whitespace-pre leading-relaxed text-ink">
                        {enrollSnippets.runCmd}
                      </pre>
                    </div>
                  </>
                )}
              </>
            )}

            {enrollMethod === 'manual' && (
              <div className="rounded-md border border-line bg-inset/40 p-3 text-xs text-soft space-y-1">
                <p className="font-medium text-ink">Direct binary downloads (air-gapped / strict networks)</p>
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
                  <a
                    href={overview.downloads.checksums_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-accent underline inline-flex items-center gap-1"
                  >
                    <span>SHA256SUMS.txt</span>
                    <ExternalLink size={11} aria-hidden="true" />
                  </a>
                </div>
              </div>
            )}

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
          {queueTarget?.connectivity === 'offline' && (
            <div className="rounded-md border border-warn/40 bg-warn/10 p-3 flex items-start gap-2.5 text-xs">
              <AlertTriangle size={15} className="text-warn shrink-0 mt-0.5" aria-hidden="true" />
              <div className="space-y-1">
                <p className="font-medium text-ink">This sensor has no active background daemon right now</p>
                <p className="text-soft">
                  Queued dashboard scans wait until <code className="mono text-ink">cyphward-sensor daemon</code> or{' '}
                  <code className="mono text-ink">cyphward-sensor service install</code> is running on that machine. For an immediate manual scan, run <code className="mono text-ink">cyphward-sensor scan</code> directly on the host.
                </p>
              </div>
            </div>
          )}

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
                <p className="mt-1 text-ink font-medium">
                  {runDetail.run.status === 'running'
                    ? (runDetail.run.progress?.findings_so_far ?? runDetail.run.findings_summary.total)
                    : runDetail.run.findings_summary.total}
                </p>
              </div>
            </div>

            {(runDetail.run.status === 'queued' || runDetail.run.status === 'running') && (() => {
              const prog = runDetail.run.progress || {};
              const pct = Math.min(100, Math.max(0, prog.percent ?? 0));
              const phaseLabel =
                runDetail.run.status === 'queued'
                  ? 'Queued — waiting for sensor to claim (polls every ~20s)'
                  : PROGRESS_PHASE_LABELS[prog.phase || ''] || 'Initializing scan…';
              const canCancelHere = isAdmin && !suspended;
              return (
                <div className="rounded-md border border-accent/40 bg-accent/5 p-4 space-y-3" aria-live="polite">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <p className="eyebrow text-accent flex items-center gap-1.5">
                        <RefreshCw size={11} className="animate-spin" aria-hidden="true" />
                        LIVE SCAN PROGRESS
                      </p>
                      <p className="text-xs font-medium text-ink">
                        {phaseLabel}
                        {runDetail.run.status === 'running' && ` (${pct}%)`}
                      </p>
                    </div>
                    {canCancelHere && (
                      <button
                        type="button"
                        disabled={busyRunId === runDetail.run.id}
                        onClick={() => handleCancelRun(runDetail.run)}
                        className="btn-mini text-bad border-bad/30 hover:bg-bad/10 inline-flex items-center gap-1"
                      >
                        <XCircle size={11} aria-hidden="true" />
                        <span>CANCEL SCAN</span>
                      </button>
                    )}
                  </div>

                  {runDetail.run.status === 'running' && (
                    <>
                      <div
                        className="h-2 w-full rounded-full bg-inset overflow-hidden border border-line"
                        role="progressbar"
                        aria-label="Live scan progress"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={pct}
                      >
                        <div
                          className="h-full bg-accent transition-all duration-300"
                          style={{ width: `${Math.max(3, pct)}%` }}
                        />
                      </div>

                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] mono text-soft">
                        {(prog.probes_total ?? 0) > 0 && (
                          <span>
                            Probes: <strong className="text-ink">{prog.probes_completed ?? 0}</strong> / {prog.probes_total}
                          </span>
                        )}
                        {prog.current_target && (
                          <span>
                            Current target: <strong className="text-ink">{prog.current_target}</strong>
                          </span>
                        )}
                        {prog.updated_at && (
                          <span>Updated {fmtTimeZone(prog.updated_at, zone)}</span>
                        )}
                      </div>

                      {prog.recent_events && prog.recent_events.length > 0 && (
                        <div className="space-y-1">
                          <p className="text-[10px] mono uppercase tracking-wider text-soft">Live Activity</p>
                          <pre className="p-2.5 rounded-md border border-line bg-inset text-[11px] mono max-h-40 overflow-y-auto whitespace-pre-wrap break-all leading-relaxed text-ink">
                            {prog.recent_events.join('\n')}
                          </pre>
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })()}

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
