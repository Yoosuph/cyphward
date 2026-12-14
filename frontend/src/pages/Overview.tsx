import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Lock, Play, RefreshCw, Sparkles } from 'lucide-react';
import { PageHead } from '../components/ui';
import { ErrorPanel } from '../components/ui/StatePanels';
import { OverviewSkeleton } from '../components/skeletons/RouteSkeleton';
import BoardReportModal from '../components/BoardReportModal';
import Modal from '../components/Modal';
import { useToast } from '../components/Toast';
import {
  getComplianceOverview,
  getDomains,
  getExecutiveSummary,
  listNetworkFindings,
  getNetworkScannerOverview,
  getOverview,
  getPostureOverview,
  launchScan,
  listReviewerGrants,
  type ComplianceOverview,
  type NetworkFinding,
  type NetworkScannerOverview,
  type PostureOverview,
  type ReviewerGrant,
} from '../lib/api';
import { writeGuard } from '../lib/suspension';
import { useOrgSuspended } from '../lib/useOrgSuspended';
import { useAuth } from '../lib/auth';
import { startTour, tourSeen } from '../lib/tour';
import { readPageCache, useRequestGuard, writePageCache } from '../lib/pageCache';
import { isGrowthGate } from './compliance/shared';
import type { Domain, ExecutiveSummary, OverviewData } from '../types';
import {
  attentionHeadline,
  buildActivity,
  buildAreaCards,
  buildAttentionItems,
  computeNextStep,
  formatRelativeAge,
  hasFullComplianceAccess,
  nextStepKey,
  normalizePlan,
  parseComplianceOverview,
  parseNetworkScannerOverview,
  parsePostureOverview,
  parseReviewerGrantList,
  planIncludesScaleModules,
  resolveEffectivePlan,
} from './overview/overviewModel';
import {
  AreaCardGrid,
  NeedsAttentionCard,
  NextStepStrip,
  RecentActivityCard,
} from './overview/OverviewSections';
import './overview/overview.css';

const SECONDARY_REFRESH_INTERVAL_MS = 60_000;
const FOCUS_REVALIDATE_THROTTLE_MS = 30_000;
const COLD_SECONDARY_WAIT_CAP_MS = 350;

export default function Overview() {
  // Paint the last-seen overview at once on revisit (no skeleton, no fade), then refresh it in place
  // so active scan progress stays current.
  const [paintedFromCache] = useState(() => readPageCache('overview:data') !== undefined);
  const [data, setData] = useState<OverviewData | null>(() => readPageCache<OverviewData>('overview:data') ?? null);
  const [loading, setLoading] = useState(() => !paintedFromCache);
  const [refreshFailed, setRefreshFailed] = useState(false);

  const primaryRequestId = useRef(0);
  const secondaryRequestId = useRef(0);
  const primaryInFlight = useRef(false);
  const secondaryInFlight = useRef(false);
  const hasLoadedOnce = useRef(false);
  const lastSecondaryAt = useRef(0);
  const lastFocusAt = useRef(0);
  const lastSecondaryHintPlan = useRef<string | null>(null);
  const lastEffectivePlan = useRef<string | null>(null);

  const [domains, setDomains] = useState<Domain[]>(() => readPageCache<Domain[]>('overview:domains') ?? []);
  const [domainsLoaded, setDomainsLoaded] = useState(() => readPageCache('overview:domains') !== undefined);
  const [selectedDomain, setSelectedDomain] = useState<string>(
    () => readPageCache<Domain[]>('overview:domains')?.find(d => d.verification_status === 'verified')?.id || '',
  );

  // Secondary cross-product summaries (cached per org session; always fail-soft).
  const [compliance, setCompliance] = useState<ComplianceOverview | null>(
    () => readPageCache<ComplianceOverview>('overview:compliance') ?? null,
  );
  const [network, setNetwork] = useState<NetworkScannerOverview | null>(
    () => readPageCache<NetworkScannerOverview>('overview:network') ?? null,
  );
  const [networkGated, setNetworkGated] = useState(false);
  const [posture, setPosture] = useState<PostureOverview | null>(
    () => readPageCache<PostureOverview>('overview:posture') ?? null,
  );
  const [postureGated, setPostureGated] = useState(false);
  // True once a round of area reads has finished: an area still missing then failed, rather than loading.
  const [secondarySettled, setSecondarySettled] = useState(false);
  const [grants, setGrants] = useState<ReviewerGrant[] | null>(
    () => readPageCache<ReviewerGrant[]>('overview:grants') ?? null,
  );
  const [internalFindings, setInternalFindings] = useState<NetworkFinding[] | null>(
    () => readPageCache<NetworkFinding[]>('overview:internal-findings') ?? null,
  );

  const [launching, setLaunching] = useState(false);
  const [scanModalOpen, setScanModalOpen] = useState(false);
  const [summaryModalOpen, setSummaryModalOpen] = useState(false);
  const [execSummary, setExecSummary] = useState<ExecutiveSummary | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);

  const { user, primaryDomain, organization: activeOrganization } = useAuth();
  const suspended = useOrgSuspended();
  const toast = useToast();
  const navigate = useNavigate();

  const role = activeOrganization?.membership_role || 'member';
  const isOwner = role === 'owner';
  const canManageDomains = role === 'owner' || role === 'admin';


  // First-run tour: only for a workspace that has never completed a scan, once per user.
  const tourChecked = useRef(false);
  const [tourDue, setTourDue] = useState(false);
  useEffect(() => {
    if (tourChecked.current || !data || !domainsLoaded || !user?.id) return;
    tourChecked.current = true;
    const hasCompleted = Boolean(data.assessed) || data.recent_scans.some(scan => scan.status === 'completed');
    if (!hasCompleted && !tourSeen(user.id)) setTourDue(true);
  }, [data, domainsLoaded, user?.id]);

  useEffect(() => {
    if (!tourDue) return;
    const id = setTimeout(startTour, 900);
    return () => clearTimeout(id);
  }, [tourDue]);

  const beginPrimaryLoad = useRequestGuard();
  const beginSecondaryLoad = useRequestGuard();
  const beginInternalLoad = useRequestGuard();

  // The worst open internal findings, for Needs attention. Only asked for when the plan includes them.
  const networkEntitled = Boolean(network?.entitled);
  const networkOpen = network?.summary.open_findings ?? 0;
  const networkLatestRun = network?.recent_runs?.[0]?.id ?? null;
  useEffect(() => {
    if (!networkEntitled || networkGated) return;
    const { ticket, isCurrent } = beginInternalLoad();
    listNetworkFindings({ status: 'open', limit: 5 })
      .then(res => {
        if (!isCurrent() || !Array.isArray(res?.findings)) return;
        setInternalFindings(res.findings);
        writePageCache('overview:internal-findings', res.findings, ticket);
      })
      .catch(() => { /* fail-soft: the internal card still shows its counts */ });
  }, [networkEntitled, networkOpen, networkLatestRun, networkGated, beginInternalLoad]);

  // A dismissed next step stays hidden, per user and organisation, until the step itself changes.
  const dismissStorageKey =
    user?.id && activeOrganization?.id ? `cyphward.overview.dismissedStep.${user.id}.${activeOrganization.id}` : null;
  const readDismissed = (key: string | null) => {
    if (!key) return null;
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  };
  const [dismissedStep, setDismissedStep] = useState<string | null>(() => readDismissed(dismissStorageKey));
  useEffect(() => {
    if (!dismissStorageKey) return;
    try {
      setDismissedStep(localStorage.getItem(dismissStorageKey));
    } catch {
      setDismissedStep(null);
    }
  }, [dismissStorageKey]);

  const loadSecondary = useCallback(
    async (planHint: string | null | undefined, recordHintPlan?: string | null) => {
      const secId = ++secondaryRequestId.current;
      secondaryInFlight.current = true;
      const { ticket, isCurrent } = beginSecondaryLoad();
      if (!isCurrent()) {
        if (secId === secondaryRequestId.current) secondaryInFlight.current = false;
        return;
      }

      const normalizedHint = normalizePlan(planHint);
      if (recordHintPlan !== undefined) {
        lastSecondaryHintPlan.current = normalizePlan(recordHintPlan);
      }

      try {
        // Always fetch `/compliance/overview` alongside because it carries the live
        // subscription-resolved plan (`compliance.plan`) and group locks.
        const compliancePromise = getComplianceOverview().catch(() => null);
        const scaleLikely = planIncludesScaleModules(normalizedHint);

        const networkPromise = scaleLikely
          ? getNetworkScannerOverview()
              .then(value => ({ value, gated: false }))
              .catch(err => ({ value: null, gated: isGrowthGate(err) }))
          : Promise.resolve({ value: null, gated: true });

        const posturePromise = scaleLikely
          ? getPostureOverview()
              .then(value => ({ value, gated: false }))
              .catch(err => ({ value: null, gated: isGrowthGate(err) }))
          : Promise.resolve({ value: null, gated: true });

        const grantsPromise =
          isOwner && normalizedHint !== 'starter'
            ? listReviewerGrants()
                .then(value => ({ value, gated: false }))
                .catch(err => ({ value: null, gated: isGrowthGate(err) }))
            : Promise.resolve({ value: null, gated: true });

        const [compRaw, netRes, postureRes, grantsRes] = await Promise.all([
          compliancePromise,
          networkPromise,
          posturePromise,
          grantsPromise,
        ]);

        if (secId !== secondaryRequestId.current || !isCurrent()) return;
        lastSecondaryAt.current = Date.now();

        const parsedComp = parseComplianceOverview(compRaw);
        if (parsedComp) {
          setCompliance(parsedComp);
          writePageCache('overview:compliance', parsedComp, ticket);
        }

        const effectivePlan = resolveEffectivePlan(planHint, parsedComp);
        const serverHasFullCompliance = hasFullComplianceAccess(effectivePlan, parsedComp);
        const serverHasScale = planIncludesScaleModules(effectivePlan);
        lastEffectivePlan.current = effectivePlan;

        const unlockedScale = serverHasScale && !scaleLikely;
        const unlockedGrants = isOwner && serverHasFullCompliance && normalizedHint === 'starter';

        // Apply network scanner state cleanly (skip premature lock flicker if we are about to
        // fetch newly unlocked Scale modules right below).
        if (!unlockedScale) {
          if (netRes.gated || !serverHasScale) {
            setNetwork(null);
            setNetworkGated(true);
          } else {
            setNetworkGated(false);
            const parsedNet = parseNetworkScannerOverview(netRes.value);
            if (parsedNet) {
              if (!parsedNet.entitled) {
                setNetwork(null);
                setNetworkGated(true);
              } else {
                setNetwork(parsedNet);
                writePageCache('overview:network', parsedNet, ticket);
              }
            }
          }

          if (postureRes.gated || !serverHasScale) {
            setPosture(null);
            setPostureGated(true);
          } else {
            setPostureGated(false);
            const parsedPosture = parsePostureOverview(postureRes.value);
            if (parsedPosture) {
              setPosture(parsedPosture);
              writePageCache('overview:posture', parsedPosture, ticket);
            }
          }
        }

        // Apply owner-only reviewer grants cleanly.
        if (!unlockedGrants) {
          if (!isOwner || grantsRes.gated || !serverHasFullCompliance) {
            setGrants(null);
          } else {
            const parsedGrants = parseReviewerGrantList(grantsRes.value);
            if (parsedGrants) {
              setGrants(parsedGrants.grants);
              writePageCache('overview:grants', parsedGrants.grants, ticket);
            }
          }
        }

        // If the subscription-resolved plan from `/compliance/overview` reveals higher entitlements
        // than `planHint` (e.g. upgraded to Scale or Growth while org cache still said Starter),
        // fetch the newly unlocked modules once.
        if (unlockedScale || unlockedGrants) {
          const [uNet, uPosture, uGrants] = await Promise.all([
            unlockedScale
              ? getNetworkScannerOverview()
                  .then(value => ({ value, gated: false }))
                  .catch(err => ({ value: null, gated: isGrowthGate(err) }))
              : Promise.resolve(null),
            unlockedScale
              ? getPostureOverview()
                  .then(value => ({ value, gated: false }))
                  .catch(err => ({ value: null, gated: isGrowthGate(err) }))
              : Promise.resolve(null),
            unlockedGrants
              ? listReviewerGrants()
                  .then(value => ({ value, gated: false }))
                  .catch(err => ({ value: null, gated: isGrowthGate(err) }))
              : Promise.resolve(null),
          ]);
          if (secId !== secondaryRequestId.current || !isCurrent()) return;

          if (uNet) {
            if (uNet.gated) {
              setNetwork(null);
              setNetworkGated(true);
            } else {
              setNetworkGated(false);
              const parsedNet = parseNetworkScannerOverview(uNet.value);
              if (parsedNet) {
                if (!parsedNet.entitled) {
                  setNetwork(null);
                  setNetworkGated(true);
                } else {
                  setNetwork(parsedNet);
                  writePageCache('overview:network', parsedNet, ticket);
                }
              }
            }
          }
          if (uPosture) {
            if (uPosture.gated) {
              setPosture(null);
              setPostureGated(true);
            } else {
              setPostureGated(false);
              const parsedPosture = parsePostureOverview(uPosture.value);
              if (parsedPosture) {
                setPosture(parsedPosture);
                writePageCache('overview:posture', parsedPosture, ticket);
              }
            }
          }
          if (uGrants) {
            if (uGrants.gated) {
              setGrants(null);
            } else {
              const parsedGrants = parseReviewerGrantList(uGrants.value);
              if (parsedGrants) {
                setGrants(parsedGrants.grants);
                writePageCache('overview:grants', parsedGrants.grants, ticket);
              }
            }
          }
        }
      } finally {
        if (secId === secondaryRequestId.current) {
          secondaryInFlight.current = false;
          if (isCurrent()) setSecondarySettled(true);
        }
      }
    },
    [beginSecondaryLoad, isOwner],
  );

  const loadData = useCallback(
    async (opts?: { forceSecondary?: boolean; background?: boolean }) => {
      // Never cancel an in-flight load from a background interval tick.
      if (opts?.background && primaryInFlight.current) return;

      const id = ++primaryRequestId.current;
      primaryInFlight.current = true;
      const { ticket, isCurrent, isLatest } = beginPrimaryLoad();
      if (!isCurrent()) {
        primaryInFlight.current = false;
        return;
      }

      const isCold = !hasLoadedOnce.current;
      const shouldRefreshSecondary =
        isCold ||
        Boolean(opts?.forceSecondary) ||
        (!secondaryInFlight.current && Date.now() - lastSecondaryAt.current >= SECONDARY_REFRESH_INTERVAL_MS);

      try {
        const planForFetch = lastEffectivePlan.current ?? activeOrganization?.plan;
        const secondaryTask = shouldRefreshSecondary
          ? loadSecondary(planForFetch, activeOrganization?.plan)
          : null;

        const [overviewRes, domainRes] = await Promise.allSettled([getOverview(), getDomains()]);

        // On cold load, briefly wait for fast secondary responses so the first paint lands
        // without layout shift, but never block the skeleton behind a slow secondary endpoint.
        if (isCold && secondaryTask) {
          await Promise.race([
            secondaryTask,
            new Promise<void>(resolve => setTimeout(resolve, COLD_SECONDARY_WAIT_CAP_MS)),
          ]);
        }

        if (id !== primaryRequestId.current || !isCurrent()) return;

        let resolvedPlan = activeOrganization?.plan;
        if (overviewRes.status === 'fulfilled' && overviewRes.value) {
          setData(overviewRes.value);
          writePageCache('overview:data', overviewRes.value, ticket);
          setRefreshFailed(false);
          hasLoadedOnce.current = true;
          resolvedPlan = overviewRes.value.organization?.plan ?? resolvedPlan;
        } else {
          setRefreshFailed(true);
        }

        if (domainRes.status === 'fulfilled') {
          setDomains(domainRes.value);
          writePageCache('overview:domains', domainRes.value, ticket);
          setDomainsLoaded(true);
          setSelectedDomain(current =>
            domainRes.value.some(d => d.id === current && d.verification_status === 'verified')
              ? current
              : domainRes.value.find(d => d.verification_status === 'verified')?.id || '',
          );
        }

        // Only trigger an extra secondary resync when `organizations.plan` itself differs from
        // the org-plan hint we already sent (never looping when `compliance.plan` differs from raw `organizations.plan`).
        const resolvedOrgTier = normalizePlan(resolvedPlan);
        if (
          resolvedPlan &&
          lastSecondaryHintPlan.current !== null &&
          resolvedOrgTier !== lastSecondaryHintPlan.current &&
          !secondaryInFlight.current
        ) {
          void loadSecondary(resolvedPlan, resolvedPlan);
        }
      } catch {
        if (id === primaryRequestId.current && isCurrent()) setRefreshFailed(true);
      } finally {
        if (id === primaryRequestId.current) primaryInFlight.current = false;
        if (id === primaryRequestId.current && isCurrent()) setLoading(false);
        else if (id === primaryRequestId.current && isLatest()) void loadData(opts);
      }
    },
    [activeOrganization?.plan, beginPrimaryLoad, loadSecondary],
  );

  useEffect(() => {
    void loadData({ forceSecondary: true });

    const onRefreshTick = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void loadData({ background: true });
    };

    const onForeground = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastFocusAt.current < FOCUS_REVALIDATE_THROTTLE_MS) return;
      lastFocusAt.current = now;
      void loadData({ background: true });
    };

    const onOnline = () => {
      lastFocusAt.current = Date.now();
      void loadData({ forceSecondary: true });
    };

    const interval = setInterval(onRefreshTick, 10_000);
    window.addEventListener('focus', onForeground);
    document.addEventListener('visibilitychange', onForeground);
    window.addEventListener('online', onOnline);
    return () => {
      ++primaryRequestId.current;
      ++secondaryRequestId.current;
      primaryInFlight.current = false;
      secondaryInFlight.current = false;
      clearInterval(interval);
      window.removeEventListener('focus', onForeground);
      document.removeEventListener('visibilitychange', onForeground);
      window.removeEventListener('online', onOnline);
    };
  }, [loadData]);

  const handleLaunchScan = async () => {
    setLaunching(true);
    try {
      const res = await launchScan(selectedDomain);
      toast(`Scan started for ${res.domain}.`);
      setScanModalOpen(false);
      navigate('/scans');
    } catch (err: any) {
      if (err.code === 'scan_already_active') {
        toast('A scan is already active for this domain. Opening scan history.');
        setScanModalOpen(false);
        navigate('/scans', { state: { scanId: err.scanId } });
        return;
      }
      toast(err.message || 'Failed to start scan');
    } finally {
      setLaunching(false);
    }
  };

  const handleOpenSummary = async () => {
    setSummaryModalOpen(true);
    setSummaryLoading(true);
    try {
      const sum = await getExecutiveSummary();
      if (sum) {
        setExecSummary(sum);
      } else {
        setSummaryModalOpen(false);
        toast('Executive summary is unavailable right now. Please try again shortly.');
      }
    } catch (err) {
      console.error('Executive summary error:', err);
      setSummaryModalOpen(false);
      toast('Executive summary is unavailable right now. Please try again shortly.');
    } finally {
      setSummaryLoading(false);
    }
  };

  const verifiedDomains = useMemo(
    () => domains.filter(d => d.verification_status === 'verified'),
    [domains],
  );
  const pendingDomain = useMemo(
    () => domains.find(d => d.verification_status === 'pending' || d.verification_status === 'failed'),
    [domains],
  );

  const nextStep = useMemo(() => {
    if (!data) return null;
    return computeNextStep({
      overview: data,
      domains,
      domainsLoaded,
      primaryDomainId: primaryDomain?.id,
      canManage: canManageDomains,
      isOwner,
      compliance,
      network: networkGated ? null : network,
      posture: postureGated ? null : posture,
      grants: isOwner ? grants : null,
    });
  }, [
    data,
    domains,
    domainsLoaded,
    primaryDomain?.id,
    canManageDomains,
    isOwner,
    compliance,
    network,
    networkGated,
    posture,
    postureGated,
    grants,
  ]);

  const nowMs = Date.now();
  // Before the area reads return (e.g. a cached revisit), a plan without Scale shows its locked cards straight away.
  const scaleUnknownLocked = !planIncludesScaleModules(lastEffectivePlan.current ?? activeOrganization?.plan);
  const networkLocked = networkGated || (!network && scaleUnknownLocked);
  const postureLocked = postureGated || (!posture && scaleUnknownLocked);
  const internalShown = networkLocked ? null : internalFindings;
  const fullCompliance = hasFullComplianceAccess(
    resolveEffectivePlan(lastEffectivePlan.current ?? activeOrganization?.plan, compliance),
    compliance,
  );
  const attention = data
    ? buildAttentionItems({
        overview: data,
        network: networkLocked ? null : network,
        posture: postureLocked ? null : posture,
        internalFindings: internalShown,
        compliance,
        fullCompliance,
      })
    : null;
  const stepVisible = nextStep && nextStepKey(nextStep) !== dismissedStep ? nextStep : null;
  const dismissStep = () => {
    if (!nextStep) return;
    const key = nextStepKey(nextStep);
    setDismissedStep(key);
    try {
      if (dismissStorageKey) localStorage.setItem(dismissStorageKey, key);
    } catch {
      /* private mode: the dismissal lasts for this visit only */
    }
  };

  if (loading && !data) {
    return <OverviewSkeleton />;
  }

  if (!data) {
    return (
      <div className="ov-page content-fade-in space-y-6">
        <PageHead title="Overview" note="Your security & NDPA posture." />
        <ErrorPanel
          title="We could not load your security overview"
          message="Cyphward did not respond. Try again, or wait: this page checks again every few seconds."
          onRetry={() => {
            setLoading(true);
            void loadData({ forceSecondary: true });
          }}
          retrying={loading}
        />
      </div>
    );
  }

  const verifiedCount = data.organization.verified_domains_count ?? verifiedDomains.length;
  const lastScanAt = data.assessment?.completed_at ?? data.recent_scans.find(s => s.status === 'completed')?.completed_at ?? null;
  const headMeta = [
    `${verifiedCount} verified ${verifiedCount === 1 ? 'domain' : 'domains'}`,
    lastScanAt ? `last scan ${formatRelativeAge(lastScanAt, nowMs).toLowerCase()}` : null,
  ].filter(Boolean).join(' · ');

  return (
    <div className={`ov-page space-y-4${paintedFromCache ? '' : ' content-fade-in'}`}>
      <PageHead
        title={data.organization.name}
        note={
          <>
            <span className="block">{attentionHeadline(attention?.urgent ?? 0, attention?.total ?? 0)}</span>
            <span className="block">{headMeta}</span>
          </>
        }
        actions={
          <>
            <button
              type="button"
              onClick={() => void loadData({ forceSecondary: true })}
              aria-label="Refresh"
              title="Refresh"
              className="flex items-center justify-center gap-2 px-3 py-2 rounded text-xs mono border border-line bg-raised hover:border-line-strong hover:text-ink transition-colors min-h-[38px] btn-tactile"
            >
              <RefreshCw size={14} aria-hidden="true" /> <span className="sm:hidden">REFRESH</span>
            </button>

            <button
              type="button"
              onClick={handleOpenSummary}
              className="flex items-center justify-center gap-2 px-3.5 py-2 rounded text-xs mono border border-line bg-raised hover:border-line-strong hover:text-ink transition-colors min-h-[38px] btn-tactile"
            >
              <Sparkles size={14} className="text-accent" aria-hidden="true" />
              <span>GENERATE BOARD REPORT</span>
            </button>

            <button
              type="button"
              data-tour="start-scan"
              data-write="scan-launch"
              onClick={() =>
                !domainsLoaded
                  ? navigate('/scans')
                  : verifiedDomains.length
                  ? setScanModalOpen(true)
                  : navigate(pendingDomain ? '/domains' : '/onboarding/add-domain')
              }
              {...writeGuard(suspended, !canManageDomains)}
              className="btn btn-solid flex items-center justify-center gap-2 px-4 py-2 rounded text-xs mono font-medium disabled:opacity-50 min-h-[38px] btn-tactile"
            >
              <Play size={13} fill="currentColor" aria-hidden="true" />
              <span>
                {!canManageDomains
                  ? 'WAITING FOR ADMIN'
                  : !domainsLoaded || verifiedDomains.length
                  ? 'START SCAN'
                  : pendingDomain
                  ? 'VERIFY DOMAIN'
                  : 'ADD DOMAIN'}
              </span>
            </button>
          </>
        }
      />

      {refreshFailed && (
        <p role="status" className="text-xs" style={{ color: 'var(--accent-ink)' }}>
          Couldn&apos;t refresh. Showing the last loaded data.{' '}
          <button
            type="button"
            className="underline"
            onClick={() => void loadData({ forceSecondary: true })}
          >
            Try again
          </button>
        </p>
      )}

      <NextStepStrip
        step={stepVisible}
        onOpenScanModal={() => setScanModalOpen(true)}
        onStartTour={startTour}
        onDismiss={dismissStep}
      />

      <AreaCardGrid
        data={data}
        cards={buildAreaCards({
          overview: data,
          network,
          networkGated: networkLocked,
          posture,
          postureGated: postureLocked,
          compliance,
          grants: isOwner ? grants : null,
          nowMs,
          fullCompliance,
          settled: secondarySettled,
        })}
      />

      <div className="ov-columns">
        <NeedsAttentionCard items={attention?.items ?? []} total={attention?.total ?? 0} />
        <RecentActivityCard
          items={buildActivity({
            scans: data.recent_scans,
            posture: postureLocked ? null : posture,
            network: networkLocked ? null : network,
          })}
          nowMs={nowMs}
        />
      </div>

      {/* Launch Scan Modal */}
      <Modal
        open={scanModalOpen}
        onClose={() => setScanModalOpen(false)}
        title="Start security scan"
        icon={<Play size={16} />}
        maxWidth="max-w-md"
      >
        <p className="text-xs text-soft leading-relaxed">
          This starts an automated security scan: public records → DNS settings → website
          response → open ports → SSL/TLS → security checks → known vulnerabilities → tidy
          up results → security score → AI summary.
        </p>

        <div className="space-y-1.5 pt-2">
          <label htmlFor="scan-domain" className="text-xs mono text-soft">
            CHOOSE A DOMAIN
          </label>
          <select
            id="scan-domain"
            value={selectedDomain}
            onChange={e => setSelectedDomain(e.target.value)}
            className="app-form-control w-full bg-inset border border-line rounded px-3 py-2 text-xs mono text-ink focus:outline-none focus:border-accent"
          >
            {verifiedDomains.map(d => (
              <option key={d.id} value={d.id}>
                {d.domain} ({d.verification_status.toUpperCase()})
              </option>
            ))}
          </select>
        </div>

        <div className="p-3 bg-inset/50 rounded border border-line text-[11px] mono text-soft space-y-1">
          <div className="flex items-center gap-1.5 text-ink font-medium">
            <Lock size={12} className="text-ok" aria-hidden="true" /> Only your verified domains
          </div>
          <p>We only scan domains you own and have confirmed with a DNS TXT record.</p>
        </div>

        <div className="flex justify-end gap-3 pt-2">
          <button
            type="button"
            onClick={() => setScanModalOpen(false)}
            className="px-3.5 py-1.5 rounded text-xs mono border border-line hover:bg-inset text-soft btn-tactile"
          >
            Cancel
          </button>
          <button
            type="button"
            {...writeGuard(suspended, launching || !selectedDomain)}
            onClick={handleLaunchScan}
            className="btn btn-solid px-4 py-1.5 rounded text-xs mono font-medium disabled:opacity-50 flex items-center gap-2 btn-tactile"
          >
            {launching ? (
              <>
                <RefreshCw size={13} className="animate-spin" aria-hidden="true" /> Starting...
              </>
            ) : (
              <>
                <Play size={13} fill="currentColor" aria-hidden="true" /> Start scan
              </>
            )}
          </button>
        </div>
      </Modal>

      {/* AI Executive Summary Modal */}
      <BoardReportModal
        open={summaryModalOpen}
        onClose={() => setSummaryModalOpen(false)}
        loading={summaryLoading}
        summary={execSummary}
      />
    </div>
  );
}
