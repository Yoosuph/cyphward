import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight, CheckCircle2, Cloud, Info, LogOut, PencilLine } from 'lucide-react';
import { LoadingScreen } from '../components/ui';
import { SkBlock, SkCard, SkListItem, SkeletonRegion } from '../components/ui/Skeleton';
import { EmptyPanel, ErrorPanel } from '../components/ui/StatePanels';
import Dialog from '../components/ui/Dialog';
import CyphwardLogo from '../components/CyphwardLogo';
import StatusChip, { type ChipLevel } from '../components/StatusChip';
import WorkspaceSwitch from '../components/WorkspaceSwitch';
import { useToast } from '../components/Toast';
import { useAuth } from '../lib/auth';
import { useMediaQuery } from '../lib/useMediaQuery';
import { clearReviewIntent, isGrantId, reviewQuery } from '../lib/reviewIntent';
import {
  getMyReviewGrants, getReviewerOverview, recordReviewAndClause, saveReviewerDetails,
  type ComplianceRequirement, type ComplianceStatus, type MyReviewGrant, type ReviewerOverview,
} from '../lib/api';
import { FIELD_BOX, FIELD_LABEL, fmtDayZone } from './compliance/shared';

/**
 * Client reviews (/reviews): the workspace of a reviewer an organisation's owner invited (C6, reviewer experience).
 *
 * One account type: a reviewer is a normal Cyphward account. The server decides on every request whether this
 * account's confirmed email holds an active grant for the organisation named in the request, and returns only the
 * allow-listed projection of that organisation's readiness evidence. Nothing here widens that.
 *
 * Layout: a client switcher (one entry per active grant), the reviewer's details step on the first visit to a grant,
 * then a progress line, filters, and the requirements. Desktop: list on the left, the selected requirement with its
 * evidence and one action panel on the right. Phones: one requirement per screen with Previous and Next and a sticky
 * action bar. j/k or the arrow keys move between requirements; every action is a button or field reachable by Tab.
 * The action panel saves the review and, when chosen, the clause reference check in ONE request (one transaction on
 * the server, idempotent with a request key, both records append-only and audited).
 */

const ZONE = 'Africa/Lagos';
const CARD = 'rounded-lg border border-line bg-raised';
const CHIP: Record<ComplianceStatus, ChipLevel> = { present: 'ok', gap: 'bad', not_assessed: 'warn', not_applicable: 'idle', awaiting_input: 'idle' };
const CLOUD_STATUS_LABEL: Record<string, string> = {
  pass: 'Pass',
  fail: 'Fail',
  not_evaluated: 'Not evaluated',
  not_applicable: 'Not applicable',
};
const SAVE_COPY = 'Saved under your name with today’s date. It does not change any status and is not a statement about the organisation’s obligations. It cannot be edited; you can add a newer note later.';
const DETAILS_COPY = 'Shown next to your review notes in this organisation’s readiness pages and in packs it issues from now on, labelled “As provided by the reviewer. Not checked by Cyphward.”';

type FilterKey = 'todo' | 'pending' | 'comments' | 'all';
const FILTERS: { key: FilterKey; label: string }[] = [
  { key: 'todo', label: 'Not yet reviewed' },
  { key: 'pending', label: 'Clause reference pending' },
  { key: 'comments', label: 'Has comments' },
  { key: 'all', label: 'All' },
];

type ClauseChoice = 'none' | 'reviewed' | 'not_confirmed';
interface Draft { outcome: 'reviewed' | 'reviewed_with_comments'; clause: ClauseChoice; comment: string; requestKey: string }
type Row = ComplianceRequirement & { groupTitle: string };

function newKey(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  const id = c && 'randomUUID' in c ? c.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `rv-${id}`;
}

const freshDraft = (): Draft => ({ outcome: 'reviewed', clause: 'none', comment: '', requestKey: newKey() });

/** Reviewed wording only: the API's own short refusals for this form are passed through, anything else is ours. */
const PASS_THROUGH = [/^Add a comment, or choose Reviewed\.$/, /^Describe what you reviewed/, /^Comment must be at most \d+ characters\.$/,
  /^Enter your firm/, /^Enter the firm/, /^Enter your NDPC licence number/, /^Enter the licence number only\.$/,
  /^A licence number is asked for only/];

function reviewedError(e: unknown, fallback: string): string {
  const err = e as { status?: number; message?: string } | null;
  const status = err?.status;
  const text = (err?.message || '').trim();
  if (status === undefined) return 'We could not reach Cyphward. Check your connection and try again; saving again will not record it twice.';
  if (status === 403) return 'Your access to this organisation has ended or is paused. Nothing was saved.';
  if (status === 429) return 'Too many saves in a short time. Wait a moment and try again.';
  if (status === 503) return 'This access is being changed right now. Try again in a moment.';
  if ((status === 422 || status === 409) && PASS_THROUGH.some(p => p.test(text))) return text;
  return fallback;
}

function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable || el.getAttribute('role') === 'radio';
}

// ── Page ───────────────────────────────────────────────────────────────────

export default function Reviews() {
  const { user, loading, signOut, organization, onboardingStep } = useAuth();
  const nav = useNavigate();
  const [params, setParams] = useSearchParams();
  const [grants, setGrants] = useState<MyReviewGrant[] | null>(null);
  const [attempt, setAttempt] = useState(0);
  const wantedGrant = params.get('grant');
  const org = params.get('org');

  useEffect(() => {
    if (!user || onboardingStep === 'verify_email') return;
    let cancelled = false;
    setGrants(null);
    void getMyReviewGrants().then(list => {
      if (cancelled) return;
      setGrants(list);
      clearReviewIntent();  // arrived: the routing hint has done its job
    });
    return () => { cancelled = true; };
  }, [user, onboardingStep, attempt]);

  // Choose the client: ?org=, else the invitation's grant, else the first one.
  useEffect(() => {
    if (!grants || grants.length === 0) return;
    if (org && grants.some(g => g.org_id === org)) return;
    const byGrant = isGrantId(wantedGrant) ? grants.find(g => g.grant_id === wantedGrant) : undefined;
    setParams({ org: (byGrant ?? grants[0]).org_id }, { replace: true });
  }, [grants, org, wantedGrant, setParams]);

  if (loading) return <LoadingScreen label="Checking your session" />;
  if (!user) return <Navigate to={`/login${reviewQuery(wantedGrant)}`} replace />;

  const selected = grants?.find(g => g.org_id === org) ?? null;
  const out = async () => { await signOut(); nav('/login', { replace: true }); };

  return (
    <div className="min-h-screen bg-bg text-ink">
      <a href="#reviews-main" className="skip-link">Skip to content</a>
      <header className="border-b border-line bg-bg/95 sticky top-0 z-20 backdrop-blur">
        <div className="max-w-7xl mx-auto px-4 py-2.5 flex items-center justify-between gap-3">
          <Link to="/" aria-label="Cyphward home" className="flex-none"><CyphwardLogo variant="compact" size={22} /></Link>
          <div className="flex items-center gap-2 min-w-0">
            {organization ? <WorkspaceSwitch current="reviews" /> : (
              <span className="hidden sm:inline-flex">
                <Link to="/onboarding/create-org?new=1" className="btn-mini" data-testid="own-org-link">SET UP YOUR OWN ORGANISATION</Link>
              </span>
            )}
            <button type="button" className="btn-mini inline-flex items-center gap-1.5 touch-target" onClick={() => void out()} aria-label="Sign out">
              <LogOut size={12} aria-hidden="true" /><span className="hidden sm:inline">SIGN OUT</span>
            </button>
          </div>
        </div>
      </header>
      <main id="reviews-main" tabIndex={-1} className="max-w-7xl mx-auto px-4 pt-5 pb-40 lg:pb-12 space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <h1 className="text-xl font-semibold">Client reviews</h1>
          <p className="text-xs text-soft">Times shown in {ZONE.replace('_', ' ')}</p>
        </div>

        {onboardingStep === 'verify_email' ? (
          <EmptyPanel title="Confirm your email address first"
                      help="Reviewer access works only once the email address the invitation was sent to is confirmed with the code we send."
                      action={<Link to={`/onboarding/verify-email${reviewQuery(wantedGrant)}`} className="btn btn-solid btn-mini touch-target">Confirm my email</Link>} />
        ) : grants === null ? (
          <SkeletonRegion label="your client reviews" className="space-y-4">
            <div className="flex gap-3">{[0, 1].map(i => <SkBlock key={i} width={220} height={64} />)}</div>
            <SkCard lines={2} className={CARD} />
          </SkeletonRegion>
        ) : grants.length === 0 ? (
          <div data-testid="reviews-empty">
            <EmptyPanel title="No client reviews right now"
                        help="When an organisation invites you, it appears here. Sign in with the email address the invitation was sent to, and make sure that address is confirmed. Access that has ended or was withdrawn is not shown."
                        action={<button type="button" className="btn btn-ghost btn-mini touch-target" onClick={() => setAttempt(n => n + 1)}>Check again</button>} />
          </div>
        ) : (
          <>
            <ClientSwitcher grants={grants} selected={org} onSelect={id => setParams({ org: id })} />
            {selected ? <Workspace key={selected.org_id} grant={selected} onGone={() => setAttempt(n => n + 1)} /> : null}
          </>
        )}
      </main>
    </div>
  );
}

// ── Client switcher ────────────────────────────────────────────────────────

function ClientSwitcher({ grants, selected, onSelect }: { grants: MyReviewGrant[]; selected: string | null; onSelect: (orgId: string) => void }) {
  return (
    <nav aria-label="Clients" data-testid="client-switcher" className="no-scrollbar -mx-4 px-4 overflow-x-auto">
      <ul className="flex gap-2.5 w-max min-w-full">
        {grants.map(g => {
          const on = g.org_id === selected;
          const days = g.days_left ?? null;
          return (
            <li key={g.org_id}>
              <button type="button" onClick={() => onSelect(g.org_id)} aria-current={on ? 'true' : undefined}
                      data-testid="client-option"
                      className={`text-left w-[15rem] max-w-[78vw] px-3.5 py-2.5 ${CARD} transition-colors touch-target ${on ? '!border-accent ring-1 ring-accent/40' : 'hover:border-line-strong'}`}
                      style={{ transitionDuration: 'var(--motion-fast)' }}>
                <span className="block text-sm text-ink font-medium truncate">{g.org_name}</span>
                <span className="mt-0.5 flex items-center justify-between gap-2 text-[11px] mono text-soft">
                  <span className="truncate">{g.reviewer_type_label || 'Reviewer'}</span>
                  <span className={`flex-none ${days !== null && days <= 7 ? 'text-warn' : ''}`}>
                    {days === null ? `ends ${fmtDayZone(g.expires_at, ZONE)}` : days === 1 ? '1 day left' : `${days} days left`}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

// ── One client ─────────────────────────────────────────────────────────────

function Workspace({ grant, onGone }: { grant: MyReviewGrant; onGone: () => void }) {
  const toast = useToast();
  const orgId = grant.org_id;
  const desktop = useMediaQuery('(min-width: 1024px)');
  const [data, setData] = useState<ReviewerOverview | null>(null);
  const [error, setError] = useState<{ status?: number } | null>(null);
  const [filter, setFilter] = useState<FilterKey>('all');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [editingDetails, setEditingDetails] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const fresh = await getReviewerOverview(orgId);
      if (seq !== loadSeq.current) return;
      setData(fresh);
      setError(null);
    } catch (e) {
      if (seq !== loadSeq.current) return;
      setError({ status: (e as { status?: number })?.status });
    }
  }, [orgId]);

  useEffect(() => { void load(); }, [load]);

  const rows: Row[] = useMemo(() => (data?.groups ?? [])
    .filter(g => !g.locked)
    .flatMap(g => g.requirements.filter(r => r.status !== 'not_applicable').map(r => ({ ...r, groupTitle: g.title }))), [data]);
  const reviewed = useMemo(() => new Set(data?.progress?.reviewed_keys ?? []), [data]);
  const pendingRef = (r: ComplianceRequirement) => !r.clause_verified && !r.clause_review?.verified;
  const hasComments = (r: ComplianceRequirement) => !!(r.practitioner_review?.comment || r.clause_review?.note);
  const test: Record<FilterKey, (r: Row) => boolean> = {
    todo: r => !reviewed.has(r.key), pending: pendingRef, comments: hasComments, all: () => true,
  };
  const counts = Object.fromEntries(FILTERS.map(f => [f.key, rows.filter(test[f.key]).length])) as Record<FilterKey, number>;
  // The selected requirement stays in the list even when a save moves it out of the filter, so nothing jumps.
  const visible = rows.filter(r => test[filter](r) || r.key === selectedKey);
  const index = visible.findIndex(r => r.key === selectedKey);
  const current = index >= 0 ? visible[index] : null;
  const reviewedCount = rows.filter(r => reviewed.has(r.key)).length;
  const pendingCount = rows.filter(pendingRef).length;

  // Keep a selection inside what is shown.
  useEffect(() => {
    if (!data) return;
    if (!selectedKey || !rows.some(r => r.key === selectedKey)) {
      const first = rows.find(test[filter]) ?? null;
      setSelectedKey(first ? first.key : null);
    }
  }, [data, filter]); // eslint-disable-line react-hooks/exhaustive-deps

  const select = useCallback((key: string | null, focusList = false) => {
    if (!key) return;
    setSelectedKey(key);
    setSaveError(null);
    requestAnimationFrame(() => {
      const item = listRef.current?.querySelector<HTMLButtonElement>(`[data-key="${CSS.escape(key)}"]`);
      item?.scrollIntoView({ block: 'nearest' });
      if (focusList) item?.focus();
      if (!desktop) detailRef.current?.scrollIntoView({ block: 'start', behavior: 'auto' });
    });
  }, [desktop]);

  const move = useCallback((delta: number, focusList = false) => {
    if (visible.length === 0) return;
    const at = index < 0 ? 0 : Math.min(visible.length - 1, Math.max(0, index + delta));
    select(visible[at].key, focusList);
  }, [visible, index, select]);

  // j/k and the arrow keys, never while typing or choosing inside the form, never under a dialog or on the details step.
  const needsDetails = !!data?.grant.details_required;
  useEffect(() => {
    if (needsDetails) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || isTyping(e.target)) return;
      if (document.querySelector('[role="dialog"]')) return;
      const down = e.key === 'j' || e.key === 'ArrowDown' || e.key === 'ArrowRight';
      const up = e.key === 'k' || e.key === 'ArrowUp' || e.key === 'ArrowLeft';
      if (!down && !up) return;
      e.preventDefault();
      const inList = !!listRef.current?.contains(document.activeElement);
      move(down ? 1 : -1, inList);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [move, needsDetails]);

  const draft = current ? (drafts[current.key] ?? null) : null;
  const setDraft = (patch: Partial<Draft>) => {
    if (!current) return;
    setDrafts(d => {
      const prev = d[current.key] ?? freshDraft();
      const next = { ...prev, ...patch };
      // Changing the payload gets a new idempotency key so a retry after a dropped response is never rejected as a different request.
      if (next.outcome !== prev.outcome || next.clause !== prev.clause || next.comment !== prev.comment) {
        next.requestKey = newKey();
      }
      return { ...d, [current.key]: next };
    });
  };

  const save = async (andNext: boolean) => {
    if (!current || saving) return;
    const d = drafts[current.key] ?? freshDraft();
    const comment = d.comment.trim();
    if (d.outcome === 'reviewed_with_comments' && !comment) {
      setSaveError('Add a comment, or choose Reviewed.');
      return;
    }
    const nextKey = visible[index + 1]?.key ?? null;
    setSaving(true);
    setSaveError(null);
    // Keep the request key until the save succeeds: a retry after a lost answer returns what was already written.
    if (!drafts[current.key]) setDrafts(all => ({ ...all, [current.key]: d }));
    try {
      await recordReviewAndClause(orgId, current.key, {
        outcome: d.outcome, comment: comment || null,
        clause: d.clause === 'none' || current.clause_verified ? null : { verified: d.clause === 'reviewed' },
        request_key: d.requestKey,
      });
      setDrafts(all => { const next = { ...all }; delete next[current.key]; return next; });
      toast(d.clause === 'none' || current.clause_verified ? 'Review saved' : 'Review and clause reference saved');
      await load();
      if (andNext && nextKey) select(nextKey);
    } catch (e) {
      const status = (e as { status?: number })?.status;
      setSaveError(reviewedError(e, 'Could not save this review. Try again; saving again will not record it twice.'));
      if (status === 403) onGone();
    } finally {
      setSaving(false);
    }
  };

  if (error && !data) {
    if (error.status === 403) {
      return <EmptyPanel title="This access is not available any more"
                         help="It may have ended, been withdrawn, or be paused by the organisation. Your notes already recorded stay with the organisation."
                         action={<button type="button" className="btn btn-ghost btn-mini touch-target" onClick={onGone}>Refresh my clients</button>} />;
    }
    return <ErrorPanel title="We could not load this organisation" message="Check your connection and try again." onRetry={() => void load()} />;
  }
  if (!data) {
    return (
      <SkeletonRegion label="this organisation's requirements" className="space-y-4">
        <SkCard title={false} lines={2} className={CARD} />
        <div className="grid lg:grid-cols-[minmax(17rem,22rem)_1fr] gap-4">
          <div className={`${CARD} p-3 space-y-2 hidden lg:block`}>{[0, 1, 2, 3, 4].map(i => <SkListItem key={i} />)}</div>
          <SkCard lines={6} className={CARD} />
        </div>
      </SkeletonRegion>
    );
  }

  if (data.grant.details_required) {
    return <DetailsForm orgId={orgId} orgName={data.organisation.name} grant={data.grant} first onSaved={() => void load()} />;
  }

  const panel = current ? (
    <ActionPanel req={current} draft={draft ?? undefined} onChange={setDraft} saving={saving} error={saveError}
                 onSave={() => void save(false)} onSaveNext={() => void save(true)} hasNext={index < visible.length - 1}
                 sticky={!desktop} position={`${index + 1} of ${visible.length}`}
                 onPrev={() => move(-1)} onNext={() => move(1)} hasPrev={index > 0} />
  ) : null;

  return (
    <div className="space-y-4" data-testid="review-org">
      <section className={`${CARD} p-4 sm:p-5 space-y-3`} aria-label="Progress">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-base font-semibold text-ink break-words">{data.organisation.name}</p>
            <p className="text-xs text-soft mt-0.5">
              {data.grant.reviewer_type_label || 'Reviewer'} · purpose: {data.grant.purpose} · access ends {fmtDayZone(data.grant.expires_at, ZONE)}
            </p>
          </div>
          <button type="button" className="btn-mini inline-flex items-center gap-1.5 touch-target" onClick={() => setEditingDetails(true)} data-testid="edit-details">
            <PencilLine size={12} aria-hidden="true" /> YOUR DETAILS
          </button>
        </div>
        <p className="text-sm text-ink font-medium" data-testid="review-progress" aria-live="polite">
          {reviewedCount} of {rows.length} reviewed, {pendingCount} clause reference{pendingCount === 1 ? '' : 's'} pending
        </p>
        <div className="h-1.5 rounded-full bg-inset overflow-hidden" aria-hidden="true">
          <div className="h-full bg-accent" style={{ width: `${rows.length ? (reviewedCount / rows.length) * 100 : 0}%`, transition: 'width var(--motion-base) var(--motion-ease)' }} />
        </div>
        <div role="group" aria-label="Show" className="no-scrollbar flex gap-2 overflow-x-auto -mx-1 px-1" data-testid="review-filters">
          {FILTERS.map(f => (
            <button key={f.key} type="button" aria-pressed={filter === f.key} onClick={() => { setFilter(f.key); setSelectedKey(null); }}
                    data-testid={`filter-${f.key}`}
                    className={`flex-none whitespace-nowrap rounded-full border px-3 py-1.5 text-xs touch-target transition-colors ${filter === f.key ? 'border-accent text-ink bg-accent/10' : 'border-line text-soft hover:text-ink hover:border-line-strong'}`}>
              {f.label} <span className="mono">{counts[f.key]}</span>
            </button>
          ))}
        </div>
      </section>

      {data.internal_posture && (
        <section className={`${CARD} p-4 sm:p-5 space-y-2`} aria-label="Internal cloud and identity posture summary" data-testid="reviewer-internal-posture">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="mono text-[10px] tracking-[.16em] text-soft uppercase flex items-center gap-1.5">
              <Cloud size={12} className="text-accent" aria-hidden="true" />
              Internal cloud &amp; identity posture · read-only summary
            </p>
            <span className="text-[11px] mono text-soft">
              {data.internal_posture.provider_labels.join(' · ')} ({data.internal_posture.active_connections}{' '}
              {data.internal_posture.active_connections === 1 ? 'environment' : 'environments'})
            </span>
          </div>
          <p className="text-xs text-ink">
            {data.internal_posture.counts.pass} passing · {data.internal_posture.counts.fail} failing ·{' '}
            {data.internal_posture.counts.not_evaluated} not evaluated · {data.internal_posture.counts.not_applicable} not applicable.
          </p>
          <p className="text-[11px] text-soft">
            Read-only configuration check summaries only. Raw cloud account identifiers and internal resource details are not shared with external reviewers.
          </p>
        </section>
      )}

      {visible.length === 0 ? (
        <EmptyPanel icon={<CheckCircle2 size={22} />} title={filter === 'todo' ? 'Everything here has a review from you' : 'Nothing matches this filter'}
                    help="Choose another filter to see the other requirements."
                    action={<button type="button" className="btn btn-ghost btn-mini touch-target" onClick={() => setFilter('all')}>Show all</button>} />
      ) : desktop ? (
        <div className="grid grid-cols-[minmax(17rem,22rem)_1fr] gap-4 items-start" data-testid="review-split">
          <nav aria-label="Requirements" className={`${CARD} sticky top-16 max-h-[calc(100vh-5rem)] overflow-y-auto`}>
            <p className="px-4 pt-3 pb-1 text-[10.5px] mono text-soft">J / K OR ARROW KEYS TO MOVE</p>
            <ul ref={listRef} data-testid="requirement-list">
              {visible.map(r => (
                <li key={r.key}>
                  <RequirementItem r={r} active={r.key === selectedKey} reviewed={reviewed.has(r.key)} onClick={() => select(r.key)} />
                </li>
              ))}
            </ul>
          </nav>
          <div className="space-y-4 min-w-0" ref={detailRef}>
            {current && <RequirementDetail req={current} reviewedByYou={reviewed.has(current.key)} />}
            {panel}
          </div>
        </div>
      ) : (
        <div className="space-y-4" data-testid="review-single" ref={detailRef}>
          {current && <RequirementDetail req={current} reviewedByYou={reviewed.has(current.key)} position={`Requirement ${index + 1} of ${visible.length}`} />}
          {panel}
        </div>
      )}

      <div role="note" className="flex items-start gap-2.5 p-3.5 rounded border border-line bg-raised text-xs text-ink leading-relaxed">
        <Info size={14} className="text-accent flex-none mt-0.5" aria-hidden="true" />
        <span>
          You can read this organisation&rsquo;s readiness evidence for the time its owner allowed. You are not a member of it and cannot see
          anything else. {data.reviewer_note}
        </span>
      </div>

      <Dialog open={editingDetails} onClose={() => setEditingDetails(false)} title="Your details for this client" maxWidth="max-w-lg">
        <DetailsForm orgId={orgId} orgName={data.organisation.name} grant={data.grant} first={false}
                     onSaved={() => { setEditingDetails(false); void load(); }} />
      </Dialog>
    </div>
  );
}

// ── List and detail ────────────────────────────────────────────────────────

function RequirementItem({ r, active, reviewed, onClick }: { r: Row; active: boolean; reviewed: boolean; onClick: () => void }) {
  const pending = !r.clause_verified && !r.clause_review?.verified;
  return (
    <button type="button" onClick={onClick} data-key={r.key} aria-current={active ? 'true' : undefined} data-testid="requirement-item"
            className={`w-full text-left px-4 py-2.5 border-t border-line flex items-start gap-2.5 transition-colors ${active ? 'bg-accent/10' : 'hover:bg-inset/60'}`}
            style={{ transitionDuration: 'var(--motion-fast)' }}>
      <span className={`mt-1 h-2 w-2 rounded-full flex-none ${reviewed ? 'bg-ok' : 'border border-line-strong'}`} aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <span className={`block text-sm ${active ? 'text-ink font-medium' : 'text-ink'}`}>{r.title}</span>
        <span className="block text-[11px] mono text-soft mt-0.5 truncate">
          {reviewed ? 'Reviewed by you' : 'Not yet reviewed'}{pending ? ' · reference pending' : ''}
        </span>
      </span>
    </button>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <p className="mono text-[10px] tracking-[.16em] text-soft uppercase">{title}</p>
      {children}
    </div>
  );
}

function RequirementDetail({ req, reviewedByYou, position }: { req: Row; reviewedByYou: boolean; position?: string }) {
  const day = (v?: string | null) => fmtDayZone(v, ZONE);
  const answered = (req.answers || []).filter(a => a.answered);
  return (
    <article className={`${CARD} p-4 sm:p-5 space-y-4 content-fade-in`} key={req.key} data-testid="requirement-detail" aria-labelledby="req-title">
      <div className="space-y-1.5">
        <p className="text-[11px] mono text-soft">{position ? `${position} · ` : ''}{req.groupTitle}</p>
        <h2 id="req-title" className="text-base sm:text-lg font-semibold text-ink leading-snug">{req.title}</h2>
        <p className={`text-[11px] mono break-words ${req.clause_verified || req.clause_review?.verified ? 'text-soft' : 'text-warn'}`}>{req.clause_label}</p>
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <span className="uppercase"><StatusChip level={CHIP[req.status]}>{req.status_label}</StatusChip></span>
          {req.source_label ? <span className="tag uppercase">{req.source_label}</span> : <span className="text-[10.5px] mono text-soft uppercase">No evidence yet</span>}
          {reviewedByYou && <span className="text-[10.5px] mono text-ok uppercase">Reviewed by you</span>}
        </div>
      </div>
      <p className="text-sm text-soft leading-relaxed">{req.summary}</p>
      <Section title="Why this status"><p className="text-xs mono text-ink">{req.reason_text}</p></Section>
      {answered.length > 0 && (
        <Section title="Customer attested answers">
          <ul className="space-y-1.5">
            {answered.map(a => (
              <li key={a.question_key} className="text-xs text-ink break-words">
                {a.question_key}: {a.value ?? 'answered'}{a.date ? ` (${a.date})` : ''} · {a.owner_name || 'owner not recorded'} · {a.expires_at ? `expires ${day(a.expires_at)}` : 'no expiry recorded'}
              </li>
            ))}
          </ul>
        </Section>
      )}
      {req.domains.length > 0 && (
        <Section title="Domains">
          <ul className="space-y-1.5">
            {req.domains.map(d => (
              <li key={d.domain_id} className="p-2.5 rounded border border-line text-xs">
                <span className="mono text-ink break-all">{d.domain}</span> · {d.status_label} · {d.source_label || 'No source'}
                <span className="text-soft"> · {d.reason_text}{d.observed_at && <> · observed {day(d.observed_at)}</>}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}
      {(req.cloud_checks || []).length > 0 && (
        <Section title="Cloud observed checks">
          <ul className="space-y-1.5" data-testid="reviewer-cloud-checks">
            {(req.cloud_checks || []).map((c, idx) => (
              <li key={`${c.provider}-${c.check_key}-${idx}`} className="p-2.5 rounded border border-line text-xs">
                <span className="mono text-ink">{c.provider_label}</span> · <span className="text-ink font-medium">{c.title}</span> ·{' '}
                {CLOUD_STATUS_LABEL[c.status] || c.status}
                <span className="text-soft">
                  {' '}· {c.summary}
                  {c.resources_evaluated > 0 && <> · {c.resources_failing}/{c.resources_evaluated} failing</>}
                  {c.observed_at && <> · observed {day(c.observed_at)}</>}
                </span>
              </li>
            ))}
          </ul>
        </Section>
      )}
      {(req.open_finding_count ?? 0) > 0 && (
        <p className="text-xs text-soft">Open findings linked to this requirement: {req.open_finding_count}. Their details are not shared with reviewers.</p>
      )}
      {(req.practitioner_review || req.clause_review) && (
        <div className="p-3 rounded border border-line bg-inset/50 space-y-1.5" data-testid="existing-note">
          <p className="mono text-[10px] tracking-[.16em] text-soft">NOTES ON FILE (NEWEST)</p>
          {req.practitioner_review && <p className="text-xs text-ink break-words">{req.practitioner_review.label}: {req.practitioner_review.outcome_label}.{req.practitioner_review.comment && <> &ldquo;{req.practitioner_review.comment}&rdquo;</>}</p>}
          {req.clause_review && <p className="text-xs text-ink break-words">Clause reference: {req.clause_review.label}.{req.clause_review.note && <> &ldquo;{req.clause_review.note}&rdquo;</>}</p>}
        </div>
      )}
    </article>
  );
}

// ── The one action panel ───────────────────────────────────────────────────

function ActionPanel({ req, draft, onChange, saving, error, onSave, onSaveNext, hasNext, sticky, position, onPrev, onNext, hasPrev }: {
  req: Row; draft?: Draft; onChange: (patch: Partial<Draft>) => void; saving: boolean; error: string | null;
  onSave: () => void; onSaveNext: () => void; hasNext: boolean; sticky: boolean; position: string;
  onPrev: () => void; onNext: () => void; hasPrev: boolean;
}) {
  const d = draft ?? { outcome: 'reviewed' as const, clause: 'none' as ClauseChoice, comment: '' };
  const id = (s: string) => `${s}-${req.key.replace(/[^A-Za-z0-9_-]/g, '_')}`;
  const submit = (e: FormEvent) => { e.preventDefault(); onSave(); };
  const radio = 'flex items-start gap-2.5 text-sm text-ink py-1.5 cursor-pointer';
  const buttons = (
    <div className="flex gap-2">
      <button type="submit" className="btn btn-ghost justify-center touch-target flex-1 lg:flex-none" disabled={saving} data-testid="save">
        {saving ? 'SAVING…' : 'SAVE'}
      </button>
      <button type="button" className="btn btn-solid justify-center touch-target flex-1 lg:flex-none" disabled={saving || !hasNext} onClick={onSaveNext} data-testid="save-next">
        SAVE AND NEXT
      </button>
    </div>
  );
  return (
    <form onSubmit={submit} className={`${CARD} p-4 sm:p-5 space-y-4`} data-testid="action-panel" aria-label={`Your review of ${req.title}`} noValidate>
      <div className="grid gap-4 xl:grid-cols-2">
        <fieldset className="space-y-0.5">
          <legend className={FIELD_LABEL}>Your review</legend>
          <label className={radio}>
            <input type="radio" name={id('outcome')} className="mt-1" checked={d.outcome === 'reviewed'} onChange={() => onChange({ outcome: 'reviewed' })} />
            <span>Reviewed</span>
          </label>
          <label className={radio}>
            <input type="radio" name={id('outcome')} className="mt-1" checked={d.outcome === 'reviewed_with_comments'} onChange={() => onChange({ outcome: 'reviewed_with_comments' })} />
            <span>Reviewed, with comments</span>
          </label>
        </fieldset>
        <fieldset className="space-y-0.5" disabled={req.clause_verified}>
          <legend className={FIELD_LABEL}>Clause reference ({req.clause})</legend>
          {req.clause_verified ? (
            <p className="text-xs text-soft py-1.5">This reference is already confirmed in the register. Nothing to check here.</p>
          ) : (
            <>
              <label className={radio}>
                <input type="radio" name={id('clause')} className="mt-1" checked={d.clause === 'none'} onChange={() => onChange({ clause: 'none' })} />
                <span>Not looked at this time</span>
              </label>
              <label className={radio}>
                <input type="radio" name={id('clause')} className="mt-1" checked={d.clause === 'reviewed'} onChange={() => onChange({ clause: 'reviewed' })} />
                <span>I reviewed this clause reference</span>
              </label>
              <label className={radio}>
                <input type="radio" name={id('clause')} className="mt-1" checked={d.clause === 'not_confirmed'} onChange={() => onChange({ clause: 'not_confirmed' })} />
                <span>I could not confirm this clause reference</span>
              </label>
            </>
          )}
        </fieldset>
      </div>
      <div>
        <label htmlFor={id('comment')} className={FIELD_LABEL}>Comment {d.outcome === 'reviewed_with_comments' ? '' : '(optional)'}</label>
        <textarea id={id('comment')} rows={3} maxLength={500} value={d.comment} onChange={e => onChange({ comment: e.target.value })}
                  className={FIELD_BOX} data-testid="comment" aria-describedby={id('comment-help')} />
        <p id={id('comment-help')} className="text-[11px] text-soft mt-1.5">
          Describe what you looked at ({d.comment.length}/500). Please do not give a conclusion about the organisation, and do not include personal details.
        </p>
      </div>
      <p className="text-xs text-soft leading-relaxed">{SAVE_COPY}</p>
      {error && <p role="alert" className="text-xs mono text-warn" data-testid="save-error">{error}</p>}
      {sticky ? (
        <div className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-bg/95 backdrop-blur px-4 pt-2.5 space-y-2"
             style={{ paddingBottom: 'calc(10px + env(safe-area-inset-bottom, 0px))' }} data-testid="sticky-bar">
          <div className="flex items-center justify-between gap-2">
            <button type="button" className="btn-mini inline-flex items-center gap-1 touch-target" onClick={onPrev} disabled={!hasPrev} data-testid="prev">
              <ArrowLeft size={12} aria-hidden="true" /> PREVIOUS
            </button>
            <span className="text-[11px] mono text-soft" aria-live="polite">{position}</span>
            <button type="button" className="btn-mini inline-flex items-center gap-1 touch-target" onClick={onNext} disabled={!hasNext} data-testid="next">
              NEXT <ArrowRight size={12} aria-hidden="true" />
            </button>
          </div>
          {buttons}
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <span className="text-[11px] mono text-soft">{position}</span>
          {buttons}
        </div>
      )}
    </form>
  );
}

// ── Reviewer details (first visit to a grant, and later edits) ─────────────

function DetailsForm({ orgId, orgName, grant, first, onSaved }: {
  orgId: string; orgName: string; grant: ReviewerOverview['grant']; first: boolean; onSaved: () => void;
}) {
  const toast = useToast();
  const asksLicence = !!grant.licence_number_asked;
  const [firm, setFirm] = useState(grant.details?.firm_name ?? '');
  const [licence, setLicence] = useState(grant.details?.licence_number ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (firm.trim().length < 2) return setError('Enter your firm’s name.');
    if (asksLicence && licence.trim().length < 3) return setError('Enter your NDPC licence number.');
    setBusy(true);
    try {
      const res = await saveReviewerDetails(orgId, { firm_name: firm.trim(), licence_number: asksLicence ? licence.trim() : null });
      toast(res.changed ? 'Your details are saved' : 'No change to save');
      onSaved();
    } catch (err) {
      setError(reviewedError(err, 'Could not save your details. Try again.'));
    } finally {
      setBusy(false);
    }
  };

  const body = (
    <form onSubmit={submit} className="space-y-4" data-testid="details-form" noValidate>
      {first && (
        <div className="space-y-1.5">
          <p className="eyebrow">STEP 1 OF 1 · BEFORE YOU START</p>
          <h2 className="text-lg font-semibold text-ink">Your details for {orgName}</h2>
          <p className="text-sm text-soft leading-relaxed">
            {orgName} asked you to review as {/^[aeiou]/i.test(grant.reviewer_type_label || '') ? 'an' : 'a'}{' '}
            <strong className="text-ink">{grant.reviewer_type_label || 'reviewer'}</strong>.
            Tell us the firm you are reviewing for{asksLicence ? ' and your NDPC licence number' : ''}. You give these once for this client and can change them later.
          </p>
        </div>
      )}
      <div>
        <label htmlFor="rv-firm" className={FIELD_LABEL}>Firm name</label>
        <input id="rv-firm" type="text" value={firm} onChange={e => setFirm(e.target.value)} maxLength={120} autoComplete="organization"
               className={FIELD_BOX} placeholder="For example: Adeyemi & Co. Data Protection" data-autofocus />
      </div>
      {asksLicence && (
        <div>
          <label htmlFor="rv-licence" className={FIELD_LABEL}>NDPC licence number</label>
          <input id="rv-licence" type="text" value={licence} onChange={e => setLicence(e.target.value)} maxLength={40} autoComplete="off"
                 className={`${FIELD_BOX} mono`} inputMode="text" />
          <p className="text-[11px] text-soft mt-1.5">As it appears on your licence: letters, digits, spaces, / . or -.</p>
        </div>
      )}
      <p className="text-xs text-soft leading-relaxed">{DETAILS_COPY}{!first && ' Changing them is recorded, and any earlier check by Cyphward no longer applies.'}</p>
      {error && <p role="alert" className="text-xs mono text-warn" data-testid="details-error">{error}</p>}
      <button type="submit" className="btn btn-solid justify-center touch-target w-full sm:w-auto" disabled={busy} data-testid="details-save">
        {busy ? 'SAVING…' : first ? 'SAVE AND START REVIEWING' : 'SAVE DETAILS'}
      </button>
    </form>
  );
  return first ? <section className={`${CARD} p-4 sm:p-6 max-w-2xl content-fade-in`} aria-label="Your details">{body}</section> : body;
}

