/* ————————————————————————————————————————————————
   CYPHWARD — Enterprise Domain Types & Contracts
   Canonical TypeScript types for the Cyphward Platform.
   Aligned with MVP Architecture (FastAPI + Inngest + PostgreSQL)
   ———————————————————————————————————————————————— */

export interface Organization {
  id: string;
  name: string;
  slug: string;
  cac_rc?: string;
  sector?: string;
  plan?: string;
  primary_domain?: string;
  email?: string;
  domains_count?: number;
  verified_domains_count?: number;
}

export interface Domain {
  id: string;
  org_id: string;
  domain: string;
  verification_status: 'pending' | 'verified' | 'expired' | 'revoked' | 'failed';
  verification_token: string;
  verified_at?: string;
  created_at: string;
  updated_at?: string;
  asset_count?: number;
  scan_count?: number;
}

export interface AssetTechnology {
  name: string;
  version?: string;
  category?: string;
}

export interface AssetTlsInfo {
  valid?: boolean;
  issuer?: string;
  subject?: string;
  valid_to?: string;
  days_remaining?: number;
  protocol?: string;
  cipher?: string;
}

export interface Asset {
  id: string;
  org_id: string;
  domain_id?: string;
  hostname: string;
  ip_address?: string;
  asset_type: string;
  status: 'active' | 'unresponsive' | 'archived';
  first_seen: string;
  last_seen: string;
  http_status?: number;
  technologies?: AssetTechnology[];
  tls_info?: AssetTlsInfo;
  dns_records?: Record<string, any>;
  parent_domain?: string;
  findings_count?: number;
  critical_findings_count?: number;
}

export type FindingSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type FindingStatus = 'open' | 'acknowledged' | 'in_progress' | 'resolved';

export interface Finding {
  id: string;
  scan_id?: string;
  asset_id?: string;
  org_id: string;
  title: string;
  description: string;
  severity: FindingSeverity;
  category: string;
  evidence: Record<string, any>;
  remediation: string;
  status: FindingStatus;
  created_at: string;
  first_seen_at?: string;
  last_seen_at?: string;
  resolved_at?: string | null;
  confidence?: string;
  hostname?: string;
  ip_address?: string;
  asset_type?: string;
}

export type CoverageFamily =
  | 'dns.spf'
  | 'dns.dmarc'
  | 'ports.inventory'
  | 'http.headers'
  | 'tls.certificate';

export interface CoverageIssue {
  hostname: string;
  check: string;
  reason: string;
}

export interface CoverageFamilyCount {
  requested: number;
  evaluated: number;
  omitted: number;
}

export interface NucleiCoverage {
  gating: false;
  state: string;
  hosts_run: number;
  matches: number;
  label: string;
}

/**
 * Assessment coverage. Version 1 carries only state, evaluated_checks and reason.
 * Version 2 (declared check set) adds the optional fields below.
 */
export interface ScanCoverage {
  version: number;
  state: string;
  evaluated_checks: number;
  reason?: string;
  check_set?: string;
  domain?: string;
  requested_checks?: number | null;
  evaluated_groups?: { hostname: string; check: string }[];
  missing?: CoverageIssue[];
  omitted_checks?: CoverageIssue[];
  families?: Partial<Record<CoverageFamily, CoverageFamilyCount>>;
  targets?: {
    selected: number | null;
    in_scope: number;
    assessed: number;
    omitted: Record<string, string>;
  };
  nuclei?: NucleiCoverage;
  label?: string;
}

export interface DomainCoverage {
  domain: string;
  state: 'complete' | 'partial' | 'unassessed' | 'unknown' | 'not_scanned';
}

export interface StageInfo {
  coverage?: ScanCoverage | null;
  domain_coverage?: DomainCoverage[];
  status: 'queued' | 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
  items?: number;
  duration_ms?: number;
  score?: number | null;
  model?: string;
  scope?: string;
  risk_points?: number;
  error?: string;
}

export interface ScanStageProgress {
  discovery: StageInfo;
  dns: StageInfo;
  http: StageInfo;
  ports?: StageInfo;
  tls?: StageInfo;
  nuclei?: StageInfo;
  security_checks: StageInfo;
  normalization: StageInfo;
  scoring: StageInfo;
  ai_analysis?: StageInfo;
}

export interface Scan {
  id: string;
  org_id: string;
  domain_id: string;
  domain?: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  score?: number | null;
  stage_progress: ScanStageProgress;
  current_stage?: string;
  started_at?: string;
  completed_at?: string;
  /** Reviewed sentence for a failed scan (backend core/scan_failures.py); the raw worker text is never sent. */
  failure?: { code: string; message: string } | null;
  created_at: string;
  findings_discovered?: number;
}

export interface ScorePillar {
  name: string;
  score: number;
  max: number;
  pct: number;
  status: string;
}

export interface ScoreFactorItem {
  impact: string;
  type: 'positive' | 'negative';
  label: string;
  scan_id?: string;
  assessed_at?: string;
  severity?: 'critical' | 'high' | 'medium' | 'low' | 'info';
  finding_id?: string;
}

export interface ScoreAssessment {
  scan_id: string;
  status: string;
  completed_at: string | null;
  model: string;
  coverage?: ScanCoverage | null;
}

export interface OverviewData {
  organization: Organization;
  score: number | null;
  max_score: number;
  grade: string | null;
  posture_label: string;
  status_color: string;
  assessed: boolean;
  assessment: ScoreAssessment | null;
  trend: number | null;
  model: string;
  scope: string;
  risk_points: number | null;
  trend_baseline_at: string | null;
  counts: {
    total_assets: number;
    total_findings: number;
    critical: number;
    high: number;
    medium: number;
    low: number;
    info: number;
  };
  subscores: ScorePillar[];
  factors: ScoreFactorItem[];
  recent_scans: Scan[];
  scope_label?: string | null;
  domain_coverage?: DomainCoverage[];
  domain_coverage_line?: string | null;
}

export interface FindingExplanation {
  title: string;
  severity: string;
  category: string;
  what_is_this: string;
  why_it_matters: string;
  evidence_analysis: string;
  what_happens_if_ignored: string;
  sovereign_advisory?: string;
}

export interface RemediationGuide {
  finding_id?: string;
  title: string;
  target_stack: string;
  summary: string;
  prerequisites: string[];
  steps: string[];
  code_snippet: string;
  verification_command: string;
  estimated_time_minutes: number | null;
}

export interface ExecutiveSummary {
  org_name?: string | null;
  score: number | null;
  grade: string | null;
  scope_label?: string | null;
  domain_coverage?: DomainCoverage[];
  domain_coverage_line?: string | null;
  coverage?: ScanCoverage | null;
  posture_label: string;
  executive_headline: string;
  board_summary: string;
  key_strengths: string[];
  critical_action_items: {
    priority: string;
    title: string;
    impact: string;
    owner: string;
  }[];
  compliance_verdict: string;
  generated_at: string;
}

export interface SettingsData {
  organization: Organization;
  membership?: {
    role: string;
    user_id?: string;
  };
  members: {
    id: string;
    email: string;
    full_name: string;
    role: string;
    job_title?: string;
    created_at: string;
  }[];
}

// Compatibility types
export interface Tenant {
  id?: string;
  slug?: string;
  name: string;
  plan: string;
  region: string;
  email?: string;
}

export interface Posture {
  tenant: string;
  plan: string;
  score: number;
  maxScore: number;
  trend: number;
  compliance: {
    passing: number;
    total: number;
    framework: string;
  };
  trainingCompletion: number;
  openAlerts: number;
  criticalAlerts: number;
  criticalLabel: string;
  openRemediations: number;
  signalsToday: number;
}

export interface SubScore {
  key: string;
  label: string;
  value: number;
  max: number;
  delta: number;
}

export interface ScoreFactor {
  label: string;
  delta: number;
}

export interface Score {
  tenant: string;
  score: number;
  max: number;
  trend: number;
  subscores: SubScore[];
  factors: ScoreFactor[];
}

export type ControlStatus = 'PASS' | 'FAIL' | 'PENDING';

export interface Control {
  id: string;
  name: string;
  framework: string;
  status: ControlStatus;
  lastReviewed: string;
  owner: string;
  evidence: string;
}

export interface Framework {
  key: string;
  controls: number;
  passing: number;
}

export interface Remediation {
  id: string;
  title: string;
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
  control: string;
  owner: string;
  due: string;
}

export interface ComplianceSummary {
  frameworks: Framework[];
  controls: Control[];
  passing: number;
  total: number;
  remediations: Remediation[];
}

export type Severity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
export type AlertStatus = 'OPEN' | 'TRIAGED' | 'CONTAINED';

export interface Alert {
  id: string;
  title: string;
  category: string;
  technique: string;
  severity: Severity;
  time: string;
  status: AlertStatus;
  entity: string;
}

export interface AlertAction {
  label: string;
  toast: string;
}

export interface AlertDetail {
  id: string;
  confidence: number;
  summary: string;
  actions: AlertAction[];
  timeline: { t: string; label: string }[];
  evidence: string[];
  related: { id: string; label: string }[];
}

export interface DetectionLayer {
  id: string;
  name: string;
  detail: string;
  hits: number;
  state: 'ACTIVE' | 'IDLE';
}

export interface Course {
  id: string;
  title: string;
  lang: 'EN' | 'HA' | 'PCM';
  progress: number;
  minutes: number;
}

export interface SimCampaign {
  name: string;
  clicked: number;
  reported: number;
  sent: number;
  window: string;
}

export interface LeaderRow {
  rank: number;
  name: string;
  dept: string;
  points: number;
}

export interface Academy {
  courses: Course[];
  sim: SimCampaign;
  leaderboard: LeaderRow[];
  heatmap: {
    depts: string[];
    months: string[];
    cells: number[][];
  };
}

export interface Source {
  id: string;
  label: string;
}

export interface CopilotAction {
  label: string;
  kind: 'solid' | 'ghost';
  toast: string;
}

export interface CopilotAnswer {
  q: string;
  a: string;
  sources: Source[];
  actions?: CopilotAction[];
}

export interface CopilotSession {
  sources: Source[];
  pairs: CopilotAnswer[];
  fallback: CopilotAnswer;
}

export interface TickerItem {
  id: string;
  time: string;
  label: string;
}

export const DEFAULT_FRAMEWORK = 'NDPA 2023';
export const FIRST_ALERT_ID = 'alt_01';
