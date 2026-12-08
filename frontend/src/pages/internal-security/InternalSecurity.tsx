import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  ArrowUpRight,
  Cpu,
  History,
  Network,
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
import DevicesTab from './DevicesTab';
import IssuesTab from './IssuesTab';
import LatestResultCard from './LatestResultCard';
import LiveScanPanel from './LiveScanPanel';
import RunScanButton from './RunScanButton';
import ScanStatusAnnouncer from './ScanStatusAnnouncer';
import ScanHistoryTab from './ScanHistoryTab';
import SummaryStrip from './SummaryStrip';
import SensorsSetupTab, {
  DowngradedSensorsSection,
  InstallPanel,
  detectDefaultInstallMethod,
  useEnrollmentWizard,
  type InstallMethod,
} from './SensorsSetupTab';
import { CARD } from './shared';
import { defaultTab, hasLiveRun } from './summary';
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

const TABS = ['issues', 'devices', 'history', 'sensors', 'checks'] as const;
type TabId = (typeof TABS)[number];

const TAB_META: Record<TabId, { label: string; icon: typeof Cpu }> = {
  issues: { label: 'Issues', icon: ShieldAlert },
  devices: { label: 'Devices & services', icon: Network },
  history: { label: 'Scan history', icon: History },
  sensors: { label: 'Sensors & setup', icon: Cpu },
  checks: { label: 'Checks', icon: ShieldCheck },
};

/** Tab ids used before the redesign (old bookmarks and `/network-scanner?tab=…` redirects). */
const LEGACY_TABS: Record<string, TabId> = { findings: 'issues', catalog: 'checks' };

function parseTab(raw: string | null): TabId | null {
  if (!raw) return null;
  if ((TABS as readonly string[]).includes(raw)) return raw as TabId;
  return LEGACY_TABS[raw] ?? null;
}

const PAGE_NOTE = 'Internal network security for offices and servers, run by sensors you control.';

const V1_PREVIEW_HIGHLIGHTS = [
  'Single static Go binary for Linux (amd64/arm64), macOS (Apple Silicon/Intel), and Windows (.exe) — one-line SHA-256 verified install, zero dependencies, zero inbound firewall ports.',
  'Customer-owned local scope file (sensor-config.yaml) hard-enforces RFC1918 CIDRs, exclusions, and rate limits; cloud sessions cannot expand scope.',
  '12 pure-Go, zero-lockout exposure checks: SMBv1, SMB Signing, Anonymous/Cleartext LDAP, Telnet/WinRM/VNC/RDP-NLA, unauthenticated Redis/Docker/MongoDB/Elasticsearch/Memcached/FTP, internal admin panels, and weak internal TLS.',
  'Supports both on-demand one-shot CLI scans (with live terminal progress) and background daemon/service operation (systemd / Windows Service).',
];

export default function InternalSecurity() {
  const zone = useOrgZone();
  const suspended = useOrgSuspended();

  // Selected tab lives in `?tab=` (replace, not push). Missing or unknown → defaultTab(); old ids are mapped.
  const [searchParams, setSearchParams] = useSearchParams();
  const rawTab = searchParams.get('tab');
  const requestedTab = parseTab(rawTab);
  const [installTab, setInstallTab] = useState<InstallMethod>(detectDefaultInstallMethod);

  // Add Sensor & Enrollment Wizard (opened from the first-run view or Sensors & setup; rendered by SensorsSetupTab)
  const wizard = useEnrollmentWizard();
  const { setAddOpen, setNewSensorName, setCreateErr, setCreatedEnrollment } = wizard;

  const data = useInternalSecurityData({
    // Until the default tab is written to the URL (right after the first load) findings wait one render.
    findingsActive: requestedTab === 'issues',
    // The summary strip, live scan panel and latest result show on every tab, so the 30s refresh runs on every
    // tab while a sensor exists (the hook skips it when there are none).
    idlePollActive: true,
    enrollmentWaiting: wizard.waiting,
  });
  const {
    isAdmin,
    overview,
    inventory,
    inventoryLoaded,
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
    openRunDetail,
  } = data;

  const openFindings = overview?.summary.open_findings ?? 0;
  // First run means a fresh org: no non-revoked sensor and nothing recorded yet. Revoking a sensor keeps its findings
  // and runs, so an org that revoked its only sensor keeps the dashboard (issues, history, the revoked toggle).
  const firstRun =
    overview !== null &&
    !overview.sensors.some(s => s.status !== 'revoked') &&
    overview.summary.total_runs === 0 &&
    overview.summary.open_findings === 0;
  const fallbackTab: TabId =
    openFindings > 0
      ? 'issues'
      : inventory
        ? defaultTab(openFindings, inventory)
        : overview?.recent_runs.some(r => r.status === 'completed')
          ? 'devices'
          : 'sensors';
  const tab: TabId = requestedTab ?? fallbackTab;

  const selectTab = useCallback(
    (next: TabId) => {
      setSearchParams(
        prev => {
          const params = new URLSearchParams(prev);
          params.set('tab', next);
          return params;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  // Write the resolved tab into the URL once, so the default stays put when polling changes the counts
  // (e.g. a scan finishes with the first open issue while someone is reading Devices & services), and so
  // old ids become the new ones. With no open issues the default depends on the inventory, so wait for it.
  useEffect(() => {
    if (!overview || firstRun) return;
    if (requestedTab !== null && rawTab === requestedTab) return;
    if (requestedTab === null && openFindings === 0 && !inventoryLoaded) return;
    selectTab(requestedTab ?? fallbackTab);
  }, [overview, firstRun, rawTab, requestedTab, openFindings, inventoryLoaded, fallbackTab, selectTab]);

  const tabRefs = useRef<Record<TabId, HTMLButtonElement | null>>({
    issues: null,
    devices: null,
    history: null,
    sensors: null,
    checks: null,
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
      selectTab(nextTab);
      tabRefs.current[nextTab]?.focus();
    }
  };

  const openAddSensor = () => {
    setCreatedEnrollment(null);
    setCreateErr(null);
    setNewSensorName('');
    setAddOpen(true);
  };

  // ── Loading, Disabled & Plan Gate States ────────────────────────────────
  if (loading) return <InternalSecuritySkeleton />;

  if (disabledFlag) {
    return (
      <div className="space-y-6 max-w-7xl mx-auto pb-12">
        <PageHead title="Internal Security" note={PAGE_NOTE} />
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
        <PageHead title="Internal Security" note={PAGE_NOTE} />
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
        <PageHead title="Internal Security" note={PAGE_NOTE} />
        <ErrorPanel
          title="We could not load Internal Security"
          message={error ?? 'The Internal Security service did not respond.'}
          onRetry={() => loadOverview(false)}
        />
      </div>
    );
  }

  const atSensorCap = overview.active_sensor_count >= overview.max_sensors;
  const liveRun = hasLiveRun(overview.recent_runs);
  const runningRun = overview.recent_runs.some(r => r.status === 'running');

  const addSensorButton = isAdmin && (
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
      onClick={openAddSensor}
      className="btn btn-solid inline-flex items-center gap-1.5"
    >
      <Plus size={14} aria-hidden="true" />
      <span>{firstRun ? 'ADD FIRST SENSOR' : 'ADD SENSOR'}</span>
    </button>
  );

  return (
    <div className="space-y-6 max-w-7xl mx-auto pb-12" data-testid="internal-security-page">
      <PageHead
        title="Internal Security"
        note={PAGE_NOTE}
        actions={
          <div className="flex flex-wrap items-center gap-2">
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
            {isAdmin && !firstRun && (
              <RunScanButton overview={overview} loadOverview={loadOverview} suspended={suspended} />
            )}
          </div>
        }
      />

      {!isAdmin && <ReadOnlyNote />}

      <ScanStatusAnnouncer runs={overview.recent_runs} />

      {firstRun ? (
        // ── First run: no sensors yet. Only the setup flow; Checks stays reachable through a link. ──
        tab === 'checks' ? (
          <Link
            to={{ search: '?tab=sensors' }}
            replace
            className="text-xs mono text-accent hover:underline inline-flex items-center gap-1 min-h-[36px]"
          >
            <ArrowLeft size={13} aria-hidden="true" /> BACK TO SENSOR SETUP
          </Link>
        ) : (
          <div className="space-y-4" data-testid="is-first-run">
            <section aria-labelledby="is-first-run-title" className={`${CARD} p-5 sm:p-6 space-y-4`}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1 max-w-2xl">
                  <p className="eyebrow flex items-center gap-1.5">
                    <Cpu size={12} className="text-accent" aria-hidden="true" />
                    GET STARTED
                  </p>
                  <h2 id="is-first-run-title" className="text-lg font-medium text-ink">
                    Set up your first sensor
                  </h2>
                  <p className="text-sm text-soft">
                    Register your first sensor to generate a 15-minute single-use enrollment token, then run cyphward-sensor inside your private network.
                  </p>
                  {!isAdmin && (
                    <p className="text-xs text-soft">Ask an owner or admin of your organization to register the first sensor.</p>
                  )}
                </div>
                {addSensorButton}
              </div>
              <Link
                to={{ search: '?tab=checks' }}
                replace
                className="text-xs mono text-accent hover:underline inline-flex items-center gap-1 min-h-[36px]"
              >
                SEE THE CHECKS A SENSOR RUNS <ArrowUpRight size={13} aria-hidden="true" />
              </Link>
            </section>
            <InstallPanel open overview={overview} installTab={installTab} setInstallTab={setInstallTab} />
          </div>
        )
      ) : (
        <>
          <SummaryStrip
            overview={overview}
            inventory={inventory}
            inventoryLoaded={inventoryLoaded}
            zone={zone}
            onSelectTab={selectTab}
          />

          {liveRun && <LiveScanPanel runs={overview.recent_runs} zone={zone} onInspect={openRunDetail} />}
          {/* Hidden only while a scan is actually running; runs that are merely queued (e.g. for an offline sensor)
              keep the last result visible next to the live panel. */}
          {!runningRun && <LatestResultCard inventory={inventory} openFindings={openFindings} zone={zone} />}

          {/* ── Navigation Tabs (WAI-ARIA tabs pattern) ───────────────────────── */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3">
            <div role="tablist" aria-label="Internal Security views" className="flex flex-wrap items-center gap-1.5">
              {TABS.map((id, idx) => {
                const active = tab === id;
                const Icon = TAB_META[id].icon;
                return (
                  <button
                    key={id}
                    ref={el => {
                      tabRefs.current[id] = el;
                    }}
                    id={`ns-tab-${id}`}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    aria-controls={`ns-panel-${id}`}
                    tabIndex={active ? 0 : -1}
                    onKeyDown={e => handleTabKeyDown(e, idx)}
                    onClick={() => selectTab(id)}
                    className={`px-3.5 py-2 rounded-md text-xs mono inline-flex items-center gap-1.5 border transition-colors ${
                      active
                        ? 'border-accent/60 bg-accent/10 text-ink font-medium'
                        : 'border-transparent text-soft hover:text-ink hover:bg-inset/60'
                    }`}
                  >
                    <Icon size={13} aria-hidden="true" />
                    <span>{TAB_META[id].label}</span>
                  </button>
                );
              })}
            </div>

            {/* Both the sensors table and the runs table can include revoked sensors. */}
            {(tab === 'sensors' || tab === 'history') && (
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
        </>
      )}

      {/*
        The tab components stay mounted in the same position in both layouts: their drawers (wizard, queue, rename,
        run, finding) must survive the switch from the first-run view to the dashboard when the first sensor is
        created mid-wizard. Each renders its panel only while active.
      */}

      {/* ── SENSORS & SETUP (drawers: add sensor wizard, queue scan, rename) ── */}
      <SensorsSetupTab
        data={data}
        overview={overview}
        active={!firstRun && tab === 'sensors'}
        isAdmin={isAdmin}
        suspended={suspended}
        zone={zone}
        wizard={wizard}
        header={
          <>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-xs mono text-soft">
                Plan limit: {overview.active_sensor_count} of {overview.max_sensors} sensors in use
              </p>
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
                {addSensorButton}
              </div>
            </div>
            <InstallPanel
              open={showDownloads}
              overview={overview}
              installTab={installTab}
              setInstallTab={setInstallTab}
            />
          </>
        }
      />

      {/* ── SCAN HISTORY (drawer: run detail) ─────────────────────────────── */}
      <ScanHistoryTab
        data={data}
        overview={overview}
        active={!firstRun && tab === 'history'}
        isAdmin={isAdmin}
        suspended={suspended}
        zone={zone}
      />

      {/* ── ISSUES (drawer: finding detail) ───────────────────────────────── */}
      <IssuesTab
        data={data}
        overview={overview}
        active={!firstRun && tab === 'issues'}
        isAdmin={isAdmin}
        suspended={suspended}
        zone={zone}
      />

      {/* ── DEVICES & SERVICES ────────────────────────────────────────────── */}
      <DevicesTab inventory={inventory} active={!firstRun && tab === 'devices'} zone={zone} />

      {/* ── CHECKS (also reachable from the first-run view) ───────────────── */}
      <ChecksTab overview={overview} active={tab === 'checks'} standalone={firstRun} />
    </div>
  );
}
