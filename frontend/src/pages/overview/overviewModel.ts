import type {
  ComplianceOverview,
  NetworkFinding,
  NetworkScannerOverview,
  PostureOverview,
  ReviewerGrant,
  ReviewerGrantList,
} from '../../lib/api';
import type { Domain, OverviewData, Scan } from '../../types';

export type PlanTier = 'starter' | 'growth' | 'scale' | 'enterprise';

const LEGACY_GROWTH_PLANS = new Set([
  'growth',
  'sovereign',
  'enterprise defense',
  'enterprise_defense',
  'professional',
  'pro',
  'business',
]);

export function normalizePlan(plan?: string | null): PlanTier {
  const p = String(plan || '').trim().toLowerCase();
  if (p === 'enterprise') return 'enterprise';
  if (p === 'scale') return 'scale';
  if (LEGACY_GROWTH_PLANS.has(p)) return 'growth';
  return 'starter';
}

export function planIncludesFullCompliance(plan?: string | null): boolean {
  return normalizePlan(plan) !== 'starter';
}

export function planIncludesScaleModules(plan?: string | null): boolean {
  const tier = normalizePlan(plan);
  return tier === 'scale' || tier === 'enterprise';
}

/**
 * Resolves the effective plan tier, preferring the subscription-backed plan from
 * `/compliance/overview` over the raw `organizations.plan` field when available.
 */
export function resolveEffectivePlan(
  orgPlan?: string | null,
  compliance?: ComplianceOverview | null,
): PlanTier {
  if (compliance && typeof compliance.plan === 'string' && compliance.plan.trim()) {
    return normalizePlan(compliance.plan);
  }
  return normalizePlan(orgPlan);
}

export function hasFullComplianceAccess(
  effectivePlan: PlanTier,
  compliance?: ComplianceOverview | null,
): boolean {
  if (compliance && Array.isArray(compliance.groups) && compliance.groups.length > 0) {
    return !compliance.groups.some(g => Boolean(g.locked));
  }
  return planIncludesFullCompliance(effectivePlan);
}

/**
 * Defensive runtime guards for secondary Overview endpoints.
 * Mock harnesses or degraded gateways may return unexpected shapes (e.g. a wildcard
 * `/overview` handler returning the external overview payload for `/posture/overview`).
 */
export function parseComplianceOverview(raw: unknown): ComplianceOverview | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<ComplianceOverview>;
  if (
    !obj.readiness ||
    typeof obj.readiness !== 'object' ||
    typeof obj.readiness.applicable !== 'number' ||
    typeof obj.readiness.with_evidence !== 'number' ||
    typeof obj.readiness.present !== 'number' ||
    typeof obj.readiness.gap !== 'number' ||
    !Array.isArray(obj.groups)
  ) {
    return null;
  }
  return obj as ComplianceOverview;
}

export function parseNetworkScannerOverview(raw: unknown): NetworkScannerOverview | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<NetworkScannerOverview>;
  if (
    typeof obj.entitled !== 'boolean' ||
    !obj.summary ||
    typeof obj.summary !== 'object' ||
    typeof obj.summary.sensors_total !== 'number' ||
    typeof obj.summary.sensors_online !== 'number' ||
    typeof obj.summary.open_findings !== 'number' ||
    typeof obj.summary.critical_findings !== 'number' ||
    !Array.isArray(obj.sensors) ||
    !Array.isArray(obj.recent_runs)
  ) {
    return null;
  }
  return obj as NetworkScannerOverview;
}

export function parsePostureOverview(raw: unknown): PostureOverview | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<PostureOverview>;
  if (
    !obj.summary ||
    typeof obj.summary !== 'object' ||
    typeof obj.summary.pass !== 'number' ||
    typeof obj.summary.fail !== 'number' ||
    typeof obj.summary.total !== 'number' ||
    typeof obj.summary.active_connections !== 'number' ||
    !Array.isArray(obj.connections)
  ) {
    return null;
  }
  return obj as PostureOverview;
}

export function parseReviewerGrantList(raw: unknown): ReviewerGrantList | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<ReviewerGrantList>;
  if (!Array.isArray(obj.grants)) return null;
  return obj as ReviewerGrantList;
}

export interface NextStepAction {
  mode: 'onboarding' | 'priority';
  eyebrow: string;
  title: string;
  detail: string;
  ctaLabel?: string;
  ctaKind?: 'navigate' | 'open_scan_modal';
  ctaTo?: string;
  adminOnlyNote?: boolean;
  progressDone?: number;
  progressTotal?: number;
}

export interface NextStepInput {
  overview: OverviewData;
  domains: Domain[];
  domainsLoaded: boolean;
  primaryDomainId?: string | null;
  canManage: boolean;
  isOwner: boolean;
  compliance: ComplianceOverview | null;
  network: NetworkScannerOverview | null;
  posture: PostureOverview | null;
  grants: ReviewerGrant[] | null;
  nowMs?: number;
}

export function computeNextStep(input: NextStepInput): NextStepAction | null {
  const {
    overview,
    domains,
    domainsLoaded,
    primaryDomainId,
    canManage,
    isOwner,
    compliance,
    network,
    posture,
    grants,
    nowMs = Date.now(),
  } = input;

  const verifiedDomains = domains.filter(d => d.verification_status === 'verified');
  const pendingDomain = domains.find(d => d.verification_status === 'pending' || d.verification_status === 'failed');
  const hasAnyScan = overview.recent_scans.length > 0;
  // Rely on `overview.assessed` as well as `recent_scans` (capped at 5) so an established org whose
  // latest 5 scans failed/cancelled never falls back to first-run onboarding.
  const hasCompletedScan =
    Boolean(overview.assessed) || overview.recent_scans.some(s => s.status === 'completed');
  const hasActiveScan = overview.recent_scans.some(s => s.status === 'queued' || s.status === 'running');

  // 1. First-run onboarding progression until the workspace has its first completed scan.
  if (domainsLoaded && !hasCompletedScan) {
    const stepsDone =
      1 + // workspace created
      (domains.length > 0 ? 1 : 0) +
      (verifiedDomains.length > 0 ? 1 : 0) +
      (hasAnyScan ? 1 : 0);

    if (domains.length === 0) {
      return {
        mode: 'onboarding',
        eyebrow: `GETTING STARTED · ${stepsDone} OF 5 DONE`,
        title: 'Get your first security score',
        detail: 'Add your primary domain (for example, example.com) to begin.',
        ctaLabel: canManage ? 'ADD DOMAIN' : undefined,
        ctaKind: 'navigate',
        ctaTo: '/onboarding/add-domain',
        adminOnlyNote: !canManage,
        progressDone: stepsDone,
        progressTotal: 5,
      };
    }

    if (verifiedDomains.length === 0) {
      const verifyTarget =
        pendingDomain && primaryDomainId === pendingDomain.id ? '/onboarding/verify-domain' : '/domains';
      return {
        mode: 'onboarding',
        eyebrow: `GETTING STARTED · ${stepsDone} OF 5 DONE`,
        title: 'Get your first security score',
        detail: pendingDomain
          ? `Add one DNS TXT record for ${pendingDomain.domain}. Nothing is scanned before that.`
          : 'Add one DNS TXT record to verify your domain. Nothing is scanned before that.',
        ctaLabel: canManage ? 'VERIFY DOMAIN' : undefined,
        ctaKind: 'navigate',
        ctaTo: verifyTarget,
        adminOnlyNote: !canManage,
        progressDone: stepsDone,
        progressTotal: 5,
      };
    }

    if (!hasAnyScan) {
      return {
        mode: 'onboarding',
        eyebrow: `GETTING STARTED · ${stepsDone} OF 5 DONE`,
        title: 'Get your first security score',
        detail: 'Run your first scan. Usually takes 30–45 minutes; you can leave this page while it runs.',
        ctaLabel: canManage ? 'START SCAN' : undefined,
        ctaKind: 'open_scan_modal',
        adminOnlyNote: !canManage,
        progressDone: stepsDone,
        progressTotal: 5,
      };
    }

    return {
      mode: 'onboarding',
      eyebrow: `GETTING STARTED · ${stepsDone} OF 5 DONE`,
      title: 'Get your first security score',
      detail: hasActiveScan
        ? 'Your first scan is running. Results appear here when it finishes.'
        : 'Open your scans to check progress and review what was checked.',
      ctaLabel: 'OPEN SCANS',
      ctaKind: 'navigate',
      ctaTo: '/scans',
      progressDone: stepsDone,
      progressTotal: 5,
    };
  }

  // 2. Active workspace priority action: pick the single most impactful next step.
  const criticalExternal = overview.counts?.critical ?? 0;
  if (criticalExternal > 0) {
    const noun = criticalExternal === 1 ? 'issue' : 'issues';
    const topNegative = overview.factors.find(f => f.type !== 'positive')?.label;
    return {
      mode: 'priority',
      eyebrow: 'NEXT STEP · PRIORITY ACTION',
      title: `Fix ${criticalExternal} critical external ${noun}`,
      detail: topNegative
        ? `${topNegative}. Fixing critical findings first has the largest impact on your posture.`
        : 'Review and remediate critical external findings before your next review.',
      ctaLabel: 'Review critical issues',
      ctaKind: 'navigate',
      ctaTo: '/findings?severity=critical',
    };
  }

  const criticalInternal = network?.entitled ? network.summary.critical_findings : 0;
  if (criticalInternal > 0) {
    const noun = criticalInternal === 1 ? 'finding' : 'findings';
    return {
      mode: 'priority',
      eyebrow: 'NEXT STEP · INTERNAL SECURITY',
      title: `Review ${criticalInternal} critical internal network ${noun}`,
      detail: 'Your internal network sensor flagged high-impact exposure inside your LAN.',
      ctaLabel: 'Open internal security',
      ctaKind: 'navigate',
      ctaTo: '/internal-security',
    };
  }

  if (domainsLoaded && pendingDomain && canManage) {
    return {
      mode: 'priority',
      eyebrow: 'NEXT STEP · DOMAIN COVERAGE',
      title: `Verify ${pendingDomain.domain} to include it in your score`,
      detail: 'Add one DNS TXT record so Cyphward can assess every domain in your workspace.',
      ctaLabel: 'Verify domain',
      ctaKind: 'navigate',
      ctaTo: '/domains',
    };
  }

  const cloudFailing = posture?.summary?.fail ?? 0;
  if (cloudFailing > 0) {
    const noun = cloudFailing === 1 ? 'check' : 'checks';
    return {
      mode: 'priority',
      eyebrow: 'NEXT STEP · CLOUD SECURITY',
      title: `Review ${cloudFailing} failing cloud security ${noun}`,
      detail: 'Connected AWS or Microsoft 365 checks recorded configuration gaps to address.',
      ctaLabel: 'Open cloud security',
      ctaKind: 'navigate',
      ctaTo: '/cloud-security',
    };
  }

  const complianceGaps = compliance?.readiness?.gap ?? 0;
  if (complianceGaps > 0) {
    const noun = complianceGaps === 1 ? 'requirement' : 'requirements';
    return {
      mode: 'priority',
      eyebrow: 'NEXT STEP · NDPA READINESS',
      title: `Address ${complianceGaps} NDPA ${noun} with recorded gaps`,
      detail: 'Open findings or missing controls are linked to your NDPA readiness register.',
      ctaLabel: 'Review gaps',
      ctaKind: 'navigate',
      ctaTo: '/comply',
    };
  }

  const effectivePlan = resolveEffectivePlan(overview.organization?.plan, compliance);
  const fullCompliance = hasFullComplianceAccess(effectivePlan, compliance);
  const awaitingInput = compliance?.readiness?.awaiting_input ?? 0;
  if (fullCompliance && awaitingInput > 0) {
    const noun = awaitingInput === 1 ? 'requirement' : 'requirements';
    return {
      mode: 'priority',
      eyebrow: 'NEXT STEP · NDPA READINESS',
      title: `Complete your NDPA questions (${awaitingInput} ${noun} awaiting input)`,
      detail: 'Record your governance practices and assign evidence owners to build your review pack.',
      ctaLabel: 'Answer questions',
      ctaKind: 'navigate',
      ctaTo: '/comply?section=questions',
    };
  }

  if (fullCompliance && isOwner && grants !== null) {
    const activeGrant = summarizeReviewerGrant(grants, nowMs);
    if (!activeGrant && (compliance?.readiness?.with_evidence ?? 0) > 0) {
      return {
        mode: 'priority',
        eyebrow: 'NEXT STEP · PRACTITIONER REVIEW',
        title: 'Invite your DPCO or outsourced DPO to review your evidence',
        detail: 'Grant time-limited, read-only access to your NDPA readiness register when ready.',
        ctaLabel: 'Manage reviewer access',
        ctaKind: 'navigate',
        ctaTo: '/comply?section=reviewers',
      };
    }
  }

  return null;
}

export interface ComplianceGroupRow {
  key: string;
  title: string;
  present: number;
  gap: number;
  notAssessed: number;
  awaitingInput: number;
  withEvidence: number;
  applicable: number;
  locked: boolean;
}

/**
 * Selects up to `limit` high-signal compliance groups for the Overview card,
 * prioritizing unlocked groups with recorded gaps or evidence while keeping stable register order.
 */
export function summarizeComplianceGroups(
  compliance: ComplianceOverview | null,
  limit = 5,
): { rows: ComplianceGroupRow[]; hiddenCount: number; lockedCount: number } {
  if (!compliance || !Array.isArray(compliance.groups) || compliance.groups.length === 0) {
    return { rows: [], hiddenCount: 0, lockedCount: 0 };
  }

  const mapped: ComplianceGroupRow[] = compliance.groups.map(g => {
    const present = g.counts?.present ?? 0;
    const gap = g.counts?.gap ?? 0;
    const notAssessed = g.counts?.not_assessed ?? 0;
    const awaitingInput = g.counts?.awaiting_input ?? 0;
    const withEvidence = Math.max(
      typeof g.counts?.with_evidence === 'number' ? g.counts.with_evidence : 0,
      present + gap,
    );
    const applicable =
      typeof g.counts?.applicable === 'number' && g.counts.applicable >= 0
        ? g.counts.applicable
        : g.requirement_count ?? present + gap + notAssessed + awaitingInput;
    return {
      key: g.key,
      title: g.title,
      present,
      gap,
      notAssessed,
      awaitingInput,
      withEvidence,
      applicable,
      locked: Boolean(g.locked),
    };
  });

  const unlocked = mapped.filter(g => !g.locked);
  const locked = mapped.filter(g => g.locked);

  if (unlocked.length === 0 && locked.length > 0) {
    return { rows: [], hiddenCount: 0, lockedCount: locked.length };
  }

  if (unlocked.length > 0 && locked.length > 0) {
    const shown = unlocked.slice(0, limit);
    return {
      rows: shown,
      hiddenCount: Math.max(0, unlocked.length - shown.length),
      lockedCount: locked.length,
    };
  }

  // On Growth/Scale/Enterprise, pick the top `limit` groups by signal (gaps first, then evidence,
  // then register order), then restore natural register order for clean visual scanning.
  const ranked = unlocked
    .map((row, idx) => ({ row, idx }))
    .sort((a, b) => {
      const scoreA = (a.row.gap > 0 ? 1000 : 0) + (a.row.withEvidence > 0 ? 100 : 0) + a.row.applicable;
      const scoreB = (b.row.gap > 0 ? 1000 : 0) + (b.row.withEvidence > 0 ? 100 : 0) + b.row.applicable;
      if (scoreB !== scoreA) return scoreB - scoreA;
      return a.idx - b.idx;
    })
    .slice(0, limit)
    .sort((a, b) => a.idx - b.idx)
    .map(item => item.row);

  return {
    rows: ranked,
    hiddenCount: Math.max(0, unlocked.length - ranked.length),
    lockedCount: 0,
  };
}

export interface ReviewerGrantSummary {
  state: 'active' | 'pending';
  label: string;
  firmOrName: string;
}

export function summarizeReviewerGrant(
  grants: ReviewerGrant[] | null | undefined,
  nowMs = Date.now(),
): ReviewerGrantSummary | null {
  if (!Array.isArray(grants) || grants.length === 0) return null;

  const active = grants
    .filter(g => g.status === 'active' && g.expires_at)
    .map(g => ({ g, exp: Date.parse(g.expires_at) }))
    .filter(x => Number.isFinite(x.exp) && x.exp > nowMs)
    .sort((a, b) => a.exp - b.exp);

  if (active.length > 0) {
    const soonest = active[0];
    const diffMs = soonest.exp - nowMs;
    const daysLeft =
      typeof soonest.g.days_left === 'number'
        ? Math.max(0, soonest.g.days_left)
        : Math.max(0, Math.ceil(diffMs / 86_400_000));
    const who = soonest.g.firm_name || soonest.g.reviewer_email;
    const endsText =
      daysLeft <= 0
        ? 'ends today'
        : daysLeft === 1
        ? 'ends in 1 day'
        : `ends in ${daysLeft} days`;
    return {
      state: 'active',
      label: `DPCO reviewer access · ${endsText}`,
      firmOrName: who,
    };
  }

  const pending = grants.find(g => g.status === 'pending');
  if (pending) {
    return {
      state: 'pending',
      label: 'DPCO reviewer invitation pending',
      firmOrName: pending.firm_name || pending.reviewer_email,
    };
  }

  return null;
}

export function latestCloudCheckTime(posture: PostureOverview | null): string | null {
  if (!posture) return null;
  let latestMs = -1;
  let latestIso: string | null = null;
  for (const conn of posture.connections || []) {
    const candidate = conn.last_collected_at || conn.last_tested_at;
    if (!candidate) continue;
    const ms = Date.parse(candidate);
    if (Number.isFinite(ms) && ms > latestMs) {
      latestMs = ms;
      latestIso = candidate;
    }
  }
  if (!latestIso) {
    for (const chk of posture.checks || []) {
      const candidate = chk.observed_at || chk.created_at;
      if (!candidate) continue;
      const ms = Date.parse(candidate);
      if (Number.isFinite(ms) && ms > latestMs) {
        latestMs = ms;
        latestIso = candidate;
      }
    }
  }
  return latestIso;
}

export interface InternalScanSummary {
  completedAt: string | null;
  hasCompleted: boolean;
  liveHosts: number;
  running: boolean;
  latestNonCompletedStatus: 'failed' | 'cancelled' | null;
}

export function latestInternalScan(network: NetworkScannerOverview | null): InternalScanSummary {
  if (!network || !Array.isArray(network.recent_runs) || network.recent_runs.length === 0) {
    return {
      completedAt: null,
      hasCompleted: false,
      liveHosts: 0,
      running: false,
      latestNonCompletedStatus: null,
    };
  }
  const running = network.recent_runs.some(r => r.status === 'running' || r.status === 'queued');
  const latestCompleted = network.recent_runs.find(r => r.status === 'completed') || null;
  const newest = network.recent_runs[0];
  const latestNonCompletedStatus =
    newest && (newest.status === 'failed' || newest.status === 'cancelled')
      ? newest.status
      : null;

  return {
    completedAt: latestCompleted?.completed_at || latestCompleted?.started_at || null,
    hasCompleted: Boolean(latestCompleted),
    liveHosts: latestCompleted?.hosts_discovered ?? 0,
    running,
    latestNonCompletedStatus,
  };
}

export function formatRelativeAge(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return 'Not run yet';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return 'Not run yet';
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 14) return `${diffDays}d ago`;
  return new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}


// ---- Balanced Overview (2026-12-14): every area weighted equally; urgency decides what stands out ----

export type AreaKey = 'external' | 'internal' | 'cloud' | 'compliance';
export type AttentionSeverity = 'critical' | 'high' | 'medium' | 'low' | 'gap' | 'todo';

export interface AttentionItem {
  key: string;
  area: AreaKey;
  severity: AttentionSeverity;
  title: string;
  detail: string;
  to: string;
}

const ATTENTION_RANK: Record<AttentionSeverity, number> = { critical: 0, high: 1, gap: 2, medium: 3, low: 4, todo: 5 };
const AREA_RANK: Record<AreaKey, number> = { external: 0, cloud: 1, internal: 2, compliance: 3 };
const ATTENTION_LIMIT = 5;

export const SCAN_STAGES = [
  'discovery', 'dns', 'http', 'ports', 'tls', 'nuclei', 'security_checks', 'normalization', 'scoring', 'ai_analysis',
] as const;

const PROVIDER_LABEL: Record<string, string> = { aws: 'AWS', microsoft_365: 'Microsoft 365' };
const providerLabel = (p: string) => PROVIDER_LABEL[p] ?? p;

/** Severity from a factor's impact text ("60 risk pts"), for payloads from before factors carried severity. */
export function severityFromImpact(impact: string): 'critical' | 'high' | 'medium' | 'low' {
  const pts = Math.abs(parseFloat(String(impact).replace(/[^0-9.\-]/g, '')) || 0);
  if (pts >= 60) return 'critical';
  if (pts >= 20) return 'high';
  if (pts >= 5) return 'medium';
  return 'low';
}

function toAttentionSeverity(raw: string | null | undefined): AttentionSeverity | null {
  const v = (raw || '').toLowerCase();
  return v === 'critical' || v === 'high' || v === 'medium' || v === 'low' ? v : null;
}

export function buildAttentionItems(input: {
  overview: OverviewData;
  network: NetworkScannerOverview | null;
  posture: PostureOverview | null;
  internalFindings: NetworkFinding[] | null;
  compliance: ComplianceOverview | null;
  /** The questionnaire is open on this plan (Growth and up): only then are unanswered questions listed. */
  fullCompliance?: boolean;
}): { items: AttentionItem[]; total: number; urgent: number } {
  const all: AttentionItem[] = [];

  (input.overview.factors || []).forEach((f, i) => {
    if (f.type !== 'negative') return;
    const named = toAttentionSeverity(f.severity);
    const severity = named ?? ((f.severity || '').toLowerCase() === 'info' ? null : severityFromImpact(f.impact));
    if (!severity) return;
    const pts = Math.abs(parseFloat(String(f.impact).replace(/[^0-9.\-]/g, '')) || 0);
    all.push({
      key: `external:${f.finding_id ?? i}`,
      area: 'external',
      severity,
      title: f.label,
      detail: pts ? `${pts} risk points` : 'External scan',
      to: '/findings',
    });
  });

  for (const c of input.posture?.checks || []) {
    if (c.status !== 'fail') continue;
    const severity = toAttentionSeverity(c.severity);
    if (!severity) continue;
    const resources = c.resources_failing ? ` · ${c.resources_failing} ${c.resources_failing === 1 ? 'resource' : 'resources'}` : '';
    all.push({ key: `cloud:${c.id}`, area: 'cloud', severity, title: c.title, detail: `${providerLabel(c.provider)}${resources}`, to: '/cloud-security' });
  }

  for (const f of input.internalFindings || []) {
    if (f.status && f.status !== 'open') continue;
    const severity = toAttentionSeverity(f.severity);
    if (!severity) continue;
    const host = f.hostname || f.host_ip;
    all.push({ key: `internal:${f.id}`, area: 'internal', severity, title: f.title, detail: f.port ? `${host}:${f.port}` : host, to: '/internal-security' });
  }

  // with_evidence = present + gap (compliance/mapping.py): a recorded gap is evidence of a problem, so gaps
  // come from `gap`, and groups with only questions left come after the security items.
  const groups = (input.compliance?.groups || []).filter(g => !g.locked && g.counts.applicable > 0);
  const gapGroups = groups
    .filter(g => g.counts.gap > 0)
    .map((g, i) => ({ g, i }))
    .sort((a, b) => b.g.counts.gap / b.g.counts.applicable - a.g.counts.gap / a.g.counts.applicable || b.g.counts.gap - a.g.counts.gap || a.i - b.i);
  for (const { g } of gapGroups) {
    all.push({
      key: `compliance:${g.key}`,
      area: 'compliance',
      severity: 'gap',
      title: g.title,
      detail: `${g.counts.gap} ${g.counts.gap === 1 ? 'gap' : 'gaps'} recorded · ${g.counts.present} of ${g.counts.applicable} present`,
      to: '/comply',
    });
  }
  // awaiting_input also covers checks not built yet and internal controls with no cloud connection, which are not
  // questions; only customer-answered requirements send someone to the questionnaire.
  for (const g of input.fullCompliance ? groups : []) {
    if (g.counts.gap > 0) continue;
    const n = questionsToAnswer(g);
    if (!n) continue;
    all.push({
      key: `compliance-input:${g.key}`,
      area: 'compliance',
      severity: 'todo',
      title: g.title,
      detail: `${n} ${n === 1 ? 'question' : 'questions'} to answer`,
      to: '/comply?section=questions',
    });
  }

  const ordered = all
    .map((item, i) => ({ item, i }))
    .sort((a, b) =>
      ATTENTION_RANK[a.item.severity] - ATTENTION_RANK[b.item.severity] ||
      AREA_RANK[a.item.area] - AREA_RANK[b.item.area] ||
      a.i - b.i)
    .map(x => x.item);

  // The lists behind the rows are shortened (score factors are capped, internal findings are the top few), so the
  // headline and "Showing N of M" count from each area's full counts.
  const c = input.overview.counts;
  const net = input.network?.summary;
  const cloudFails = (input.posture?.checks || []).filter(ch => ch.status === 'fail');
  const cloudUrgent = cloudFails.filter(ch => ch.severity === 'critical' || ch.severity === 'high').length;
  const internalList = input.internalFindings || [];
  const internalUrgent = net
    ? (net.critical_findings || 0) + (net.high_findings || 0)
    : internalList.filter(f => f.severity === 'critical' || f.severity === 'high').length;
  const internalTotal = net ? net.open_findings || 0 : internalList.length;
  const externalOpen = (c?.critical || 0) + (c?.high || 0) + (c?.medium || 0) + (c?.low || 0);
  const externalListed = all.filter(i => i.area === 'external').length;
  const complianceRows = all.filter(i => i.area === 'compliance').length;

  return {
    items: ordered.slice(0, ATTENTION_LIMIT),
    total: Math.max(externalOpen, externalListed) + Math.max(internalTotal, internalList.length) + cloudFails.length + complianceRows,
    urgent: Math.max((c?.critical || 0) + (c?.high || 0), all.filter(i => i.area === 'external' && (i.severity === 'critical' || i.severity === 'high')).length)
      + internalUrgent + cloudUrgent,
  };
}

// Reasons a requirement waits on the customer's own answer (backend compliance/attestations.py after the merge;
// awaiting_customer_input is the pre-merge mapping reason, kept for safety).
const QUESTION_REASONS = new Set(['awaiting_answer', 'answer_expired', 'answer_not_sure', 'awaiting_customer_input']);

function questionsToAnswer(group: ComplianceOverview['groups'][number]): number {
  return (group.requirements || []).filter(r => r.status === 'awaiting_input' && QUESTION_REASONS.has(r.reason)).length;
}

export function attentionHeadline(urgent: number, total: number): string {
  if (urgent > 0) return urgent === 1 ? '1 thing needs attention' : `${urgent} things need attention`;
  if (total > 0) return `Nothing urgent · ${total} open ${total === 1 ? 'item' : 'items'}`;
  return 'Nothing needs attention right now';
}

export interface ActivityItem {
  key: string;
  area: AreaKey;
  title: string;
  detail: string;
  at: string;
  progress?: number;
  to: string;
}

function scanProgress(scan: Scan): number {
  const stages = (scan.stage_progress || {}) as unknown as Record<string, { status?: string } | undefined>;
  const done = SCAN_STAGES.filter(st => stages[st]?.status === 'completed').length;
  return Math.round((done / SCAN_STAGES.length) * 100);
}

export function buildActivity(
  input: { scans: Scan[] | null | undefined; posture: PostureOverview | null; network: NetworkScannerOverview | null },
  limit = 5,
): ActivityItem[] {
  const out: ActivityItem[] = [];

  for (const scan of input.scans || []) {
    const domain = scan.domain || 'domain';
    const live = scan.status === 'running' || scan.status === 'queued';
    const at = live ? scan.started_at || scan.created_at : scan.completed_at || scan.started_at || scan.created_at;
    if (!at) continue;
    let title = `Scan completed · ${domain}`;
    let detail = typeof scan.findings_discovered === 'number'
      ? `${scan.findings_discovered} ${scan.findings_discovered === 1 ? 'issue' : 'issues'} found`
      : 'Completed';
    if (live) {
      title = `Scan ${scan.status === 'queued' ? 'queued' : 'running'} · ${domain}`;
      detail = scan.current_stage ? scan.current_stage.replace(/_/g, ' ') : 'Starting';
    } else if (scan.status === 'failed') {
      title = `Scan failed · ${domain}`;
      detail = scan.failure?.message || 'Did not finish';
    } else if (scan.status === 'cancelled') {
      title = `Scan cancelled · ${domain}`;
      detail = 'Stopped before it finished';
    }
    out.push({ key: `scan:${scan.id}`, area: 'external', title, detail, at, to: '/scans', ...(live ? { progress: scanProgress(scan) } : {}) });
  }

  for (const conn of input.posture?.connections || []) {
    if (!conn.last_collected_at) continue;
    const checks = (input.posture?.checks || []).filter(c => c.connection_id === conn.id);
    const fail = checks.filter(c => c.status === 'fail').length;
    const pass = checks.filter(c => c.status === 'pass').length;
    out.push({
      key: `cloud:${conn.id}:${conn.last_collected_at}`,
      area: 'cloud',
      title: `${providerLabel(conn.provider)} checks collected`,
      detail: fail ? `${fail} failing · ${pass} passing` : pass ? `All ${pass} passing` : 'No checks evaluated yet',
      at: conn.last_collected_at,
      to: '/cloud-security',
    });
  }

  for (const run of input.network?.recent_runs || []) {
    const at = run.completed_at || run.started_at || run.requested_at;
    if (!at) continue;
    const detail = run.status === 'completed'
      ? `${run.hosts_discovered} ${run.hosts_discovered === 1 ? 'host' : 'hosts'} found`
      : run.status === 'running' || run.status === 'queued' ? 'Running' : run.status === 'failed' ? 'Failed' : 'Cancelled';
    out.push({ key: `run:${run.id}`, area: 'internal', title: `Internal sensor run · ${run.sensor_name || 'sensor'}`, detail, at, to: '/internal-security' });
  }

  return out
    .map((item, i) => ({ item, i, ms: Date.parse(item.at) || 0 }))
    .sort((a, b) => b.ms - a.ms || a.i - b.i)
    .slice(0, limit)
    .map(x => x.item);
}

export type AreaCardState = 'ready' | 'empty' | 'locked' | 'loading' | 'unavailable';
export type PillTone = 'ok' | 'warn' | 'bad' | 'neutral';

export interface AreaCard {
  area: AreaKey;
  label: string;
  state: AreaCardState;
  figure: string;
  unit?: string;
  pill?: { text: string; tone: PillTone };
  context: string;
  to: string;
  meter?: number;
  lockedPlan?: string;
  /** Small top-right chip, e.g. the external rating. */
  badge?: string;
  /** Extra quiet lines under the figure. */
  notes?: string[];
  /** Marks the organisation score figure (`.ring-num`). */
  scoreFigure?: boolean;
}

export function buildAreaCards(input: {
  overview: OverviewData;
  network: NetworkScannerOverview | null;
  networkGated: boolean;
  posture: PostureOverview | null;
  postureGated: boolean;
  compliance: ComplianceOverview | null;
  grants: ReviewerGrant[] | null;
  nowMs?: number;
  /** The questionnaire is open on this plan (Growth and up). */
  fullCompliance?: boolean;
  /** True once the area reads have finished: a still-missing area failed to load rather than loading. */
  settled?: boolean;
}): AreaCard[] {
  const nowMs = input.nowMs ?? Date.now();
  const pending = (area: AreaKey, label: string, to: string): AreaCard => input.settled
    ? { area, label, state: 'unavailable', figure: '—', context: "Couldn't load right now", to }
    : { area, label, state: 'loading', figure: '—', context: 'Loading', to };
  const o = input.overview;
  const cards: AreaCard[] = [];

  // External: keeps the score's honesty copy (rating only with declared scope, partial wording, one decimal).
  const hasScore = typeof o.score === 'number' && Number.isFinite(o.score);
  const grade = o.grade || null;
  const coverageLine = o.domain_coverage_line?.trim() || null;
  const badge = grade ? `${grade} RATING` : o.assessment?.coverage?.state === 'partial' ? 'PARTIAL' : 'NO RATING';
  if (!hasScore) {
    cards.push({
      area: 'external', label: 'EXTERNAL', state: 'empty', badge, figure: '—', pill: { text: 'NO SCORE YET', tone: 'neutral' },
      context: o.assessment ? 'Not enough evidence for a score yet.' : 'Run your first scan to get a score.',
      notes: coverageLine ? [coverageLine] : undefined, to: '/scans',
    });
  } else {
    const c = o.counts;
    // Same basis as the headline: critical to low; informational findings are not issues.
    const open = (c.critical || 0) + (c.high || 0) + (c.medium || 0) + (c.low || 0);
    const trend = typeof o.trend === 'number' && o.assessed && o.trend !== 0 ? o.trend : null;
    const notes = [`${o.posture_label}${grade && o.scope_label?.trim() ? ' · within declared scope' : ''}`];
    if (!grade && coverageLine) notes.push(coverageLine);
    cards.push({
      area: 'external', label: 'EXTERNAL', state: 'ready', badge, figure: (o.score as number).toFixed(1), unit: `/${o.max_score ?? 100}`, scoreFigure: true,
      pill: trend == null ? undefined : { text: `${trend > 0 ? '▲ +' : '▼ '}${trend.toFixed(1)} pts this week`, tone: trend > 0 ? 'ok' : 'bad' },
      notes, context: `${c.critical || 0} critical · ${open} open ${open === 1 ? 'issue' : 'issues'}`, to: '/findings',
    });
  }

  // Internal
  const net = input.network;
  if (input.networkGated) {
    cards.push({ area: 'internal', label: 'INTERNAL', state: 'locked', figure: '—', context: 'On Scale', lockedPlan: 'Scale', to: '/internal-security' });
  } else if (!net) {
    cards.push(pending('internal', 'INTERNAL', '/internal-security'));
  } else if (!net.summary.sensors_total) {
    cards.push({ area: 'internal', label: 'INTERNAL', state: 'empty', figure: '—', pill: { text: 'SET UP', tone: 'neutral' }, context: 'No sensor set up yet', to: '/internal-security' });
  } else {
    const s = net.summary;
    const open = s.open_findings || 0;
    const pill: AreaCard['pill'] = s.critical_findings ? { text: `${s.critical_findings} CRITICAL`, tone: 'bad' }
      : s.high_findings ? { text: `${s.high_findings} HIGH`, tone: 'warn' }
      : open ? { text: 'OPEN', tone: 'neutral' } : { text: 'NONE OPEN', tone: 'ok' };
    const last = latestInternalScan(net).completedAt;
    cards.push({
      area: 'internal', label: 'INTERNAL', state: 'ready', figure: String(open), unit: open === 1 ? 'issue' : 'issues', pill,
      context: `${s.sensors_online} of ${s.sensors_total} ${s.sensors_total === 1 ? 'sensor' : 'sensors'} online · ${last ? `last run ${relativeAgeInline(last, nowMs)}` : 'no completed run yet'}`,
      to: '/internal-security',
    });
  }

  // Cloud
  const posture = input.posture;
  if (input.postureGated) {
    cards.push({ area: 'cloud', label: 'CLOUD', state: 'locked', figure: '—', context: 'On Scale', lockedPlan: 'Scale', to: '/cloud-security' });
  } else if (!posture) {
    cards.push(pending('cloud', 'CLOUD', '/cloud-security'));
  } else if (!posture.summary.active_connections) {
    cards.push({ area: 'cloud', label: 'CLOUD', state: 'empty', figure: '—', pill: { text: 'CONNECT', tone: 'neutral' }, context: 'No cloud account connected', to: '/cloud-security' });
  } else {
    const byProvider = new Map<string, { pass: number; fail: number }>();
    for (const c of posture.checks || []) {
      if (c.status !== 'pass' && c.status !== 'fail') continue;
      const e = byProvider.get(c.provider) ?? { pass: 0, fail: 0 };
      e[c.status] += 1;
      byProvider.set(c.provider, e);
    }
    const parts = [...byProvider.entries()].map(([p, e]) => `${providerLabel(p)} ${e.pass}/${e.pass + e.fail}`);
    const { pass, fail } = posture.summary;
    const age = relativeAgeInline(latestCloudCheckTime(posture), nowMs);
    const checked = [...byProvider.values()].reduce((n, e) => n + e.pass + e.fail, 0);
    // Per-provider figures only when the check list is the whole picture the summary counts.
    const context = parts.length && checked === pass + fail ? `${parts.join(' · ')} passing`
      : pass + fail ? `${pass} of ${pass + fail} checks passing` : 'No checks collected yet';
    cards.push({
      area: 'cloud', label: 'CLOUD', state: 'ready', figure: String(fail), unit: 'failing',
      pill: fail ? { text: 'NEEDS FIXING', tone: 'bad' } : { text: 'ALL PASSING', tone: 'ok' },
      context: pass + fail ? `${context} · ${age}` : context,
      to: '/cloud-security',
    });
  }

  // Compliance: `present` is the good news; `gap` counts requirements recorded as gaps (with_evidence includes them).
  const comp = input.compliance;
  if (!comp) {
    cards.push(pending('compliance', 'COMPLIANCE', '/comply'));
  } else if (!comp.readiness.applicable) {
    cards.push({ area: 'compliance', label: 'COMPLIANCE', state: 'empty', figure: '—', pill: { text: 'START', tone: 'neutral' }, context: 'Answer the NDPA questions to begin', to: '/comply?section=questions' });
  } else {
    const r = comp.readiness;
    const open = (r.awaiting_input || 0) + (r.not_assessed || 0);
    const questions = input.fullCompliance
      ? comp.groups.filter(g => !g.locked).reduce((n, g) => n + questionsToAnswer(g), 0)
      : 0;
    const grant = summarizeReviewerGrant(input.grants, nowMs);
    cards.push({
      area: 'compliance', label: 'COMPLIANCE', state: 'ready', figure: String(r.present), unit: `/${r.applicable} present`,
      meter: Math.round((r.present / r.applicable) * 100),
      pill: r.gap ? { text: `${r.gap} ${r.gap === 1 ? 'GAP' : 'GAPS'}`, tone: 'bad' }
        : questions ? { text: `${questions} TO ANSWER`, tone: 'neutral' }
        : open ? { text: `${open} NOT CHECKED YET`, tone: 'neutral' }
        : { text: 'NO GAPS RECORDED', tone: 'ok' },
      notes: [`${r.gap && questions ? `${questions} to answer · ` : ''}Not a legal verdict`],
      context: grant ? grant.label : 'NDPA readiness from your answers and scans',
      to: '/comply',
    });
  }

  return cards;
}

/**
 * Identity of a next step: dismissing hides it until the step's content changes. Stored in localStorage, so it is a
 * short digest rather than the step text (which can name domains).
 */
export function nextStepKey(step: NextStepAction): string {
  const text = `${step.mode}|${step.eyebrow}|${step.title}`;
  let h = 5381;
  for (let i = 0; i < text.length; i += 1) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return `ns1-${h.toString(36)}`;
}

/** formatRelativeAge for use mid-sentence: "2h ago", "just now", but dates keep their capitals ("3 Nov"). */
export function relativeAgeInline(iso: string | null | undefined, nowMs = Date.now()): string {
  const text = formatRelativeAge(iso, nowMs);
  return /ago$|^Just now$|^Not run yet$/.test(text) ? text.toLowerCase() : text;
}
