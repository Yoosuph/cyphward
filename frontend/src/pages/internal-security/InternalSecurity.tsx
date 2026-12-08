import { useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  Cpu,
  History,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import { PageHead } from '../../components/ui';
import { ErrorPanel } from '../../components/ui/StatePanels';
import { InternalSecuritySkeleton } from '../../components/skeletons/RouteSkeleton';
import { useOrgZone } from '../../lib/orgZone';
import { useOrgSuspended } from '../../lib/useOrgSuspended';
import { GrowthGate, ReadOnlyNote } from '../compliance/shared';
import ChecksTab from './ChecksTab';
import IssuesTab from './IssuesTab';
import ScanHistoryTab from './ScanHistoryTab';
import SensorsSetupTab, {
  DowngradedSensorsSection,
  InstallPanel,
  detectDefaultInstallMethod,
  useEnrollmentWizard,
  type InstallMethod,
} from './SensorsSetupTab';
import { CARD } from './shared';
import { useInternalSecurityData } from './useInternalSecurityData';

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

// `history` is a temporary home for the runs table split out of the sensors tab; Task 6 sets the final tabs.
const TABS = ['sensors', 'history', 'findings', 'catalog'] as const;
type TabId = (typeof TABS)[number];

const V1_PREVIEW_HIGHLIGHTS = [
  'Single static Go binary for Linux (amd64/arm64), macOS (Apple Silicon/Intel), and Windows (.exe) — one-line SHA-256 verified install, zero dependencies, zero inbound firewall ports.',
  'Customer-owned local scope file (sensor-config.yaml) hard-enforces RFC1918 CIDRs, exclusions, and rate limits; cloud sessions cannot expand scope.',
  '12 pure-Go, zero-lockout exposure checks: SMBv1, SMB Signing, Anonymous/Cleartext LDAP, Telnet/WinRM/VNC/RDP-NLA, unauthenticated Redis/Docker/MongoDB/Elasticsearch/Memcached/FTP, internal admin panels, and weak internal TLS.',
  'Supports both on-demand one-shot CLI scans (with live terminal progress) and background daemon/service operation (systemd / Windows Service).',
];

export default function InternalSecurity() {
  const zone = useOrgZone();
  const suspended = useOrgSuspended();

  // Active tab & view toggles
  const [tab, setTab] = useState<TabId>('sensors');
  const [installTab, setInstallTab] = useState<InstallMethod>(detectDefaultInstallMethod);

  // Add Sensor & Enrollment Wizard (opened from the header on any tab; rendered by SensorsSetupTab)
  const wizard = useEnrollmentWizard();
  const { setAddOpen, setNewSensorName, setCreateErr, setCreatedEnrollment } = wizard;

  const data = useInternalSecurityData({
    findingsActive: tab === 'findings',
    // The 30s refresh used to keep the sensors tab (which then held the runs table) fresh; it now
    // also covers the split-out Scan history tab so the runs table behaves as before.
    idlePollActive: tab === 'sensors' || tab === 'history',
    enrollmentWaiting: wizard.waiting,
  });
  const {
    isAdmin,
    overview,
    loading,
    refreshing,
    error,
    disabled: disabledFlag,
    gated,
    downgradedSensors,
    loadOverview,
    reload,
    showDownloads,
    setShowDownloads,
    includeRevoked,
    setIncludeRevoked,
  } = data;

  const tabRefs = useRef<Record<TabId, HTMLButtonElement | null>>({
    sensors: null,
    history: null,
    findings: null,
    catalog: null,
  });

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

  if (gated) {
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
          <DowngradedSensorsSection sensors={downgradedSensors} loadOverview={loadOverview} />
        )}
      </div>
    );
  }

  if (error || !overview) {
    return (
      <div className="space-y-6 max-w-7xl mx-auto pb-12">
        <PageHead
          title="Internal Security"
          note="Customer-controlled internal LAN & Active Directory sensor."
        />
        <ErrorPanel
          title="We could not load Internal Security"
          message={error ?? 'The Internal Security service did not respond.'}
          onRetry={() => loadOverview(false)}
        />
      </div>
    );
  }

  const atSensorCap = overview.active_sensor_count >= overview.max_sensors;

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
                void reload();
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

      <InstallPanel
        open={showDownloads}
        overview={overview}
        installTab={installTab}
        setInstallTab={setInstallTab}
      />

      {/* ── Navigation Tabs (WAI-ARIA compliant) ──────────────────────────── */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3">
        <div role="tablist" aria-label="Internal Security views" className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: 'sensors' as const, label: `Sensors & Runs (${overview.sensors.length})`, icon: Cpu },
              { id: 'history' as const, label: 'Scan history', icon: History },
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

      {/* ── TAB 1: SENSORS & SETUP (drawers: add sensor wizard, queue scan, rename) ── */}
      <SensorsSetupTab
        data={data}
        overview={overview}
        active={tab === 'sensors'}
        isAdmin={isAdmin}
        suspended={suspended}
        zone={zone}
        wizard={wizard}
      />

      {/* ── TAB 2: SCAN HISTORY (drawer: run detail) ──────────────────────── */}
      <ScanHistoryTab
        data={data}
        overview={overview}
        active={tab === 'history'}
        isAdmin={isAdmin}
        suspended={suspended}
        zone={zone}
      />

      {/* ── TAB 3: FINDINGS (drawer: finding detail) ──────────────────────── */}
      <IssuesTab
        data={data}
        overview={overview}
        active={tab === 'findings'}
        isAdmin={isAdmin}
        suspended={suspended}
        zone={zone}
      />

      {/* ── TAB 4: CHECK CATALOG ──────────────────────────────────────────── */}
      <ChecksTab overview={overview} active={tab === 'catalog'} />
    </div>
  );
}
