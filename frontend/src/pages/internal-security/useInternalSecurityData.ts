import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { humanError } from '../../components/ui/StatePanels';
import { useToast } from '../../components/Toast';
import { useAuth } from '../../lib/auth';
import {
  getNetworkInventory,
  getNetworkScannerOverview,
  getNetworkScanRun,
  listAdminNetworkSensors,
  listNetworkFindings,
  updateNetworkFinding,
  type NetworkFinding,
  type NetworkFindingCategory,
  type NetworkFindingSeverity,
  type NetworkFindingStatus,
  type NetworkFindingsResponse,
  type NetworkInventory,
  type NetworkRunDetail,
  type NetworkRunStatus,
  type NetworkScanRun,
  type NetworkScannerOverview,
  type NetworkSensor,
} from '../../lib/api';
import { isGrowthGate } from '../compliance/shared';
import { FINDINGS_PAGE_SIZE } from './shared';

/**
 * Data hook for Internal Security (/internal-security).
 *
 * Owns everything the page loads or polls: the overview, the per-sensor inventory, the findings list
 * (filters + pagination), and the run/finding detail drawers' selection (the poll refreshes an open
 * run and a finding status change patches it, so they cannot live inside one tab).
 *
 * The caller tells the hook what is on screen so the existing polling rules keep working:
 * 3s while a scan is running, 10s while scans are only queued, 5s while the enrollment wizard waits
 * for a new sensor, 30s otherwise while `idlePollActive` (the page passes true whenever a sensor exists,
 * because the summary strip, live scan panel and latest result now show on every tab).
 */

function sanitizeNoteForApi(raw: string): string | null {
  const collapsed = raw.replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '').replace(/\s{2,}/g, ' ').trim();
  return collapsed ? collapsed.slice(0, 500) : null;
}

const RUN_PROGRESS_RANK: Record<NetworkRunStatus, number> = {
  queued: 0,
  running: 1,
  completed: 2,
  failed: 2,
  cancelled: 2,
};

function isActiveRunStatus(status: NetworkRunStatus | undefined): boolean {
  return status === 'queued' || status === 'running';
}

export interface InternalSecurityDataOptions {
  /** The findings view is on screen: load findings, and reload them after a refresh or a status change. */
  findingsActive?: boolean;
  /** Sensor or run data is on screen: refresh every 30s while any sensor exists. */
  idlePollActive?: boolean;
  /** The enrollment wizard is waiting for a newly created sensor to connect: refresh every 5s. */
  enrollmentWaiting?: boolean;
}

export function useInternalSecurityData({
  findingsActive = false,
  idlePollActive = false,
  enrollmentWaiting = false,
}: InternalSecurityDataOptions = {}) {
  const { organization } = useAuth();
  const toast = useToast();

  const isAdmin = ['owner', 'admin'].includes((organization?.membership_role || 'member').toLowerCase());

  // Core data state
  const [overview, setOverview] = useState<NetworkScannerOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadErr, setLoadErr] = useState<unknown>(null);
  const [disabledFlag, setDisabledFlag] = useState(false);
  const [downgradedSensors, setDowngradedSensors] = useState<NetworkSensor[]>([]);
  const [inventory, setInventory] = useState<NetworkInventory | null>(null);
  // True once the first inventory request has settled (success or failure), so the page can tell
  // "still loading" from "unavailable" and pick its default tab only once.
  const [inventoryLoaded, setInventoryLoaded] = useState(false);

  // View toggles that the overview load reads or sets
  const [showDownloads, setShowDownloads] = useState(false);
  const [includeRevoked, setIncludeRevoked] = useState(false);

  // Findings tab state (debounced search + pagination)
  const [findingsData, setFindingsData] = useState<NetworkFindingsResponse | null>(null);
  const [findingsLoading, setFindingsLoading] = useState(false);
  // Message from the latest failed findings load; cleared by the next successful one.
  const [findingsError, setFindingsError] = useState<string | null>(null);
  const [fStatus, setFStatus] = useState<NetworkFindingStatus | 'all'>('open');
  const [fSeverity, setFSeverity] = useState<NetworkFindingSeverity | ''>('');
  const [fCategory, setFCategory] = useState<NetworkFindingCategory | ''>('');
  const [fSensorId, setFSensorId] = useState<string>('');
  const [fQueryInput, setFQueryInput] = useState<string>('');
  const [fQuery, setFQuery] = useState<string>('');
  const [fOffset, setFOffset] = useState<number>(0);

  // Run Detail drawer (never stacked behind Finding Detail — tracks returnToRunId cleanly)
  const [runDrawerId, setRunDrawerId] = useState<string | null>(null);
  const [runDetail, setRunDetail] = useState<NetworkRunDetail | null>(null);
  const [runDetailLoading, setRunDetailLoading] = useState(false);

  // Finding Detail drawer
  const [activeFinding, setActiveFinding] = useState<NetworkFinding | null>(null);
  const [returnToRunId, setReturnToRunId] = useState<string | null>(null);
  const [acceptNote, setAcceptNote] = useState('');
  const [updatingFinding, setUpdatingFinding] = useState(false);

  // Request sequence refs & one-time auto-open flag
  const overviewSeqRef = useRef(0);
  const overviewInFlightRef = useRef(false);
  const findingsSeqRef = useRef(0);
  const runSeqRef = useRef(0);
  const runInFlightRef = useRef(false);
  const runDetailStatusRef = useRef<NetworkRunStatus | null>(null);
  const initializedDownloadsRef = useRef(false);
  const overviewLoadedRef = useRef(false);
  const inventorySeqRef = useRef(0);
  const knownRunStatusRef = useRef<Map<string, NetworkRunStatus> | null>(null);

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

  // Per-sensor inventory is supplementary: it never sets loading/error state and never toasts.
  const loadInventory = useCallback(async () => {
    const seq = ++inventorySeqRef.current;
    try {
      const data = await getNetworkInventory();
      if (seq === inventorySeqRef.current) setInventory(data);
    } catch {
      // Keep the last good inventory; the rest of the page is unaffected.
    } finally {
      if (seq === inventorySeqRef.current) setInventoryLoaded(true);
    }
  }, []);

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
      setFindingsError(null);
    } catch (err) {
      if (seq !== findingsSeqRef.current) return;
      const message = humanError(err, 'Could not load internal network findings.');
      setFindingsError(message);
      toast(message);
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
  const openFindingsCount = overview?.summary.open_findings ?? 0;
  // Bumped whenever a run leaves queued/running (see the inventory effect below). total_runs only changes when a
  // run is queued, so without this the findings list would not refresh when a scan finishes on the Issues tab.
  const [runsFinishedTick, setRunsFinishedTick] = useState(0);

  useEffect(() => {
    void loadOverview(false);
  }, [loadOverview]);

  useEffect(() => {
    if (findingsActive && hasOverview) {
      void loadFindings();
    }
    // open_findings and runsFinishedTick: a finished scan (or a status change elsewhere) refreshes the list. A finding
    // status change already reloads findings itself, so it may fetch twice; the sequence ref keeps the latest response.
  }, [findingsActive, hasOverview, totalRunsCount, openFindingsCount, runsFinishedTick, loadFindings]);

  // Inventory: load once the overview is available (not when disabled or plan-gated).
  useEffect(() => {
    if (hasOverview) void loadInventory();
  }, [hasOverview, loadInventory]);

  // Inventory: refetch when the set of non-revoked sensors or any of their names changes (revoke, rename, new
  // sensor), so the tiles, latest-result card and Devices tab do not keep showing a sensor that is gone or renamed.
  // The initial value is skipped: the effect above already does the first load.
  const sensorsKey = useMemo(
    () =>
      (overview?.sensors ?? [])
        .filter(s => s.status !== 'revoked')
        .map(s => `${s.id}:${s.name}`)
        .sort()
        .join('|'),
    [overview],
  );
  const sensorsKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!hasOverview) return;
    const prev = sensorsKeyRef.current;
    sensorsKeyRef.current = sensorsKey;
    if (prev !== null && prev !== sensorsKey) void loadInventory();
  }, [hasOverview, sensorsKey, loadInventory]);

  // Only entries for sensors that are still present (not revoked) in the overview are shown, even before the
  // refetch above lands.
  const visibleInventory = useMemo<NetworkInventory | null>(() => {
    if (inventory === null || overview === null) return inventory;
    const live = new Set(overview.sensors.filter(s => s.status !== 'revoked').map(s => s.id));
    return { ...inventory, sensors: inventory.sensors.filter(e => live.has(e.sensor_id)) };
  }, [inventory, overview]);

  // Inventory: refetch whenever a run leaves queued/running. Statuses only move forward, so when the
  // overview and an open run detail disagree, the more advanced status wins. A run first seen already
  // finished (e.g. a CLI one-shot that started and ended between polls) also counts as a transition.
  // This can over-fire: toggling "Show revoked sensors" brings revoked sensors' finished runs into view, closing a
  // run drawer for a run outside `recent_runs` drops it from the map, and reload() may fetch the inventory and then
  // see a transition in the overview it just loaded. Every extra fetch is a harmless read: loadInventory's sequence
  // ref keeps only the latest response, so the worst case is one redundant request.
  useEffect(() => {
    const current = new Map<string, NetworkRunStatus>();
    const note = (run: NetworkScanRun) => {
      const prev = current.get(run.id);
      if (prev === undefined || RUN_PROGRESS_RANK[run.status] > RUN_PROGRESS_RANK[prev]) {
        current.set(run.id, run.status);
      }
    };
    overview?.recent_runs.forEach(note);
    if (runDetail) note(runDetail.run);

    const known = knownRunStatusRef.current;
    if (!hasOverview) return;
    knownRunStatusRef.current = current;
    if (known === null) return;

    let finished = false;
    for (const [id, status] of current) {
      if (isActiveRunStatus(status)) continue;
      const before = known.get(id);
      if (before === undefined || isActiveRunStatus(before)) finished = true;
    }
    for (const [id, status] of known) {
      if (isActiveRunStatus(status) && !current.has(id)) finished = true;
    }
    if (finished) {
      void loadInventory();
      setRunsFinishedTick(t => t + 1);
    }
  }, [overview, runDetail, hasOverview, loadInventory]);

  // Live auto-polling: 3s while a scan is running (real-time progress bar & event log), 10s while
  // scans are only queued (a queued run for an offline sensor can wait a long time), 5s while the
  // enrollment wizard waits for a new sensor, or 30s while sensors/runs are on screen.
  const waitingForEnrollment = enrollmentWaiting;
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
          : idlePollActive && (overview?.sensors.length ?? 0) > 0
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

  /**
   * Manual refresh (header REFRESH button): overview with a toast on failure, findings when shown, inventory.
   * The transition effect above may fetch the inventory a second time if the refreshed overview shows a run
   * that just finished; the later response wins, so the duplicate is harmless.
   */
  const reload = useCallback(async () => {
    const tasks: Promise<void>[] = [loadOverview(true, true)];
    if (findingsActive) tasks.push(loadFindings());
    tasks.push(loadInventory());
    await Promise.all(tasks);
  }, [loadOverview, findingsActive, loadFindings, loadInventory]);

  const openRunDetail = (runId: string) => {
    setActiveFinding(null);
    setReturnToRunId(null);
    setRunDrawerId(runId);
    void fetchRunDetail(runId, false);
  };

  const closeRunDetail = () => {
    setRunDrawerId(null);
    setRunDetail(null);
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
      if (findingsActive) void loadFindings();
    } catch (err) {
      toast(humanError(err, 'Could not update finding status.'));
    } finally {
      setUpdatingFinding(false);
    }
  };

  const gated = loadErr != null && isGrowthGate(loadErr);
  const error = loadErr != null && !gated ? humanError(loadErr, 'The Internal Security service did not respond.') : null;

  return {
    isAdmin,

    // Overview & page-level status
    overview,
    inventory: visibleInventory,
    /** The first inventory request has settled; `inventory` stays null after it only if that request failed. */
    inventoryLoaded,
    loading,
    refreshing,
    /** Human-readable load error (not set for the disabled or plan-gated states). */
    error,
    /** The feature is switched off in this environment (overview returned 404). */
    disabled: disabledFlag,
    /** The plan does not include Internal Security (overview returned 403). */
    gated,
    /** Admin-only list of previously deployed sensors, loaded while plan-gated. */
    downgradedSensors,
    loadOverview,
    loadInventory,
    reload,

    // View toggles tied to the overview load
    showDownloads,
    setShowDownloads,
    includeRevoked,
    setIncludeRevoked,

    // Findings list
    findingsData,
    findingsLoading,
    findingsError,
    fStatus,
    setFStatus,
    fSeverity,
    setFSeverity,
    fCategory,
    setFCategory,
    fSensorId,
    setFSensorId,
    fQueryInput,
    setFQueryInput,
    fOffset,
    setFOffset,
    loadFindings,

    // Run detail drawer
    runDrawerId,
    runDetail,
    runDetailLoading,
    fetchRunDetail,
    openRunDetail,
    closeRunDetail,

    // Finding detail drawer
    activeFinding,
    returnToRunId,
    acceptNote,
    setAcceptNote,
    updatingFinding,
    openFindingDetail,
    closeFindingDetail,
    handleFindingStatus,
  };
}

export type InternalSecurityData = ReturnType<typeof useInternalSecurityData>;
