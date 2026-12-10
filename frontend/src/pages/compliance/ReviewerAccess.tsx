import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRequestGuard } from '../../lib/pageCache';
import { CompliancePanelSkeleton } from '../../components/skeletons/RouteSkeleton';
import { ChevronDown, Info, Mail, RefreshCw, UserCheck } from 'lucide-react';
import { useConfirm } from '../../components/ConfirmDialog';
import { useToast } from '../../components/Toast';
import { EmptyPanel } from '../../components/ui/StatePanels';
import {
  createReviewerGrant, listReviewerGrants, resendReviewerInvitation, revokeReviewerGrant,
  type ReviewerGrant, type ReviewerGrantList, type ReviewerType,
} from '../../lib/api';
import { FIELD_BOX, FIELD_LABEL, GrowthGate, LoadError, errorText, fmtDayZone, fmtTimeZone } from './shared';

/**
 * Reviewer access (owners only): give a DPCO practitioner or an outsourced DPO time-limited, read-only access to these
 * compliance pages, see what they did, re-send their invitation and end the access at any time. The reviewer is not
 * a member of the organisation and cannot see anything outside the compliance pages. A review note is the reviewer's
 * own note; it never changes a status. Their firm name and licence number are shown as they gave them: Cyphward
 * does not check them, unless the label says it did.
 */

type CardStatus = 'pending' | 'active' | 'expiring' | 'expired' | 'revoked';
const STATUS_TEXT: Record<CardStatus, string> = {
  pending: 'Waiting for the reviewer to open it',
  active: 'In use',
  expiring: 'Ending soon',
  expired: 'Expired',
  revoked: 'Revoked',
};
const STATUS_TONE: Record<CardStatus, string> = {
  pending: 'border-line text-soft', active: 'border-ok/40 text-ok', expiring: 'border-warn/50 text-warn',
  expired: 'border-line text-soft', revoked: 'border-line text-soft',
};
const TYPES: { value: ReviewerType; label: string; help: string }[] = [
  { value: 'dpco_practitioner', label: 'DPCO practitioner', help: 'Asked for their firm and NDPC licence number when they first open it.' },
  { value: 'outsourced_dpo', label: 'Outsourced DPO', help: 'Asked for their firm name when they first open it.' },
];

const DAY_MS = 86400000;

/** The date input value (YYYY-MM-DD) for today plus a number of days, in the browser's calendar. */
function dateValue(plusDays: number): string {
  const d = new Date();
  const utc = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate() + plusDays));
  return utc.toISOString().slice(0, 10);
}

/** Whole calendar days from today to a picked date. The server measures the window itself, on its own clock. */
function daysUntil(value: string): number {
  const [y, m, d] = value.split('-').map(Number);
  const now = new Date();
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) / DAY_MS);
}

function cardStatus(g: ReviewerGrant): CardStatus {
  if ((g.status === 'active' || g.status === 'pending') && g.expiring_soon) return 'expiring';
  return g.status;
}

function GrantCard({ g, zone, resending, onRevoke, onResend }: { g: ReviewerGrant; zone: string; resending: boolean; onRevoke: (g: ReviewerGrant) => void; onResend: (g: ReviewerGrant) => void }) {
  const st = cardStatus(g);
  const live = g.status === 'pending' || g.status === 'active';
  const days = g.days_left ?? 0;
  return (
    <li className="p-4 sm:p-5 border-t border-line first:border-t-0 space-y-3" data-testid={`grant-${g.status}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <p className="text-sm text-ink font-medium break-all"><UserCheck size={13} className="inline mr-1.5 text-accent" aria-hidden="true" />{g.reviewer_email}</p>
          <p className="text-xs text-soft">{g.reviewer_type_label || 'Reviewer type not recorded'} · {g.purpose}</p>
        </div>
        <span className={`tag uppercase border ${STATUS_TONE[st]}`} data-testid="grant-status">{STATUS_TEXT[st]}</span>
      </div>
      <dl className="grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-2 text-xs">
        <div className="col-span-2 min-w-0" data-testid="grant-details">
          <dt className="mono text-[10px] text-soft">FIRM AND LICENCE</dt>
          <dd className="text-ink break-words">
            {g.firm_name ? <>{g.firm_name}{g.licence_number && <> · <span className="mono">{g.licence_number}</span></>}</> : <span className="text-soft">Not given yet</span>}
          </dd>
          {g.details_label && <dd className="text-[11px] text-soft mt-0.5" data-testid="grant-details-label">{g.details_label}</dd>}
        </div>
        <div>
          <dt className="mono text-[10px] text-soft">{live ? 'DAYS LEFT' : 'ENDED'}</dt>
          <dd className="text-ink">{live ? `${days} · ends ${fmtDayZone(g.expires_at, zone)}` : fmtDayZone(g.revoked_at && g.status === 'revoked' ? g.revoked_at : g.expires_at, zone)}</dd>
        </div>
        <div>
          <dt className="mono text-[10px] text-soft">PROGRESS</dt>
          <dd className="text-ink" data-testid="grant-progress">{g.progress?.reviewed ?? 0} reviewed · {g.progress?.clause_checks ?? 0} clause checks</dd>
        </div>
        <div className="col-span-2 sm:col-span-4">
          <dt className="sr-only">Last activity</dt>
          <dd className="text-[11px] mono text-soft">
            Given {fmtDayZone(g.granted_at, zone)}{g.granted_by_name ? ` by ${g.granted_by_name}` : ''} · last activity {g.last_activity_at ? fmtTimeZone(g.last_activity_at, zone) : 'none yet'}
            {g.invitation && g.invitation.sent_count > 0 && <> · invitation sent {g.invitation.sent_count === 1 ? 'once' : `${g.invitation.sent_count} times`}</>}
          </dd>
        </div>
      </dl>
      {live && (
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn-mini inline-flex items-center gap-1.5 touch-target" onClick={() => onResend(g)} disabled={resending} data-testid="resend">
            <Mail size={12} aria-hidden="true" /> {resending ? 'SENDING…' : 'RESEND INVITATION'}
          </button>
          <button type="button" className="btn-mini touch-target" onClick={() => onRevoke(g)} data-testid="revoke">END ACCESS</button>
        </div>
      )}
    </li>
  );
}

export default function ReviewerAccessTab({ zone }: { zone: string }) {
  const toast = useToast();
  const confirm = useConfirm();
  // Reviewer grants and their audit history must always be read fresh.
  const [data, setData] = useState<ReviewerGrantList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [gated, setGated] = useState(false);
  const [email, setEmail] = useState('');
  const [purpose, setPurpose] = useState('');
  const [kind, setKind] = useState<ReviewerType | ''>('');
  const limits = data?.limits ?? { min_days: 1, default_days: 30, max_days: 90, purpose_max: 200 };
  const [expiry, setExpiry] = useState(dateValue(30));
  const [busy, setBusy] = useState(false);
  const [resendingId, setResendingId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [showEnded, setShowEnded] = useState(false);

  const beginLoad = useRequestGuard();
  const load = useCallback(async () => {
    const { isCurrent, isLatest } = beginLoad();
    if (!isCurrent()) return;
    try {
      const fresh = await listReviewerGrants();
      if (!isCurrent()) return;
      setData(fresh);
      setError(null);
    } catch (e) {
      if (!isCurrent()) return;
      if ((e as { status?: number })?.status === 403) setGated(true);
      else setError(errorText(e, 'Could not load reviewer access.'));
    } finally {
      if (!isCurrent() && isLatest()) void load();
    }
  }, [beginLoad]);

  useEffect(() => { void load(); }, [load]);

  const minDate = useMemo(() => dateValue(limits.min_days), [limits.min_days]);
  const maxDate = useMemo(() => dateValue(limits.max_days), [limits.max_days]);
  const current = (data?.grants ?? []).filter(g => g.status === 'pending' || g.status === 'active');
  const ended = (data?.grants ?? []).filter(g => g.status === 'expired' || g.status === 'revoked');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const days = daysUntil(expiry);
    if (!kind) return setFormError('Choose the reviewer type.');
    if (!email.trim() || !purpose.trim()) return setFormError('Enter the reviewer’s email address and the purpose.');
    if (!expiry || days < limits.min_days || days > limits.max_days) {
      return setFormError(`Choose an end date between ${limits.min_days} and ${limits.max_days} days from today.`);
    }
    const typeLabel = TYPES.find(t => t.value === kind)?.label ?? 'reviewer';
    const ok = await confirm({
      title: 'Give this reviewer access?',
      confirmLabel: 'Give access',
      body: (
        <>
          <p><span className="mono text-ink">{email.trim()}</span> will be able to read your compliance pages as {/^[aeiou]/i.test(typeLabel) ? 'an' : 'a'} {typeLabel} until
            about {fmtDayZone(new Date(Date.now() + days * DAY_MS).toISOString(), zone)}. They are not a member of your
            organisation and cannot see scans, findings, domains, billing, settings or your team.</p>
          <p className="mt-2">They can record that they reviewed a requirement and mark a clause reference as reviewed.
            Neither changes any status. We email them an invitation from info@cyphward.com. You can end the access at any time.</p>
        </>
      ),
    });
    if (!ok) return;
    setBusy(true);
    try {
      await createReviewerGrant({ email: email.trim(), days, purpose: purpose.trim(), reviewer_type: kind });
      toast('Reviewer access granted. Invitation sent.');
      setEmail('');
      setPurpose('');
      setKind('');
      setExpiry(dateValue(limits.default_days));
      await load();
    } catch (err) {
      setFormError(errorText(err, 'Could not grant access.'));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (g: ReviewerGrant) => {
    const ok = await confirm({
      title: 'End this reviewer’s access?',
      confirmLabel: 'End access',
      danger: true,
      body: <p>{g.reviewer_email} will lose access to your compliance pages straight away. What they already recorded stays on file. No email is sent.</p>,
    });
    if (!ok) return;
    try {
      await revokeReviewerGrant(g.id);
      toast('Access ended');
      await load();
    } catch (err) {
      toast(errorText(err, 'Could not end the access.'));
      await load();
    }
  };

  const resend = async (g: ReviewerGrant) => {
    if (resendingId === g.id) return;
    setResendingId(g.id);
    try {
      await resendReviewerInvitation(g.id);
      toast(`Invitation sent again to ${g.reviewer_email}`);
      await load();
    } catch (err) {
      const status = (err as { status?: number })?.status;
      toast(status === 429 ? 'The invitation was sent several times already. Try again tomorrow.'
        : status === 409 ? 'That access has already ended.' : 'Could not send the invitation. Try again.');
    } finally {
      setResendingId(cur => (cur === g.id ? null : cur));
    }
  };

  if (gated) return <GrowthGate what="Reviewer access" />;
  if (error && !data) return <LoadError message={error} onRetry={() => void load()} />;
  if (!data) return <CompliancePanelSkeleton section="reviewers" />;

  return (
    <div className="space-y-6" data-testid="reviewer-access">
      <div role="note" className="flex items-start gap-2.5 p-3.5 rounded border border-line bg-raised text-xs text-ink leading-relaxed">
        <Info size={14} className="text-accent flex-none mt-0.5" aria-hidden="true" />
        <span>
          Give a DPCO practitioner or an outsourced DPO read-only access to these compliance pages for a limited time. {data.note} Firm
          names and licence numbers are shown as the reviewer gave them; Cyphward does not check them unless the label says so.
        </span>
      </div>

      {data.can_grant ? (
        <form onSubmit={submit} className="p-4 sm:p-5 rounded-lg border border-line bg-raised space-y-4" data-testid="grant-form" noValidate>
          <h2 className="text-[11px] mono uppercase tracking-[.14em] text-soft">Give access</h2>
          <fieldset>
            <legend className={FIELD_LABEL}>Reviewer type</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {TYPES.map(t => (
                <label key={t.value} className={`flex items-start gap-2.5 p-3 rounded border cursor-pointer transition-colors ${kind === t.value ? 'border-accent bg-accent/5' : 'border-line hover:border-line-strong'}`}>
                  <input type="radio" name="rv-type" value={t.value} checked={kind === t.value} onChange={() => setKind(t.value)} className="mt-1" data-testid={`type-${t.value}`} />
                  <span>
                    <span className="block text-sm text-ink">{t.label}</span>
                    <span className="block text-[11px] text-soft mt-0.5">{t.help}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="min-w-0">
              <label htmlFor="rv-email" className={FIELD_LABEL}>Reviewer's email address</label>
              <input id="rv-email" type="email" autoComplete="off" value={email} onChange={e => setEmail(e.target.value)}
                     maxLength={254} className={FIELD_BOX} placeholder="name@practice.example" />
              <p className="text-[11px] text-soft mt-1.5">They sign in with their own Cyphward account and this email address, confirmed by a code.</p>
            </div>
            <div className="min-w-0">
              <label htmlFor="rv-expiry" className={FIELD_LABEL}>Access ends on</label>
              <input id="rv-expiry" type="date" value={expiry} min={minDate} max={maxDate} onChange={e => setExpiry(e.target.value)}
                     className={FIELD_BOX} />
              <p className="text-[11px] text-soft mt-1.5">{limits.min_days} to {limits.max_days} days from today.</p>
            </div>
          </div>
          <div>
            <label htmlFor="rv-purpose" className={FIELD_LABEL}>Purpose</label>
            <input id="rv-purpose" type="text" value={purpose} onChange={e => setPurpose(e.target.value)} maxLength={limits.purpose_max}
                   className={FIELD_BOX} placeholder="For example: Annual NDPA readiness review" />
            <p className="text-[11px] text-soft mt-1.5">
              Say what the review is for, in a few words ({purpose.length}/{limits.purpose_max}). Do not use the word “compliance” or wording that reads as a result, and do not include names or personal details of anyone else.
            </p>
          </div>
          {formError && <p role="alert" className="text-xs mono text-warn" data-testid="grant-error">{formError}</p>}
          <button type="submit" className="btn btn-solid btn-mini" disabled={busy} data-testid="grant-submit">
            {busy ? 'GRANTING…' : 'GIVE ACCESS'}
          </button>
        </form>
      ) : (
        <GrowthGate what="Giving reviewer access" />
      )}

      <section aria-label="Reviewer grants" className="rounded-lg border border-line bg-raised">
        <div className="flex items-center justify-between gap-3 px-4 sm:px-5 py-3.5 border-b border-line">
          <h2 className="text-[11px] mono uppercase tracking-[.14em] text-soft">Access you have given</h2>
          <button type="button" className="btn-mini flex items-center gap-1.5" onClick={() => void load()} aria-label="Refresh reviewer access">
            <RefreshCw size={12} />REFRESH
          </button>
        </div>
        {current.length === 0 ? (
          <div className="p-4" data-testid="grants-empty">
            <EmptyPanel title="Nobody has reviewer access right now" help="Give access above. The reviewer gets an email invitation and signs in with that address." />
          </div>
        ) : (
          <ul data-testid="grant-list">
            {current.map(g => <GrantCard key={g.id} g={g} zone={zone} resending={resendingId === g.id} onRevoke={revoke} onResend={resend} />)}
          </ul>
        )}
        {ended.length > 0 && (
          <div className="border-t border-line">
            <button type="button" className="w-full flex items-center justify-between px-4 sm:px-5 py-3 text-xs mono text-soft hover:text-ink touch-target"
                    aria-expanded={showEnded} onClick={() => setShowEnded(v => !v)} data-testid="ended-toggle">
              <span>ENDED ACCESS ({ended.length})</span>
              <ChevronDown size={14} className={`transition-transform ${showEnded ? 'rotate-180' : ''}`} aria-hidden="true" />
            </button>
            {showEnded && (
              <ul data-testid="grant-list-ended" className="content-fade-in">
                {ended.map(g => <GrantCard key={g.id} g={g} zone={zone} resending={false} onRevoke={revoke} onResend={resend} />)}
              </ul>
            )}
          </div>
        )}
      </section>

      <section aria-label="What reviewers did" className="rounded-lg border border-line bg-raised">
        <div className="px-4 sm:px-5 py-3.5 border-b border-line">
          <h2 className="text-[11px] mono uppercase tracking-[.14em] text-soft">What reviewers recorded</h2>
          <p className="text-xs text-soft mt-1.5">Newest first. These are the reviewers' own notes; none of them changes a status.</p>
        </div>
        {data.activity.length === 0 ? (
          <p className="px-4 sm:px-5 py-5 text-sm text-soft" data-testid="activity-empty">Nothing recorded yet.</p>
        ) : (
          <ul data-testid="activity-list">
            {data.activity.map(a => (
              <li key={`${a.kind}-${a.id}`} className="px-4 sm:px-5 py-3.5 border-t border-line first:border-t-0 space-y-1">
                <p className="text-sm text-ink break-words">
                  {a.kind === 'review'
                    ? `${a.reviewer_name} recorded a review: ${a.outcome_label}`
                    : `${a.reviewer_name} marked the clause reference ${a.verified ? 'as reviewed' : 'as not confirmed'}`}
                  {' · '}{a.requirement_title}
                </p>
                {a.text && <p className="text-xs text-soft break-words">“{a.text}”</p>}
                <p className="mono text-[11px] text-soft">{fmtTimeZone(a.at, zone)}</p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
