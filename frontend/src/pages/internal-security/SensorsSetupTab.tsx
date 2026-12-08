import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Cpu,
  Download,
  ExternalLink,
  KeyRound,
  Pause,
  Pencil,
  Play,
  Plus,
  ShieldCheck,
  Terminal,
  Trash2,
} from 'lucide-react';
import Drawer from '../../components/Drawer';
import StatusChip from '../../components/StatusChip';
import { useConfirm } from '../../components/ConfirmDialog';
import { useToast } from '../../components/Toast';
import { EmptyPanel, humanError } from '../../components/ui/StatePanels';
import {
  createNetworkSensor,
  queueNetworkScanRun,
  revokeNetworkSensor,
  updateNetworkSensor,
  type CreateNetworkSensorResponse,
  type NetworkScannerOverview,
  type NetworkSensor,
} from '../../lib/api';
import { FIELD_BOX, FIELD_LABEL, fmtTimeZone } from '../compliance/shared';
import { CARD, CONNECTIVITY_CHIP, CopyButton } from './shared';
import type { InternalSecurityData } from './useInternalSecurityData';

/**
 * Sensors & setup: registered sensors (run scan, pause/resume, rename, revoke), the Add Sensor
 * enrollment wizard, the install panel, and the install/enrollment command builders.
 *
 * Security invariants (see InternalSecurity.tsx): one-time enrollment tokens live only in wizard
 * state and are cleared on close/unmount; generated commands pass tokens via `CYPHWARD_ENROLL_TOKEN`
 * and only interpolate a CIDR override that passes SAFE_CIDR_RE.
 */

const SAFE_CIDR_RE = /^[0-9a-fA-F:./]+$/;

export type InstallMethod = 'unix' | 'windows' | 'homebrew' | 'manual';

const INSTALL_METHOD_LABELS: { id: InstallMethod; label: string }[] = [
  { id: 'unix', label: 'LINUX / MACOS (CURL)' },
  { id: 'windows', label: 'WINDOWS (POWERSHELL)' },
  { id: 'homebrew', label: 'HOMEBREW (BREW)' },
  { id: 'manual', label: 'MANUAL BINARY' },
];

export function detectDefaultInstallMethod(): InstallMethod {
  if (typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent || '')) {
    return 'windows';
  }
  return 'unix';
}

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

export function buildEnrollSnippets(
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

/**
 * Add Sensor & Enrollment Wizard state. Held by the page shell (the first-run view and the Sensors & setup
 * tab both open it, and the data hook polls every 5s while it waits) and rendered by SensorsSetupTab.
 */
export function useEnrollmentWizard() {
  const [addOpen, setAddOpen] = useState(false);
  const [newSensorName, setNewSensorName] = useState('');
  const [creatingSensor, setCreatingSensor] = useState(false);
  const [createErr, setCreateErr] = useState<string | null>(null);
  const [createdEnrollment, setCreatedEnrollment] = useState<CreateNetworkSensorResponse | null>(null);
  const [enrollMethod, setEnrollMethod] = useState<InstallMethod>(detectDefaultInstallMethod);
  const [enrollMode, setEnrollMode] = useState<'auto' | 'oneshot'>('auto');
  const [cidrPreview, setCidrPreview] = useState('');

  // Clear one-time enrollment secret on unmount.
  useEffect(() => {
    return () => {
      setCreatedEnrollment(null);
    };
  }, []);

  const closeAddDrawer = () => {
    setAddOpen(false);
    setCreatedEnrollment(null);
    setNewSensorName('');
    setCreateErr(null);
  };

  return {
    addOpen,
    setAddOpen,
    newSensorName,
    setNewSensorName,
    creatingSensor,
    setCreatingSensor,
    createErr,
    setCreateErr,
    createdEnrollment,
    setCreatedEnrollment,
    enrollMethod,
    setEnrollMethod,
    enrollMode,
    setEnrollMode,
    cidrPreview,
    setCidrPreview,
    closeAddDrawer,
    /** The wizard shows a fresh token and is waiting for the new sensor to connect. */
    waiting: addOpen && createdEnrollment !== null,
  };
}

export type EnrollmentWizard = ReturnType<typeof useEnrollmentWizard>;

/** Pause/resume and revoke for sensor rows (also used by the plan-gated "previously deployed" list). */
function useSensorRowActions(loadOverview: InternalSecurityData['loadOverview']) {
  const confirm = useConfirm();
  const toast = useToast();

  // Busy state for inline row buttons
  const [busySensorId, setBusySensorId] = useState<string | null>(null);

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

  return { busySensorId, handleTogglePause, handleRevoke };
}

/**
 * Protective revocation while plan-gated: admins can still revoke previously deployed sensors.
 * Rendered by the page shell inside the plan-gate view.
 */
export function DowngradedSensorsSection({
  sensors,
  loadOverview,
}: {
  sensors: NetworkSensor[];
  loadOverview: InternalSecurityData['loadOverview'];
}) {
  const { busySensorId, handleRevoke } = useSensorRowActions(loadOverview);
  return (
    <section className={`${CARD} p-6 space-y-4`}>
      <div>
        <p className="eyebrow">PROTECTIVE ACCESS CONTROL</p>
        <h2 className="text-base font-medium mt-1">Previously deployed sensors</h2>
        <p className="text-xs text-soft mt-1">
          New scans are paused while your plan is outside Scale/Enterprise, but you can revoke deployed sensor credentials at any time.
        </p>
      </div>
      <div className="space-y-2">
        {sensors.map(sensor => {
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
  );
}

/** "Install sensor" panel: always open in the first-run setup view; toggled inside the Sensors & setup tab otherwise. */
export function InstallPanel({
  open,
  overview,
  installTab,
  setInstallTab,
}: {
  open: boolean;
  overview: NetworkScannerOverview;
  installTab: InstallMethod;
  setInstallTab: (method: InstallMethod) => void;
}) {
  const toast = useToast();
  const unixInstallCmd =
    overview.downloads.installers?.unix_cmd || 'curl -fsSL https://cyphward.com/install-sensor.sh | sh';
  const unixServiceInstallCmd =
    overview.downloads.installers?.unix_service_cmd || 'curl -fsSL https://cyphward.com/install-sensor.sh | sudo sh';
  const windowsInstallCmd =
    overview.downloads.installers?.windows_cmd || 'irm https://cyphward.com/install-sensor.ps1 | iex';
  const homebrewInstallCmd =
    overview.downloads.installers?.homebrew_cmd || 'brew install Yoosuph/tap/cyphward-sensor';

  return (
    <>
      {/* ── Sensor Install & Binary Download Panel ────────────────────────── */}
      {open && (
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
    </>
  );
}

/** Sensors & setup tab: sensors table plus the Add Sensor wizard, Queue Scan and Rename drawers. */
export default function SensorsSetupTab({
  data,
  overview,
  active,
  isAdmin,
  suspended,
  zone,
  wizard,
  header,
}: {
  data: InternalSecurityData;
  overview: NetworkScannerOverview;
  active: boolean;
  isAdmin: boolean;
  suspended: boolean;
  zone: string;
  wizard: EnrollmentWizard;
  /** Rendered at the top of the panel (the page passes the Add sensor / Install sensor actions and the install panel). */
  header?: ReactNode;
}) {
  const toast = useToast();
  const { loadOverview, openRunDetail } = data;
  const {
    addOpen,
    setAddOpen,
    newSensorName,
    setNewSensorName,
    creatingSensor,
    setCreatingSensor,
    createErr,
    setCreateErr,
    createdEnrollment,
    setCreatedEnrollment,
    enrollMethod,
    setEnrollMethod,
    enrollMode,
    setEnrollMode,
    cidrPreview,
    setCidrPreview,
    closeAddDrawer,
  } = wizard;
  const { busySensorId, handleTogglePause, handleRevoke } = useSensorRowActions(loadOverview);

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

  // Accessible IDs
  const sensorNameId = useId();
  const cidrPreviewId = useId();
  const osGroupLabelId = useId();
  const modeGroupLabelId = useId();
  const renameInputId = useId();
  const queueCidrsId = useId();
  const queuePortsId = useId();
  const queueErrId = useId();
  const sensorsTableCaptionId = useId();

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

  return (
    <>
      {active && (
        <div
          id="ns-panel-sensors"
          role="tabpanel"
          aria-labelledby="ns-tab-sensors"
          tabIndex={0}
          className="space-y-6 focus:outline-none"
        >
          {header}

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
        </div>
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
    </>
  );
}
