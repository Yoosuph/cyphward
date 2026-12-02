import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  Cloud,
  Copy,
  Eye,
  EyeOff,
  Info,
  KeyRound,
  Lock,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Shield,
  Unplug,
} from 'lucide-react';
import { PageHead } from '../components/ui';
import { EmptyPanel, ErrorPanel, humanError } from '../components/ui/StatePanels';
import { PostureSkeleton } from '../components/skeletons/RouteSkeleton';
import Drawer from '../components/Drawer';
import StatusChip, { type ChipLevel } from '../components/StatusChip';
import { useConfirm } from '../components/ConfirmDialog';
import { useToast } from '../components/Toast';
import { useAuth } from '../lib/auth';
import { useOrgZone } from '../lib/orgZone';
import { useOrgSuspended } from '../lib/useOrgSuspended';
import {
  collectPostureConnection,
  createAwsPostureConnection,
  createM365PostureConnection,
  disconnectPostureConnection,
  getPostureOverview,
  getPostureProviders,
  getPostureRun,
  prepareAwsPostureConnection,
  testPostureConnection,
  updatePostureConnection,
  type AwsPrepareResponse,
  type PostureCheckResult,
  type PostureCheckSeverity,
  type PostureCheckStatus,
  type PostureConnection,
  type PostureConnectionStatus,
  type PostureOverview,
  type PostureProviderId,
  type PostureProviderInfo,
  type PostureProvidersResponse,
  type PostureRun,
} from '../lib/api';
import {
  FIELD_BOX,
  FIELD_LABEL,
  GrowthGate,
  ReadOnlyNote,
  fmtDayZone,
  fmtTimeZone,
  isGrowthGate,
} from './compliance/shared';

/**
 * Internal Read-Only Posture (/posture): AWS (AssumeRole + ExternalId) and
 * Microsoft 365 / Entra ID (read-only Graph App Registration) control-plane checks.
 *
 * Security & readiness invariants:
 * - Zero customer secrets are stored in browser storage or returned by the API.
 * - M365 client_secret state is cleared immediately on submit, close, or provider switch.
 * - Disconnect stays available to owners/admins even when the organisation is suspended
 *   so credentials can always be revoked and wiped immediately.
 * - Copy never states legal conclusions; these are readiness observations only.
 */

const CARD = 'rounded-lg border border-line bg-raised';
const PROVIDER_LABEL: Record<PostureProviderId, string> = {
  aws: 'AWS',
  microsoft_365: 'Microsoft 365',
};

const CONN_CHIP: Record<PostureConnectionStatus, { level: ChipLevel; label: string }> = {
  connected: { level: 'ok', label: 'Connected' },
  pending: { level: 'warn', label: 'Pending test' },
  error: { level: 'bad', label: 'Error' },
  disconnected: { level: 'idle', label: 'Disconnected' },
};

const CHECK_CHIP: Record<PostureCheckStatus, { level: ChipLevel; label: string }> = {
  pass: { level: 'ok', label: 'Pass' },
  fail: { level: 'bad', label: 'Fail' },
  not_evaluated: { level: 'warn', label: 'Not evaluated' },
  not_applicable: { level: 'idle', label: 'Not applicable' },
};

const SEV_CHIP: Record<PostureCheckSeverity, ChipLevel> = {
  critical: 'bad',
  high: 'warn',
  medium: 'warn',
  low: 'idle',
};

const SEV_ORDER: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const STATUS_ORDER: Record<string, number> = { fail: 0, not_evaluated: 1, pass: 2, not_applicable: 3 };

const CONTROL_LABELS: Record<string, string> = {
  'ndpa.s39.access_control_mfa': 'NDPA s.39 — Identity & MFA',
  'ndpa.s39.encryption_at_rest': 'NDPA s.39 — Encryption at rest',
  'ndpa.s39.storage_network_protection': 'NDPA s.39 — Storage & network exposure',
  'ndpa.s39.audit_logging': 'NDPA s.39 — Audit & activity logging',
  'ndpa.s39.backup_recovery': 'NDPA s.39 — Backup & recovery',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AWS_ROLE_ARN_RE = /^arn:aws:iam::\d{12}:role\/[\w+=,.@/-]{1,512}$/;

function escapeHclString(value: string): string {
  // HCL2 evaluates ${...} and %{...} inside quoted strings; double the sigils to emit literal characters.
  return JSON.stringify(value).replace(/\$\{/g, '$$$${').replace(/%\{/g, '%%{');
}

function toHclExpr(value: unknown, indent = 2): string {
  const pad = ' '.repeat(indent);
  const inner = ' '.repeat(indent + 2);
  if (typeof value === 'string') return escapeHclString(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return JSON.stringify(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    return `[\n${value.map(v => `${inner}${toHclExpr(v, indent + 2)}`).join(',\n')}\n${pad}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return '{}';
    return `{\n${entries.map(([k, v]) => `${inner}${escapeHclString(k)} = ${toHclExpr(v, indent + 2)}`).join('\n')}\n${pad}}`;
  }
  return 'null';
}

function buildAwsTerraformSnippet(prep: AwsPrepareResponse): string {
  return `resource "aws_iam_role" "cyphward_posture_readonly" {
  name               = "CyphwardReadOnlyPosture"
  description        = "Read-only control-plane posture checks for Cyphward"
  assume_role_policy = jsonencode(${toHclExpr(prep.trust_policy, 2)})
}

resource "aws_iam_role_policy" "cyphward_posture_readonly" {
  name   = "CyphwardMinimalReadOnlyPosture"
  role   = aws_iam_role.cyphward_posture_readonly.id
  policy = jsonencode(${toHclExpr(prep.iam_policy, 2)})
}

output "cyphward_role_arn" {
  value = aws_iam_role.cyphward_posture_readonly.arn
}`;
}

function daysUntil(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return null;
  return Math.ceil((ts - Date.now()) / 86_400_000);
}

function CopySnippet({ label, text, code = false }: { label: string; text: string; code?: boolean }) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      toast(`${label} copied`);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      toast('Clipboard copy failed. Select and copy the text directly.');
    }
  };

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="mono text-[10px] tracking-[.16em] text-soft uppercase">{label}</span>
        <button
          type="button"
          onClick={() => void copy()}
          className="btn-mini inline-flex items-center gap-1.5 touch-target"
          aria-label={`Copy ${label}`}
        >
          {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          <span>{copied ? 'COPIED' : 'COPY'}</span>
        </button>
      </div>
      {code ? (
        <pre className="p-3 rounded border border-line bg-inset text-[11px] mono text-ink overflow-x-auto max-h-56 leading-relaxed select-all">
          <code>{text}</code>
        </pre>
      ) : (
        <div className="p-2.5 rounded border border-line bg-inset text-xs mono text-ink break-all select-all">
          {text}
        </div>
      )}
    </div>
  );
}

// ── Setup Drawer (AWS + Microsoft 365) ──────────────────────────────────────

function SetupDrawer({
  open,
  onClose,
  providers,
  onConnected,
}: {
  open: boolean;
  onClose: () => void;
  providers: PostureProviderInfo[];
  onConnected: (conn: PostureConnection, run: PostureRun) => void;
}) {
  const toast = useToast();
  const formId = useId();
  const awsProvider = providers.find(p => p.id === 'aws');
  const m365Provider = providers.find(p => p.id === 'microsoft_365');

  const [selected, setSelected] = useState<PostureProviderId>(() =>
    awsProvider?.configured ? 'aws' : m365Provider?.configured ? 'microsoft_365' : 'aws',
  );

  // AWS setup state
  const [awsPrep, setAwsPrep] = useState<AwsPrepareResponse | null>(null);
  const [prepLoading, setPrepLoading] = useState(false);
  const [prepError, setPrepError] = useState<string | null>(null);
  const [policyTab, setPolicyTab] = useState<'json' | 'terraform'>('json');
  const [awsName, setAwsName] = useState('');
  const [awsRoleArn, setAwsRoleArn] = useState('');
  const [awsRegions, setAwsRegions] = useState<string[]>(['eu-west-1']);

  // M365 setup state
  const [m365Name, setM365Name] = useState('');
  const [tenantId, setTenantId] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [secretExpiry, setSecretExpiry] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const resetSensitive = useCallback(() => {
    setClientSecret('');
    setShowSecret(false);
    setSubmitError(null);
  }, []);

  const handleClose = useCallback(() => {
    resetSensitive();
    onClose();
  }, [onClose, resetSensitive]);

  const prepSeqRef = useRef(0);
  const prepAttemptedRef = useRef(false);

  const loadAwsPrepare = useCallback(async () => {
    const seq = ++prepSeqRef.current;
    prepAttemptedRef.current = true;
    setPrepLoading(true);
    setPrepError(null);
    try {
      const data = await prepareAwsPostureConnection();
      if (seq !== prepSeqRef.current) return;
      setAwsPrep(data);
    } catch (e) {
      if (seq !== prepSeqRef.current) return;
      setPrepError(humanError(e, 'Could not generate an AWS setup token. Try again.'));
    } finally {
      if (seq === prepSeqRef.current) setPrepLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) {
      prepSeqRef.current += 1;
      prepAttemptedRef.current = false;
      setPrepLoading(false);
      setPrepError(null);
      resetSensitive();
      return;
    }
    if (selected === 'aws' && awsProvider?.configured && !awsPrep && !prepAttemptedRef.current) {
      void loadAwsPrepare();
    }
  }, [open, selected, awsProvider?.configured, awsPrep, loadAwsPrepare, resetSensitive]);

  const switchProvider = (next: PostureProviderId) => {
    resetSensitive();
    setSelected(next);
  };

  const maxRegions = awsProvider?.max_regions ?? 5;
  const allowedRegions = awsProvider?.allowed_regions ?? ['eu-west-1', 'af-south-1', 'us-east-1'];

  const toggleRegion = (region: string) => {
    setAwsRegions(prev => {
      if (prev.includes(region)) {
        return prev.length > 1 ? prev.filter(r => r !== region) : prev;
      }
      if (prev.length >= maxRegions) {
        toast(`Select at most ${maxRegions} AWS regions per connection.`);
        return prev;
      }
      return [...prev, region];
    });
  };

  const submitAws = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitError(null);
    const name = awsName.trim();
    const arn = awsRoleArn.trim();
    if (name.length < 2) return setSubmitError('Enter a display name of at least 2 characters.');
    if (!AWS_ROLE_ARN_RE.test(arn)) {
      return setSubmitError('Enter a valid IAM role ARN (for example arn:aws:iam::123456789012:role/CyphwardReadOnlyPosture).');
    }
    if (awsRegions.length === 0) return setSubmitError('Select at least one AWS region.');
    if (!awsPrep?.prepare_token) return setSubmitError('Generate an AWS ExternalId first.');

    setSubmitting(true);
    try {
      const res = await createAwsPostureConnection({
        display_name: name,
        role_arn: arn,
        regions: awsRegions,
        prepare_token: awsPrep.prepare_token,
      });
      setAwsName('');
      setAwsRoleArn('');
      setAwsPrep(null);
      onConnected(res.connection, res.run);
      handleClose();
    } catch (err) {
      setSubmitError(humanError(err, 'Could not create the AWS connection. Check your role ARN and try again.'));
    } finally {
      setSubmitting(false);
    }
  };

  const submitM365 = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitError(null);
    const name = m365Name.trim();
    const tid = tenantId.trim();
    const cid = clientId.trim();
    const secret = clientSecret.trim();
    if (name.length < 2) return setSubmitError('Enter a display name of at least 2 characters.');
    if (!UUID_RE.test(tid)) return setSubmitError('Enter a valid Entra Tenant ID (UUID format).');
    if (!UUID_RE.test(cid)) return setSubmitError('Enter a valid Application (Client) ID (UUID format).');
    if (secret.length < 8) return setSubmitError('Enter the App Registration client secret (at least 8 characters).');

    setSubmitting(true);
    try {
      const res = await createM365PostureConnection({
        display_name: name,
        tenant_id: tid,
        client_id: cid,
        client_secret: secret,
        secret_expires_at: secretExpiry ? `${secretExpiry}T23:59:59Z` : null,
      });
      setM365Name('');
      setTenantId('');
      setClientId('');
      setSecretExpiry('');
      onConnected(res.connection, res.run);
      handleClose();
    } catch (err) {
      setSubmitError(humanError(err, 'Could not save the Microsoft 365 connection. Check the credentials and try again.'));
    } finally {
      // Always wipe plaintext client secret and hide reveal toggle on both success and failure.
      setClientSecret('');
      setShowSecret(false);
      setSubmitting(false);
    }
  };

  const awsReady = Boolean(awsProvider?.configured);
  const m365Ready = Boolean(m365Provider?.configured);

  return (
    <Drawer
      open={open}
      onClose={handleClose}
      eyebrow="READ-ONLY CLOUD & IDENTITY SETUP"
      title="Connect an environment"
      icon={<Cloud size={15} />}
      size="xl"
      clearOnClose
    >
      <div className="space-y-6 pb-8">
        <div role="note" className="p-3.5 rounded border border-accent/30 bg-accent/5 text-xs text-ink leading-relaxed flex items-start gap-2.5">
          <Shield size={14} className="text-accent shrink-0 mt-0.5" aria-hidden="true" />
          <span>
            Read-only configuration metadata only. Cyphward never reads S3 object contents, database rows, emails, files,
            or private internal hosts.
          </span>
        </div>

        {/* Provider picker */}
        <fieldset className="space-y-2">
          <legend className={FIELD_LABEL}>1. Choose provider</legend>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => switchProvider('aws')}
              aria-pressed={selected === 'aws'}
              data-testid="provider-pick-aws"
              className={`text-left p-4 rounded-lg border transition-colors touch-target ${
                selected === 'aws' ? 'border-accent bg-accent/10' : 'border-line bg-inset/40 hover:border-line-strong'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-ink">Amazon Web Services (AWS)</span>
                {awsReady ? (
                  <span className="tag uppercase">No static keys</span>
                ) : (
                  <span className="tag uppercase !text-warn">Not configured</span>
                )}
              </div>
              <p className="text-xs text-soft mt-1.5 leading-relaxed">
                Cross-account IAM <span className="mono">sts:AssumeRole</span> with a server-minted{' '}
                <span className="mono">ExternalId</span>. 11 read-only checks.
              </p>
            </button>

            <button
              type="button"
              onClick={() => switchProvider('microsoft_365')}
              aria-pressed={selected === 'microsoft_365'}
              data-testid="provider-pick-m365"
              className={`text-left p-4 rounded-lg border transition-colors touch-target ${
                selected === 'microsoft_365'
                  ? 'border-accent bg-accent/10'
                  : 'border-line bg-inset/40 hover:border-line-strong'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-ink">Microsoft 365 / Entra ID</span>
                {m365Ready ? (
                  <span className="tag uppercase">Read-only Graph</span>
                ) : (
                  <span className="tag uppercase !text-warn">Not configured</span>
                )}
              </div>
              <p className="text-xs text-soft mt-1.5 leading-relaxed">
                Single-tenant Entra App Registration sealed asymmetrically for the isolated posture worker. 7 identity checks.
              </p>
            </button>
          </div>
        </fieldset>

        {/* AWS Guided Flow */}
        {selected === 'aws' && (
          !awsReady ? (
            <div className="p-4 rounded-lg border border-line bg-inset/50 text-xs text-soft leading-relaxed">
              AWS posture collection is not configured on this server yet (<span className="mono">POSTURE_COLLECTOR_AWS_PRINCIPAL_ARN</span> is not set).
              Ask your platform operator to configure the collector IAM principal.
            </div>
          ) : (
            <div className="space-y-6">
              <div className="space-y-3 p-4 rounded-lg border border-line bg-inset/30">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="mono text-[10px] tracking-[.16em] text-soft uppercase">2. Create read-only IAM role in AWS</p>
                    <p className="text-xs text-soft mt-1">
                      Create an IAM role in your AWS account using the Trust Policy and Minimal Read-Only Policy below.
                      This ExternalId stays valid for 2 hours.
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn-mini inline-flex items-center gap-1.5 touch-target"
                    onClick={() => void loadAwsPrepare()}
                    disabled={prepLoading}
                  >
                    <RefreshCw size={12} className={prepLoading ? 'animate-spin motion-reduce:animate-none' : ''} aria-hidden="true" />
                    <span>NEW EXTERNAL ID</span>
                  </button>
                </div>

                {prepError && (
                  <p role="alert" className="text-xs mono text-warn">{prepError}</p>
                )}

                {prepLoading && !awsPrep && (
                  <p className="text-xs mono text-soft" role="status">Generating server-signed ExternalId…</p>
                )}

                {awsPrep && (
                  <div className="space-y-4">
                    <CopySnippet label="Server-generated ExternalId (required in trust condition)" text={awsPrep.external_id} />

                    <div className="flex items-center gap-1 p-1 rounded border border-line bg-raised w-fit" role="group" aria-label="IAM setup format">
                      <button
                        type="button"
                        aria-pressed={policyTab === 'json'}
                        onClick={() => setPolicyTab('json')}
                        className={`px-3 py-1.5 rounded text-xs mono transition-colors ${
                          policyTab === 'json' ? 'bg-accent/15 text-ink font-medium' : 'text-soft hover:text-ink'
                        }`}
                      >
                        AWS Console JSON
                      </button>
                      <button
                        type="button"
                        aria-pressed={policyTab === 'terraform'}
                        onClick={() => setPolicyTab('terraform')}
                        className={`px-3 py-1.5 rounded text-xs mono transition-colors ${
                          policyTab === 'terraform' ? 'bg-accent/15 text-ink font-medium' : 'text-soft hover:text-ink'
                        }`}
                      >
                        Terraform HCL
                      </button>
                    </div>

                    {policyTab === 'json' ? (
                      <div className="space-y-3">
                        <CopySnippet label="Trust Policy JSON" text={JSON.stringify(awsPrep.trust_policy, null, 2)} code />
                        <CopySnippet label="Minimal Read-Only IAM Policy JSON" text={JSON.stringify(awsPrep.iam_policy, null, 2)} code />
                      </div>
                    ) : (
                      <CopySnippet label="Terraform Role & Inline Read-Only Policy" text={buildAwsTerraformSnippet(awsPrep)} code />
                    )}
                  </div>
                )}
              </div>

              <form onSubmit={submitAws} className="space-y-4" noValidate data-testid="aws-connect-form">
                <p className="mono text-[10px] tracking-[.16em] text-soft uppercase">3. Register role &amp; test read-only access</p>

                <div>
                  <label htmlFor={`${formId}-aws-name`} className={FIELD_LABEL}>Environment name</label>
                  <input
                    id={`${formId}-aws-name`}
                    type="text"
                    value={awsName}
                    onChange={e => setAwsName(e.target.value)}
                    maxLength={100}
                    placeholder="e.g. AWS Production"
                    className={FIELD_BOX}
                    required
                  />
                </div>

                <div>
                  <label htmlFor={`${formId}-aws-arn`} className={FIELD_LABEL}>IAM Role ARN</label>
                  <input
                    id={`${formId}-aws-arn`}
                    type="text"
                    value={awsRoleArn}
                    onChange={e => setAwsRoleArn(e.target.value)}
                    maxLength={600}
                    placeholder="arn:aws:iam::123456789012:role/CyphwardReadOnlyPosture"
                    spellCheck={false}
                    autoComplete="off"
                    className={`${FIELD_BOX} mono`}
                    aria-describedby={`${formId}-aws-arn-help`}
                    required
                  />
                  <p id={`${formId}-aws-arn-help`} className="text-[11px] text-soft mt-1.5">
                    Must belong to your AWS account and trust the ExternalId above. No AWS access keys are created.
                  </p>
                </div>

                <fieldset className="space-y-2">
                  <legend className={FIELD_LABEL}>
                    AWS regions to inspect ({awsRegions.length} of {maxRegions} selected)
                  </legend>
                  <div className="flex flex-wrap gap-2">
                    {allowedRegions.map(region => {
                      const active = awsRegions.includes(region);
                      return (
                        <button
                          key={region}
                          type="button"
                          onClick={() => toggleRegion(region)}
                          aria-pressed={active}
                          className={`px-2.5 py-1.5 rounded border text-xs mono transition-colors min-h-[36px] ${
                            active
                              ? 'border-accent bg-accent/15 text-ink'
                              : 'border-line bg-inset/50 text-soft hover:text-ink hover:border-line-strong'
                          }`}
                        >
                          {region}
                        </button>
                      );
                    })}
                  </div>
                </fieldset>

                {submitError && (
                  <p role="alert" className="text-xs mono text-warn" data-testid="setup-error">{submitError}</p>
                )}

                <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-line">
                  <button type="button" className="btn btn-ghost touch-target" onClick={handleClose} disabled={submitting}>
                    CANCEL
                  </button>
                  <button
                    type="submit"
                    className="btn btn-solid touch-target"
                    disabled={submitting || !awsPrep}
                    data-testid="aws-connect-submit"
                  >
                    {submitting ? 'CONNECTING…' : 'CONNECT & TEST AWS'}
                  </button>
                </div>
              </form>
            </div>
          )
        )}

        {/* Microsoft 365 Guided Flow */}
        {selected === 'microsoft_365' && (
          !m365Ready ? (
            <div className="p-4 rounded-lg border border-line bg-inset/50 text-xs text-soft leading-relaxed">
              Microsoft 365 secret sealing is not configured on this server yet (<span className="mono">POSTURE_SEAL_PUBLIC_KEY</span> is not set).
              Ask your platform operator to provision the asymmetric sealing public key.
            </div>
          ) : (
            <div className="space-y-6">
              <div className="space-y-3 p-4 rounded-lg border border-line bg-inset/30">
                <p className="mono text-[10px] tracking-[.16em] text-soft uppercase">
                  2. Register a single-tenant Entra ID application
                </p>
                <p className="text-xs text-soft leading-relaxed">
                  In the Microsoft Entra admin center, create a single-tenant App Registration, add only the read-only
                  Microsoft Graph <strong className="text-ink">Application</strong> permissions below, grant admin consent,
                  and create a client secret. Never grant write permissions or <span className="mono">Mail.Read</span> /{' '}
                  <span className="mono">Files.Read</span>.
                </p>
                <ul className="space-y-1.5">
                  {(m365Provider?.required_permissions || []).map(item => (
                    <li key={item.permission} className="px-3 py-2 rounded border border-line bg-raised text-xs">
                      <span className="mono text-ink font-medium">{item.permission}</span>
                      <span className="block text-[11px] text-soft mt-0.5">{item.purpose}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <form onSubmit={submitM365} className="space-y-4" noValidate data-testid="m365-connect-form">
                <p className="mono text-[10px] tracking-[.16em] text-soft uppercase">3. Connect &amp; test read-only Graph access</p>

                <div>
                  <label htmlFor={`${formId}-m365-name`} className={FIELD_LABEL}>Environment name</label>
                  <input
                    id={`${formId}-m365-name`}
                    type="text"
                    value={m365Name}
                    onChange={e => setM365Name(e.target.value)}
                    maxLength={100}
                    placeholder="e.g. Corporate Microsoft 365"
                    className={FIELD_BOX}
                    required
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label htmlFor={`${formId}-m365-tenant`} className={FIELD_LABEL}>Entra Tenant ID</label>
                    <input
                      id={`${formId}-m365-tenant`}
                      type="text"
                      value={tenantId}
                      onChange={e => setTenantId(e.target.value)}
                      maxLength={64}
                      placeholder="00000000-0000-0000-0000-000000000000"
                      spellCheck={false}
                      autoComplete="off"
                      className={`${FIELD_BOX} mono`}
                      required
                    />
                  </div>
                  <div>
                    <label htmlFor={`${formId}-m365-client`} className={FIELD_LABEL}>Application (Client) ID</label>
                    <input
                      id={`${formId}-m365-client`}
                      type="text"
                      value={clientId}
                      onChange={e => setClientId(e.target.value)}
                      maxLength={64}
                      placeholder="00000000-0000-0000-0000-000000000000"
                      spellCheck={false}
                      autoComplete="off"
                      className={`${FIELD_BOX} mono`}
                      required
                    />
                  </div>
                </div>

                <div>
                  <label htmlFor={`${formId}-m365-secret`} className={FIELD_LABEL}>Client Secret Value</label>
                  <div className="relative">
                    <input
                      id={`${formId}-m365-secret`}
                      type={showSecret ? 'text' : 'password'}
                      value={clientSecret}
                      onChange={e => setClientSecret(e.target.value)}
                      maxLength={512}
                      autoComplete="new-password"
                      spellCheck={false}
                      className={`${FIELD_BOX} mono pr-12`}
                      aria-describedby={`${formId}-m365-secret-help`}
                      required
                    />
                    <button
                      type="button"
                      onClick={() => setShowSecret(v => !v)}
                      aria-label={showSecret ? 'Hide client secret' : 'Show client secret'}
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 min-w-[38px] min-h-[38px] flex items-center justify-center text-soft hover:text-ink"
                    >
                      {showSecret ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
                    </button>
                  </div>
                  <p id={`${formId}-m365-secret-help`} className="text-[11px] text-soft mt-1.5">
                    Sealed asymmetrically with X25519+AES-256-GCM before storage. The public API cannot decrypt it and it is never displayed again.
                  </p>
                </div>

                <div>
                  <label htmlFor={`${formId}-m365-expiry`} className={FIELD_LABEL}>Secret expiry date (optional)</label>
                  <input
                    id={`${formId}-m365-expiry`}
                    type="date"
                    value={secretExpiry}
                    onChange={e => setSecretExpiry(e.target.value)}
                    className={FIELD_BOX}
                    aria-describedby={`${formId}-m365-expiry-help`}
                  />
                  <p id={`${formId}-m365-expiry-help`} className="text-[11px] text-soft mt-1.5">
                    Used only to warn your team before the Entra client secret expires.
                  </p>
                </div>

                {submitError && (
                  <p role="alert" className="text-xs mono text-warn" data-testid="setup-error">{submitError}</p>
                )}

                <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-line">
                  <button type="button" className="btn btn-ghost touch-target" onClick={handleClose} disabled={submitting}>
                    CANCEL
                  </button>
                  <button
                    type="submit"
                    className="btn btn-solid touch-target"
                    disabled={submitting}
                    data-testid="m365-connect-submit"
                  >
                    {submitting ? 'SEALING & CONNECTING…' : 'CONNECT & TEST MICROSOFT 365'}
                  </button>
                </div>
              </form>
            </div>
          )
        )}
      </div>
    </Drawer>
  );
}

// ── Edit / Rotate Secret Drawer ─────────────────────────────────────────────

function EditConnectionDrawer({
  connection,
  providers,
  onClose,
  onUpdated,
}: {
  connection: PostureConnection | null;
  providers: PostureProviderInfo[];
  onClose: () => void;
  onUpdated: (conn: PostureConnection) => void;
}) {
  const toast = useToast();
  const formId = useId();
  const awsProvider = providers.find(p => p.id === 'aws');
  const maxRegions = awsProvider?.max_regions ?? 5;
  const allowedRegions = awsProvider?.allowed_regions ?? ['eu-west-1', 'af-south-1', 'us-east-1'];

  const [displayName, setDisplayName] = useState('');
  const [regions, setRegions] = useState<string[]>([]);
  const [newSecret, setNewSecret] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [expiryDate, setExpiryDate] = useState('');
  const [clearExpiry, setClearExpiry] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!connection) {
      setNewSecret('');
      setShowSecret(false);
      setError(null);
      return;
    }
    setDisplayName(connection.display_name);
    setRegions(Array.isArray(connection.config?.regions) ? connection.config.regions : ['eu-west-1']);
    setNewSecret('');
    setShowSecret(false);
    setExpiryDate(connection.secret_expires_at ? connection.secret_expires_at.slice(0, 10) : '');
    setClearExpiry(false);
    setError(null);
  }, [connection]);

  const toggleRegion = (r: string) => {
    setRegions(prev => {
      if (prev.includes(r)) return prev.length > 1 ? prev.filter(x => x !== r) : prev;
      if (prev.length >= maxRegions) {
        toast(`Select at most ${maxRegions} AWS regions per connection.`);
        return prev;
      }
      return [...prev, r];
    });
  };

  const handleClose = () => {
    setNewSecret('');
    setShowSecret(false);
    onClose();
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!connection) return;
    setError(null);
    const name = displayName.trim();
    if (name.length < 2) return setError('Display name must be at least 2 characters.');

    const body: Parameters<typeof updatePostureConnection>[1] = {};
    if (name !== connection.display_name) body.display_name = name;
    if (connection.provider === 'aws') {
      const prevRegions = Array.isArray(connection.config?.regions) ? connection.config.regions : [];
      if (JSON.stringify([...regions].sort()) !== JSON.stringify([...prevRegions].sort())) {
        body.regions = regions;
      }
    } else {
      const secret = newSecret.trim();
      if (secret.length > 0) {
        if (secret.length < 8) return setError('Replacement client secret must be at least 8 characters.');
        body.client_secret = secret;
      }
      if (clearExpiry || (connection.secret_expires_at && !expiryDate)) {
        body.clear_secret_expiry = true;
      } else if (expiryDate && expiryDate !== (connection.secret_expires_at || '').slice(0, 10)) {
        body.secret_expires_at = `${expiryDate}T23:59:59Z`;
      }
    }

    if (Object.keys(body).length === 0) {
      toast('No changes to save');
      handleClose();
      return;
    }

    setSaving(true);
    try {
      const res = await updatePostureConnection(connection.id, body);
      toast(body.client_secret ? 'Connection updated and secret rotated' : 'Connection updated');
      onUpdated(res.connection);
      handleClose();
    } catch (err) {
      setError(humanError(err, 'Could not save connection changes.'));
    } finally {
      // Always wipe plaintext replacement secret and hide reveal toggle on both success and failure.
      setNewSecret('');
      setShowSecret(false);
      setSaving(false);
    }
  };

  return (
    <Drawer
      open={Boolean(connection)}
      onClose={handleClose}
      eyebrow={connection ? PROVIDER_LABEL[connection.provider] : 'EDIT'}
      title={connection ? `Edit ${connection.display_name}` : 'Edit connection'}
      icon={<Pencil size={15} />}
      size="lg"
      clearOnClose
    >
      {connection && (
        <form onSubmit={submit} className="space-y-5 pb-8" noValidate data-testid="edit-connection-form">
          <div>
            <label htmlFor={`${formId}-name`} className={FIELD_LABEL}>Environment name</label>
            <input
              id={`${formId}-name`}
              type="text"
              value={displayName}
              onChange={e => setDisplayName(e.target.value)}
              maxLength={100}
              className={FIELD_BOX}
              required
            />
          </div>

          {connection.provider === 'aws' ? (
            <>
              <div className="p-3 rounded border border-line bg-inset/40 text-xs space-y-1">
                <p className="mono text-[10px] tracking-[.16em] text-soft uppercase">Immutable AWS Role</p>
                <p className="mono text-ink break-all">{connection.config?.role_arn || '—'}</p>
                <p className="text-soft">To switch roles or accounts, disconnect this environment and connect the new role.</p>
              </div>
              <fieldset className="space-y-2">
                <legend className={FIELD_LABEL}>
                  AWS regions ({regions.length} of {maxRegions} selected)
                </legend>
                <div className="flex flex-wrap gap-2">
                  {allowedRegions.map(r => {
                    const active = regions.includes(r);
                    return (
                      <button
                        key={r}
                        type="button"
                        onClick={() => toggleRegion(r)}
                        aria-pressed={active}
                        className={`px-2.5 py-1.5 rounded border text-xs mono transition-colors min-h-[36px] ${
                          active
                            ? 'border-accent bg-accent/15 text-ink'
                            : 'border-line bg-inset/50 text-soft hover:text-ink hover:border-line-strong'
                        }`}
                      >
                        {r}
                      </button>
                    );
                  })}
                </div>
              </fieldset>
            </>
          ) : (
            <>
              <div className="p-3 rounded border border-line bg-inset/40 text-xs space-y-1">
                <p className="mono text-[10px] tracking-[.16em] text-soft uppercase">Entra App Registration</p>
                <p className="mono text-ink break-all">Tenant: {connection.config?.tenant_id || connection.external_account_id || '—'}</p>
                <p className="mono text-ink break-all">Client: {connection.config?.client_id || '—'}</p>
                {connection.secret_hint && <p className="mono text-soft">Current secret: {connection.secret_hint}</p>}
              </div>

              <div>
                <label htmlFor={`${formId}-secret`} className={FIELD_LABEL}>Rotate client secret (optional)</label>
                <div className="relative">
                  <input
                    id={`${formId}-secret`}
                    type={showSecret ? 'text' : 'password'}
                    value={newSecret}
                    onChange={e => setNewSecret(e.target.value)}
                    maxLength={512}
                    autoComplete="new-password"
                    spellCheck={false}
                    placeholder="Leave blank to keep the existing sealed secret"
                    className={`${FIELD_BOX} mono pr-12`}
                  />
                  <button
                    type="button"
                    onClick={() => setShowSecret(v => !v)}
                    aria-label={showSecret ? 'Hide replacement secret' : 'Show replacement secret'}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 min-w-[38px] min-h-[38px] flex items-center justify-center text-soft hover:text-ink"
                  >
                    {showSecret ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
                  </button>
                </div>
              </div>

              <div className="space-y-2">
                <label htmlFor={`${formId}-expiry`} className={FIELD_LABEL}>Secret expiry date</label>
                <input
                  id={`${formId}-expiry`}
                  type="date"
                  value={clearExpiry ? '' : expiryDate}
                  onChange={e => { setClearExpiry(false); setExpiryDate(e.target.value); }}
                  disabled={clearExpiry}
                  className={FIELD_BOX}
                />
                {connection.secret_expires_at && (
                  <label className="flex items-center gap-2 text-xs text-soft cursor-pointer pt-1">
                    <input
                      type="checkbox"
                      checked={clearExpiry}
                      onChange={e => setClearExpiry(e.target.checked)}
                    />
                    <span>Clear recorded secret expiry date</span>
                  </label>
                )}
              </div>
            </>
          )}

          {error && <p role="alert" className="text-xs mono text-warn">{error}</p>}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-line">
            <button type="button" className="btn btn-ghost touch-target" onClick={handleClose} disabled={saving}>
              CANCEL
            </button>
            <button type="submit" className="btn btn-solid touch-target" disabled={saving}>
              {saving ? 'SAVING…' : 'SAVE CHANGES'}
            </button>
          </div>
        </form>
      )}
    </Drawer>
  );
}

// ── Check Detail Drawer ─────────────────────────────────────────────────────

function CheckDetailDrawer({
  check,
  connectionName,
  zone,
  onClose,
}: {
  check: PostureCheckResult | null;
  connectionName: string;
  zone: string;
  onClose: () => void;
}) {
  const evidenceEntries = useMemo(() => {
    if (!check?.evidence || typeof check.evidence !== 'object') return [];
    return Object.entries(check.evidence);
  }, [check]);

  return (
    <Drawer
      open={Boolean(check)}
      onClose={onClose}
      eyebrow={check ? `${PROVIDER_LABEL[check.provider]} · ${check.check_key}` : 'CHECK DETAIL'}
      title={check?.title || 'Posture check'}
      icon={<Shield size={15} />}
      size="lg"
    >
      {check && (
        <div className="space-y-5 pb-8" data-testid="check-detail-drawer">
          <div className="flex flex-wrap items-center gap-2">
            <span className="uppercase">
              <StatusChip level={CHECK_CHIP[check.status].level}>{CHECK_CHIP[check.status].label}</StatusChip>
            </span>
            <span className="uppercase">
              <StatusChip level={SEV_CHIP[check.severity]}>{check.severity}</StatusChip>
            </span>
            <span className="tag uppercase">{PROVIDER_LABEL[check.provider]}</span>
            <span className="text-xs mono text-soft">{connectionName}</span>
          </div>

          <div className="p-4 rounded-lg border border-line bg-inset/40 space-y-2">
            <p className="mono text-[10px] tracking-[.16em] text-soft uppercase">Observed summary</p>
            <p className="text-sm text-ink leading-relaxed break-words">{check.summary}</p>
            <p className="text-xs mono text-soft">
              Resources failing: <span className="text-ink">{check.resources_failing}</span> of{' '}
              <span className="text-ink">{check.resources_evaluated}</span> evaluated · observed{' '}
              {fmtTimeZone(check.observed_at, zone)}
            </p>
          </div>

          {check.controls.length > 0 && (
            <div className="space-y-2">
              <p className="mono text-[10px] tracking-[.16em] text-soft uppercase">Mapped NDPA 2023 readiness controls</p>
              <ul className="space-y-1.5">
                {check.controls.map(ctrl => (
                  <li key={ctrl} className="flex items-center justify-between gap-2 p-2.5 rounded border border-line bg-raised text-xs">
                    <span className="text-ink">{CONTROL_LABELS[ctrl] || ctrl}</span>
                    <Link to="/comply" className="text-accent hover:underline mono inline-flex items-center gap-1 shrink-0">
                      VIEW <ArrowUpRight size={12} aria-hidden="true" />
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {check.remediation_hint && (
            <div className="p-4 rounded-lg border border-line bg-raised space-y-1.5">
              <p className="mono text-[10px] tracking-[.16em] text-soft uppercase">Recommended remediation</p>
              <p className="text-xs text-ink leading-relaxed break-words">{check.remediation_hint}</p>
            </div>
          )}

          {evidenceEntries.length > 0 && (
            <div className="space-y-2">
              <p className="mono text-[10px] tracking-[.16em] text-soft uppercase">Control-plane evidence metadata</p>
              <dl className="rounded-lg border border-line divide-y divide-line overflow-hidden text-xs">
                {evidenceEntries.map(([k, v]) => (
                  <div key={k} className="p-3 bg-inset/30 flex flex-col gap-1">
                    <dt className="mono text-[10.5px] text-soft break-words">{k}</dt>
                    <dd className="mono text-ink break-all whitespace-pre-wrap">
                      {typeof v === 'object' && v !== null ? JSON.stringify(v, null, 2) : String(v)}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
        </div>
      )}
    </Drawer>
  );
}

// ── Main Page ───────────────────────────────────────────────────────────────

export default function Posture() {
  const { organization } = useAuth();
  const orgZone = useOrgZone();
  const suspended = useOrgSuspended();
  const confirm = useConfirm();
  const toast = useToast();

  const isAdmin = ['owner', 'admin'].includes(organization?.membership_role || 'member');
  const canMutate = isAdmin && !suspended;

  const [overview, setOverview] = useState<PostureOverview | null>(null);
  const [providersRes, setProvidersRes] = useState<PostureProvidersResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [disabledFlag, setDisabledFlag] = useState(false);
  const [gated, setGated] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Filters
  const [providerFilter, setProviderFilter] = useState<'all' | PostureProviderId>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | PostureCheckStatus>('all');
  const [severityFilter, setSeverityFilter] = useState<'all' | PostureCheckSeverity>('all');
  const [search, setSearch] = useState('');

  // Drawers & live run tracking
  const [setupOpen, setSetupOpen] = useState(false);
  const [editingConn, setEditingConn] = useState<PostureConnection | null>(null);
  const [selectedCheck, setSelectedCheck] = useState<PostureCheckResult | null>(null);
  const [activeRuns, setActiveRuns] = useState<Record<string, PostureRun>>({});
  const [busyConnId, setBusyConnId] = useState<string | null>(null);

  const loadSeq = useRef(0);

  const load = useCallback(async (manual = false) => {
    const seq = ++loadSeq.current;
    setLoading(true);
    setError(null);
    try {
      const [ov, prov] = await Promise.all([getPostureOverview(), getPostureProviders()]);
      if (seq !== loadSeq.current) return;
      setOverview(ov);
      setProvidersRes(prov);
      setDisabledFlag(false);
      setGated(false);
    } catch (e) {
      if (seq !== loadSeq.current) return;
      const st = (e as { status?: number })?.status;
      if (st === 404) {
        setDisabledFlag(true);
        setGated(false);
      } else if (isGrowthGate(e)) {
        setGated(true);
        setDisabledFlag(false);
      } else {
        setError(humanError(e, 'Something went wrong on our side. Try again in a moment.'));
        if (manual) toast('Internal posture was not refreshed.');
      }
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void load();
    return () => {
      loadSeq.current += 1;
    };
  }, [load]);

  // Poll any queued or running posture runs sequentially until terminal or 3-minute cap.
  const activeRunsRef = useRef<Record<string, PostureRun>>({});
  activeRunsRef.current = activeRuns;
  const pollStartedRef = useRef<Record<string, number>>({});
  const activeRunIdsKey = useMemo(
    () => Object.values(activeRuns)
      .filter(r => r.status === 'queued' || r.status === 'running')
      .map(r => r.id)
      .sort()
      .join(','),
    [activeRuns],
  );

  useEffect(() => {
    if (!activeRunIdsKey) return;
    let cancelled = false;
    let timer: number | undefined;
    const MAX_POLL_MS = 180_000;

    const schedule = () => {
      if (!cancelled) timer = window.setTimeout(() => void tick(), 2500);
    };

    const tick = async () => {
      if (cancelled) return;
      const snapshot = Object.values(activeRunsRef.current).filter(
        r => r.status === 'queued' || r.status === 'running',
      );
      if (snapshot.length === 0) return;

      const now = Date.now();
      const timedOutIds: Record<string, string> = {};
      const toPoll: PostureRun[] = [];
      for (const run of snapshot) {
        const started = pollStartedRef.current[run.id] ?? now;
        pollStartedRef.current[run.id] = started;
        if (now - started >= MAX_POLL_MS) {
          timedOutIds[run.connection_id] = run.id;
          delete pollStartedRef.current[run.id];
        } else {
          toPoll.push(run);
        }
      }

      if (Object.keys(timedOutIds).length > 0) {
        setActiveRuns(prev => {
          let changed = false;
          const next = { ...prev };
          for (const [cid, rid] of Object.entries(timedOutIds)) {
            if (next[cid]?.id === rid) {
              delete next[cid];
              changed = true;
            }
          }
          return changed ? next : prev;
        });
        toast('The posture run is still queued or running in the background. Use Refresh to check again.');
      }

      if (toPoll.length === 0) return;

      let anyFinished = false;
      let anyStillActive = false;
      const updates: Record<string, PostureRun> = {};
      for (const run of toPoll) {
        try {
          const detail = await getPostureRun(run.id);
          if (cancelled) return;
          updates[run.connection_id] = detail.run;
          if (detail.run.status !== 'queued' && detail.run.status !== 'running') {
            anyFinished = true;
            delete pollStartedRef.current[run.id];
            if (detail.run.status === 'completed') {
              toast(detail.run.kind === 'test' ? 'Connectivity test succeeded' : 'Internal posture check completed');
            } else if (detail.run.status === 'failed') {
              toast(detail.run.error_summary || 'The posture run did not complete.');
            }
          } else {
            anyStillActive = true;
          }
        } catch {
          anyStillActive = true;
        }
      }
      if (cancelled) return;

      if (Object.keys(updates).length > 0) {
        setActiveRuns(prev => {
          let changed = false;
          const next = { ...prev };
          for (const [cid, r] of Object.entries(updates)) {
            if (prev[cid]?.id !== r.id) continue;
            if (r.status === 'queued' || r.status === 'running') {
              if (prev[cid].status !== r.status) {
                next[cid] = r;
                changed = true;
              }
            } else {
              delete next[cid];
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
      if (anyFinished) void load();
      if (anyStillActive) schedule();
    };

    schedule();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [activeRunIdsKey, load, toast]);

  const queueRun = async (conn: PostureConnection, kind: 'test' | 'collect') => {
    setBusyConnId(conn.id);
    try {
      const res = kind === 'test'
        ? await testPostureConnection(conn.id)
        : await collectPostureConnection(conn.id);
      setActiveRuns(prev => ({ ...prev, [conn.id]: res.run }));
      toast(kind === 'test' ? `Connectivity test queued for ${conn.display_name}` : `Posture check queued for ${conn.display_name}`);
    } catch (e) {
      toast(humanError(e, `Could not queue a ${kind} run right now.`));
    } finally {
      setBusyConnId(null);
    }
  };

  const handleDisconnect = async (conn: PostureConnection) => {
    const ok = await confirm({
      title: `Disconnect ${conn.display_name}?`,
      confirmLabel: 'Disconnect environment',
      danger: true,
      body: `Cyphward will stop collecting read-only posture data from this ${PROVIDER_LABEL[conn.provider]} environment.`,
      irreversible: 'Stored credentials are wiped immediately and any queued runs are cancelled. Past issued evidence packs are unchanged.',
    });
    if (!ok) return;
    setBusyConnId(conn.id);
    try {
      await disconnectPostureConnection(conn.id);
      setActiveRuns(prev => {
        const next = { ...prev };
        delete next[conn.id];
        return next;
      });
      toast(`${conn.display_name} disconnected and credentials wiped`);
      void load();
    } catch (e) {
      toast(humanError(e, 'Could not disconnect this environment.'));
    } finally {
      setBusyConnId(null);
    }
  };

  const connNameMap = useMemo(() => {
    const map: Record<string, string> = {};
    for (const c of overview?.connections || []) map[c.id] = c.display_name;
    return map;
  }, [overview]);

  const filteredChecks = useMemo(() => {
    const q = search.trim().toLowerCase();
    return [...(overview?.checks || [])]
      .filter(c => (providerFilter === 'all' || c.provider === providerFilter))
      .filter(c => (statusFilter === 'all' || c.status === statusFilter))
      .filter(c => (severityFilter === 'all' || c.severity === severityFilter))
      .filter(c => !q || `${c.title} ${c.check_key} ${c.summary} ${connNameMap[c.connection_id] || ''}`.toLowerCase().includes(q))
      .sort((a, b) =>
        (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9)
        || (SEV_ORDER[a.severity] ?? 9) - (SEV_ORDER[b.severity] ?? 9)
        || a.title.localeCompare(b.title),
      );
  }, [overview, providerFilter, statusFilter, severityFilter, search, connNameMap]);

  if (loading && !overview && !disabledFlag && !gated && !error) {
    return <PostureSkeleton />;
  }

  if (disabledFlag) {
    return (
      <div className="space-y-6 max-w-5xl mx-auto pb-12 content-fade-in" data-testid="posture-disabled">
        <PageHead
          title="Internal posture"
          note="Read-only AWS and Microsoft 365 configuration checks feeding your NDPA 2023 readiness register."
        />
        <EmptyPanel
          icon={<Cloud size={22} />}
          title="Internal read-only posture is not enabled on this deployment yet"
          help="When enabled, you can connect AWS via cross-account AssumeRole (no static keys) and Microsoft 365 via a read-only Entra App Registration to gather internal cloud and identity readiness evidence."
          action={
            <Link to="/comply" className="btn btn-solid btn-mini touch-target">
              RETURN TO COMPLIANCE
            </Link>
          }
        />
      </div>
    );
  }

  if (gated) {
    return (
      <div className="space-y-6 max-w-5xl mx-auto pb-12 content-fade-in">
        <PageHead
          title="Internal posture"
          note="Read-only AWS and Microsoft 365 configuration checks feeding your NDPA 2023 readiness register."
        />
        <GrowthGate what="Internal read-only posture (AWS and Microsoft 365)" />
      </div>
    );
  }

  if (error && !overview) {
    return (
      <div className="max-w-7xl mx-auto pb-16 content-fade-in">
        <ErrorPanel title="We could not load internal posture" message={error} onRetry={() => void load(true)} retrying={loading} />
      </div>
    );
  }

  const connections = overview?.connections || [];
  const summary = overview?.summary || { pass: 0, fail: 0, not_evaluated: 0, not_applicable: 0, total: 0, active_connections: 0 };
  const maxConnections = providersRes?.max_connections_per_org ?? 5;
  const atLimit = connections.length >= maxConnections;
  const hasFilters = providerFilter !== 'all' || statusFilter !== 'all' || severityFilter !== 'all' || Boolean(search.trim());

  return (
    <div className="space-y-6 max-w-7xl mx-auto pb-12 content-fade-in" data-testid="posture-page">
      <PageHead
        title="Internal posture"
        note="Read-only AWS and Microsoft 365 configuration checks feeding your NDPA 2023 readiness register."
        actions={
          <>
            {!canMutate && (
              <span className="inline-flex items-center gap-1.5 text-xs mono text-soft px-2.5 py-1.5 rounded border border-line bg-inset/50">
                <Lock size={12} aria-hidden="true" /> {suspended ? 'Workspace paused' : 'View only'}
              </span>
            )}
            <button
              type="button"
              onClick={() => void load(true)}
              disabled={loading}
              aria-label="Refresh internal posture"
              className="flex items-center justify-center gap-2 px-3 py-2 rounded text-xs mono border border-line bg-raised hover:border-line-strong hover:text-ink transition-colors min-h-[44px] btn-tactile"
            >
              <RefreshCw size={14} className={loading ? 'animate-spin motion-reduce:animate-none' : ''} aria-hidden="true" />
              <span>Refresh</span>
            </button>
            {isAdmin && (
              <button
                type="button"
                onClick={() => setSetupOpen(true)}
                disabled={!canMutate || atLimit}
                title={atLimit ? `Maximum of ${maxConnections} active environments reached` : undefined}
                className="btn btn-solid inline-flex items-center justify-center gap-2 min-h-[44px]"
                data-testid="connect-environment-btn"
              >
                <Plus size={14} aria-hidden="true" />
                <span>CONNECT ENVIRONMENT</span>
              </button>
            )}
          </>
        }
      />

      {!isAdmin && <ReadOnlyNote />}
      {error && <ErrorPanel title="Latest refresh did not finish" message={error} onRetry={() => void load(true)} retrying={loading} />}

      {/* Read-only scope & readiness disclaimer */}
      <div role="note" className="flex items-start gap-2.5 p-3.5 rounded border border-accent/30 bg-accent/5 text-xs text-ink leading-relaxed" data-testid="posture-scope-banner">
        <Info size={14} className="text-accent flex-none mt-0.5" aria-hidden="true" />
        <span>
          <strong>Read-only control-plane evidence only.</strong> Cyphward inspects cloud and identity configuration metadata
          using scoped read-only access (AWS <span className="mono">sts:AssumeRole</span> with server-generated{' '}
          <span className="mono">ExternalId</span>, or single-tenant Entra read-only Graph permissions). It does not inspect
          S3 object contents, database rows, emails, files, or internal LAN hosts. Results provide technical readiness evidence,
          not legal advice.
        </span>
      </div>

      {/* Summary KPI cards */}
      <section aria-label="Posture check summary" className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <div className={`${CARD} p-4`}>
          <p className="mono text-[10px] tracking-[.16em] text-soft uppercase">Environments</p>
          <p className="text-2xl font-semibold text-ink mt-1 mono">{summary.active_connections}</p>
          <p className="text-[11px] text-soft mt-0.5">of {maxConnections} max active</p>
        </div>

        {([
          ['fail', 'Failing checks', summary.fail, 'text-accent'],
          ['not_evaluated', 'Not evaluated', summary.not_evaluated, 'text-warn'],
          ['pass', 'Passing checks', summary.pass, 'text-ok'],
          ['not_applicable', 'Not applicable', summary.not_applicable, 'text-soft'],
        ] as const).map(([key, label, count, tone]) => (
          <button
            key={key}
            type="button"
            onClick={() => setStatusFilter(prev => (prev === key ? 'all' : key))}
            aria-pressed={statusFilter === key}
            className={`${CARD} p-4 text-left transition-colors hover:border-line-strong ${
              statusFilter === key ? '!border-accent ring-1 ring-accent/30' : ''
            }`}
          >
            <p className="mono text-[10px] tracking-[.16em] text-soft uppercase">{label}</p>
            <p className={`text-2xl font-semibold mt-1 mono ${tone}`}>{count}</p>
            <p className="text-[11px] text-soft mt-0.5">{statusFilter === key ? 'Filtering list' : 'Click to filter'}</p>
          </button>
        ))}
      </section>

      {/* Connected Environments */}
      <section aria-label="Connected environments" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="mono text-[10px] tracking-[.16em] text-soft uppercase">Connected environments</p>
            <h2 className="text-base font-semibold text-ink mt-0.5">AWS accounts &amp; Microsoft 365 tenants</h2>
          </div>
          <Link to="/comply" className="text-xs mono text-accent hover:underline inline-flex items-center gap-1 min-h-[36px]">
            VIEW NDPA READINESS REGISTER <ArrowUpRight size={13} aria-hidden="true" />
          </Link>
        </div>

        {connections.length === 0 ? (
          <EmptyPanel
            icon={<Cloud size={22} />}
            title="No internal environments connected yet"
            help="Connect a read-only AWS IAM role or a single-tenant Microsoft 365 App Registration to collect cloud and identity control evidence for your NDPA 2023 readiness register."
            action={
              canMutate ? (
                <button
                  type="button"
                  onClick={() => setSetupOpen(true)}
                  className="btn btn-solid btn-mini touch-target"
                >
                  <Plus size={12} aria-hidden="true" /> CONNECT ENVIRONMENT
                </button>
              ) : undefined
            }
          />
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {connections.map(conn => {
              const chip = CONN_CHIP[conn.status] || CONN_CHIP.pending;
              const liveRun = activeRuns[conn.id];
              const isBusy = busyConnId === conn.id || Boolean(liveRun);
              const expDays = daysUntil(conn.secret_expires_at);
              const regions = Array.isArray(conn.config?.regions) ? conn.config.regions : [];

              return (
                <article key={conn.id} className={`${CARD} p-4 sm:p-5 space-y-3.5`} data-testid={`connection-card-${conn.provider}`}>
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="tag uppercase">{PROVIDER_LABEL[conn.provider]}</span>
                        <span className="uppercase">
                          <StatusChip level={chip.level}>{chip.label}</StatusChip>
                        </span>
                      </div>
                      <h3 className="text-base font-semibold text-ink mt-1.5 break-words">{conn.display_name}</h3>
                    </div>
                  </div>

                  <dl className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                    <div className="p-2.5 rounded border border-line bg-inset/40 min-w-0">
                      <dt className="mono text-[10px] text-soft uppercase">
                        {conn.provider === 'aws' ? 'AWS Account ID' : 'Entra Tenant ID'}
                      </dt>
                      <dd className="mono text-ink mt-0.5 break-all">
                        {conn.external_account_id || conn.config?.tenant_id || 'Pending first test'}
                      </dd>
                    </div>
                    <div className="p-2.5 rounded border border-line bg-inset/40 min-w-0">
                      <dt className="mono text-[10px] text-soft uppercase">Last collected</dt>
                      <dd className="mono text-ink mt-0.5">
                        {conn.last_collected_at ? fmtTimeZone(conn.last_collected_at, orgZone) : 'Not collected yet'}
                      </dd>
                    </div>
                  </dl>

                  {conn.provider === 'aws' && regions.length > 0 && (
                    <p className="text-xs text-soft break-words">
                      <span className="mono text-[10.5px] uppercase mr-1.5">Regions:</span>
                      <span className="mono text-ink">{regions.join(', ')}</span>
                    </p>
                  )}

                  {conn.provider === 'microsoft_365' && (
                    <div className="flex flex-wrap items-center gap-2 text-xs text-soft">
                      <span className="inline-flex items-center gap-1 mono">
                        <KeyRound size={12} aria-hidden="true" />
                        {conn.secret_hint || 'Sealed secret stored'}
                      </span>
                      {conn.secret_expires_at && (
                        <span
                          className={`mono text-[11px] ${
                            expDays !== null && expDays <= 14 ? 'text-warn font-medium' : 'text-soft'
                          }`}
                        >
                          · {expDays !== null && expDays <= 0
                            ? `secret expired (${fmtDayZone(conn.secret_expires_at, orgZone)})`
                            : `expires ${fmtDayZone(conn.secret_expires_at, orgZone)}`}
                        </span>
                      )}
                    </div>
                  )}

                  {liveRun && (
                    <div role="status" aria-live="polite" className="p-2.5 rounded border border-accent/30 bg-accent/5 text-xs mono text-ink flex items-center gap-2">
                      <RefreshCw size={12} className="animate-spin motion-reduce:animate-none text-accent shrink-0" aria-hidden="true" />
                      <span>
                        {liveRun.kind === 'test' ? 'Connectivity test' : 'Posture collection'} {liveRun.status}…
                      </span>
                    </div>
                  )}

                  {!liveRun && conn.status === 'error' && conn.last_error_summary && (
                    <div role="alert" className="p-2.5 rounded border border-accent/30 bg-accent/5 text-xs text-ink flex items-start gap-2">
                      <AlertTriangle size={13} className="text-accent shrink-0 mt-0.5" aria-hidden="true" />
                      <span className="break-words">{conn.last_error_summary}</span>
                    </div>
                  )}

                  {isAdmin && (
                    <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-line">
                      <button
                        type="button"
                        onClick={() => void queueRun(conn, 'collect')}
                        disabled={!canMutate || isBusy}
                        className="btn-mini inline-flex items-center gap-1.5 touch-target"
                        data-testid={`collect-btn-${conn.id}`}
                      >
                        <Play size={11} aria-hidden="true" /> RUN CHECK
                      </button>
                      <button
                        type="button"
                        onClick={() => void queueRun(conn, 'test')}
                        disabled={!canMutate || isBusy}
                        className="btn-mini inline-flex items-center gap-1.5 touch-target"
                        data-testid={`test-btn-${conn.id}`}
                      >
                        <RefreshCw size={11} aria-hidden="true" /> TEST
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingConn(conn)}
                        disabled={!canMutate || isBusy}
                        className="btn-mini inline-flex items-center gap-1.5 touch-target"
                        data-testid={`edit-btn-${conn.id}`}
                      >
                        <Pencil size={11} aria-hidden="true" /> EDIT
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDisconnect(conn)}
                        disabled={busyConnId === conn.id}
                        className="btn-mini inline-flex items-center gap-1.5 touch-target !text-warn sm:ml-auto"
                        data-testid={`disconnect-btn-${conn.id}`}
                        title={suspended ? 'Disconnect remains available while paused so credentials can always be revoked' : undefined}
                      >
                        <Unplug size={11} aria-hidden="true" /> DISCONNECT
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* Observed Checks Table */}
      <section aria-label="Observed posture checks" className="space-y-3">
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-3">
          <div>
            <p className="mono text-[10px] tracking-[.16em] text-soft uppercase">Latest observed checks</p>
            <h2 className="text-base font-semibold text-ink mt-0.5">Control-plane configuration findings</h2>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="relative flex-1 sm:flex-none sm:w-56">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-soft pointer-events-none" aria-hidden="true" />
              <input
                type="search"
                aria-label="Search posture checks"
                placeholder="Search checks…"
                value={search}
                onChange={e => setSearch(e.target.value)}
                className="w-full pl-8 pr-3 py-2 rounded border border-line bg-raised text-xs text-ink placeholder:text-soft focus:border-accent outline-none min-h-[38px]"
              />
            </label>
            <select
              aria-label="Filter by provider"
              value={providerFilter}
              onChange={e => setProviderFilter(e.target.value as 'all' | PostureProviderId)}
              className="px-2.5 py-2 rounded border border-line bg-raised text-xs text-ink min-h-[38px]"
            >
              <option value="all">All providers</option>
              <option value="aws">AWS</option>
              <option value="microsoft_365">Microsoft 365</option>
            </select>
            <select
              aria-label="Filter by check status"
              value={statusFilter}
              onChange={e => setStatusFilter(e.target.value as 'all' | PostureCheckStatus)}
              className="px-2.5 py-2 rounded border border-line bg-raised text-xs text-ink min-h-[38px]"
            >
              <option value="all">All statuses</option>
              <option value="fail">Fail</option>
              <option value="not_evaluated">Not evaluated</option>
              <option value="pass">Pass</option>
              <option value="not_applicable">Not applicable</option>
            </select>
            <select
              aria-label="Filter by severity"
              value={severityFilter}
              onChange={e => setSeverityFilter(e.target.value as 'all' | PostureCheckSeverity)}
              className="px-2.5 py-2 rounded border border-line bg-raised text-xs text-ink min-h-[38px]"
            >
              <option value="all">All severities</option>
              <option value="critical">Critical</option>
              <option value="high">High</option>
              <option value="medium">Medium</option>
              <option value="low">Low</option>
            </select>
          </div>
        </div>

        <div className="flex items-center justify-between text-xs text-soft">
          <span role="status">
            {filteredChecks.length} {filteredChecks.length === 1 ? 'check' : 'checks'} shown
            {hasFilters ? ' matching your filters' : ''}
          </span>
          {hasFilters && (
            <button
              type="button"
              onClick={() => { setProviderFilter('all'); setStatusFilter('all'); setSeverityFilter('all'); setSearch(''); }}
              className="text-accent hover:underline min-h-[36px] px-2"
            >
              Clear filters
            </button>
          )}
        </div>

        {filteredChecks.length === 0 ? (
          <EmptyPanel
            icon={<Shield size={22} />}
            title={summary.total === 0 ? 'No posture checks collected yet' : 'No checks match your current filters'}
            help={
              summary.total === 0
                ? 'Run a check on a connected AWS or Microsoft 365 environment to populate read-only control evidence.'
                : 'Clear or adjust your filters to see all collected checks.'
            }
          />
        ) : (
          <div className={`${CARD} overflow-hidden`}>
            <div className="overflow-x-auto w-full max-w-full">
              <table className="table-stack w-full text-left text-xs sm:min-w-[740px]">
                <thead>
                  <tr className="border-b border-line bg-inset/40 text-soft text-[11px] mono">
                    <th scope="col" className="py-3 px-4 font-medium">CHECK</th>
                    <th scope="col" className="py-3 px-4 font-medium">PROVIDER</th>
                    <th scope="col" className="py-3 px-4 font-medium">SEVERITY</th>
                    <th scope="col" className="py-3 px-4 font-medium">STATUS</th>
                    <th scope="col" className="py-3 px-4 font-medium">RESOURCES</th>
                    <th scope="col" className="py-3 px-4 font-medium">OBSERVED</th>
                    <th scope="col" className="py-3 px-4 font-medium text-right">ACTION</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line/60">
                  {filteredChecks.map(check => {
                    const st = CHECK_CHIP[check.status] || CHECK_CHIP.not_evaluated;
                    const envName = connNameMap[check.connection_id] || PROVIDER_LABEL[check.provider];
                    return (
                      <tr key={check.id} className="hover:bg-inset/40 transition-colors">
                        <td className="py-3 px-4 stack-title">
                          <p className="text-sm text-ink font-medium break-words">{check.title}</p>
                          <p className="text-[11px] text-soft mt-0.5 break-words">{check.summary}</p>
                          <p className="text-[10.5px] mono text-soft mt-0.5">{envName} · {check.check_key}</p>
                        </td>
                        <td data-label="PROVIDER" className="py-3 px-4 whitespace-nowrap">
                          <span className="tag uppercase">{PROVIDER_LABEL[check.provider]}</span>
                        </td>
                        <td data-label="SEVERITY" className="py-3 px-4 whitespace-nowrap uppercase">
                          <StatusChip level={SEV_CHIP[check.severity]}>{check.severity}</StatusChip>
                        </td>
                        <td data-label="STATUS" className="py-3 px-4 whitespace-nowrap uppercase">
                          <StatusChip level={st.level}>{st.label}</StatusChip>
                        </td>
                        <td data-label="RESOURCES" className="py-3 px-4 whitespace-nowrap mono text-ink">
                          {check.resources_failing}/{check.resources_evaluated} failing
                        </td>
                        <td data-label="OBSERVED" className="py-3 px-4 whitespace-nowrap mono text-soft">
                          {fmtDayZone(check.observed_at, orgZone)}
                        </td>
                        <td data-label="ACTION" className="py-3 px-4 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => setSelectedCheck(check)}
                            className="btn-mini touch-target"
                            aria-label={`Inspect ${check.title} for ${envName}`}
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
        )}
      </section>

      <SetupDrawer
        open={setupOpen}
        onClose={() => setSetupOpen(false)}
        providers={providersRes?.providers || []}
        onConnected={(conn, run) => {
          setActiveRuns(prev => ({ ...prev, [conn.id]: run }));
          toast(`${conn.display_name} connected. Initial read-only test queued.`);
          void load();
        }}
      />

      <EditConnectionDrawer
        connection={editingConn}
        providers={providersRes?.providers || []}
        onClose={() => setEditingConn(null)}
        onUpdated={() => void load()}
      />

      <CheckDetailDrawer
        check={selectedCheck}
        connectionName={selectedCheck ? (connNameMap[selectedCheck.connection_id] || PROVIDER_LABEL[selectedCheck.provider]) : ''}
        zone={orgZone}
        onClose={() => setSelectedCheck(null)}
      />
    </div>
  );
}
