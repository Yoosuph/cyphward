import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowRight, CalendarClock, Building2, UserCheck } from 'lucide-react';
import CyphwardLogo from '../components/CyphwardLogo';
import StrataField from '../components/StrataField';
import { EmptyPanel, ErrorPanel } from '../components/ui/StatePanels';
import { SkLine, SkBlock, SkeletonRegion } from '../components/ui/Skeleton';
import { getReviewInvitation, type ReviewInvitation } from '../lib/api';
import { useAuth } from '../lib/auth';
import { clearReviewIntent, isGrantId, rememberReviewIntent, reviewQuery, reviewsPath } from '../lib/reviewIntent';
import { fmtDayZone } from './compliance/shared';

/**
 * /reviews/accept?grant=<id>: where the reviewer invitation email lands.
 *
 * A signed-out visitor sees only what the server's public lookup returns: the organisation's name, the reviewer type
 * and the date access ends. No email address, no purpose, no evidence. The link itself grants nothing: access needs a
 * sign-in with the exact address the invitation was sent to, confirmed by a code, and the server checks the grant on
 * every request. Signing in or creating an account from here goes to /reviews afterwards, never into organisation
 * set-up (the grant id rides along as ?review= for routing only).
 */

const ZONE = 'Africa/Lagos';

export default function ReviewAccept() {
  const [params] = useSearchParams();
  const grantId = params.get('grant');
  const valid = isGrantId(grantId);
  const { user, loading } = useAuth();
  const [state, setState] = useState<{ kind: 'loading' } | { kind: 'ok'; invitation: ReviewInvitation } | { kind: 'gone' } | { kind: 'error' }>(
    valid ? { kind: 'loading' } : { kind: 'gone' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!valid) {
      clearReviewIntent();
      return;
    }
    let cancelled = false;
    setState({ kind: 'loading' });
    getReviewInvitation(grantId)
      .then(found => {
        if (cancelled) return;
        if (found) {
          rememberReviewIntent(grantId);
          setState({ kind: 'ok', invitation: found });
        } else {
          clearReviewIntent();
          setState({ kind: 'gone' });
        }
      })
      .catch(() => { if (!cancelled) setState({ kind: 'error' }); });
    return () => { cancelled = true; };
  }, [grantId, valid, attempt]);

  return (
    <div className="auth-wrap">
      <StrataField variant="auth" />
      <main className="login-z w-full max-w-xl mx-auto my-auto" data-testid="review-accept">
        <div className="flex items-center justify-between mb-5 pb-3 border-b border-line">
          <Link to="/" aria-label="Cyphward home"><CyphwardLogo variant="compact" size={19} /></Link>
          <p className="eyebrow">REVIEWER INVITATION</p>
        </div>

        {state.kind === 'loading' && (
          <SkeletonRegion label="the invitation" className="rounded-lg border border-line bg-raised p-6 space-y-4">
            <SkLine width="70%" size={22} />
            <SkLine width="90%" />
            <SkBlock height={92} />
            <SkLine width="50%" />
          </SkeletonRegion>
        )}

        {state.kind === 'error' && (
          <ErrorPanel title="We could not open this invitation" message="Check your connection and try again."
                      onRetry={() => setAttempt(n => n + 1)} />
        )}

        {state.kind === 'gone' && (
          <div data-testid="invitation-gone">
            <EmptyPanel title="This invitation is not available"
                        help="It may have ended or been withdrawn. Ask the organisation that invited you to send a new one. If you already have access, sign in to see your client reviews."
                        action={<Link to="/login" className="btn btn-solid btn-mini touch-target">Sign in</Link>} />
          </div>
        )}

        {state.kind === 'ok' && (
          <div className="content-fade-in space-y-5">
            <div>
              <h1 className="text-2xl sm:text-3xl font-semibold text-ink leading-tight" data-testid="invitation-title">
                You have been asked to review {state.invitation.organisation_name}
              </h1>
              <p className="text-sm text-soft mt-2 leading-relaxed">
                An owner of this organisation gave you time-limited, read-only access to its readiness evidence on Cyphward.
              </p>
            </div>

            <dl className="rounded-lg border border-line bg-raised divide-y divide-line" data-testid="invitation-facts">
              <div className="flex items-start gap-3 px-4 py-3">
                <Building2 size={16} className="text-accent mt-0.5 flex-none" aria-hidden="true" />
                <dt className="text-xs mono text-soft w-28 flex-none pt-0.5">ORGANISATION</dt>
                <dd className="text-sm text-ink font-medium break-words min-w-0" data-testid="invitation-org">{state.invitation.organisation_name}</dd>
              </div>
              <div className="flex items-start gap-3 px-4 py-3">
                <UserCheck size={16} className="text-accent mt-0.5 flex-none" aria-hidden="true" />
                <dt className="text-xs mono text-soft w-28 flex-none pt-0.5">YOUR ROLE</dt>
                <dd className="text-sm text-ink" data-testid="invitation-type">{state.invitation.reviewer_type_label || 'Reviewer'}</dd>
              </div>
              <div className="flex items-start gap-3 px-4 py-3">
                <CalendarClock size={16} className="text-accent mt-0.5 flex-none" aria-hidden="true" />
                <dt className="text-xs mono text-soft w-28 flex-none pt-0.5">ACCESS ENDS</dt>
                <dd className="text-sm text-ink" data-testid="invitation-ends">{fmtDayZone(state.invitation.expires_at, ZONE)}</dd>
              </div>
            </dl>

            <ul className="text-sm text-ink space-y-2 leading-relaxed list-disc pl-5">
              <li>You can read this organisation&rsquo;s readiness evidence and record your review notes. Your notes do not change any status.</li>
              <li>You will not be a member of the organisation and will not see anything else, such as its scans, team or billing.</li>
              <li>Use the email address this invitation was sent to. Access works only with that address, once you have confirmed it with the code we send.</li>
              <li>You do not need to set up an organisation of your own.</li>
            </ul>

            {loading ? null : user ? (
              <div className="rounded-lg border border-line bg-raised p-4 space-y-3" data-testid="invitation-signed-in">
                <p className="text-sm text-ink">You are signed in as <span className="mono break-all">{user.email}</span>.</p>
                <p className="text-xs text-soft">If the invitation was sent to a different address, sign out and sign in with that one.</p>
                <Link to={reviewsPath(grantId)} className="btn btn-solid justify-center touch-target w-full sm:w-auto" data-testid="invitation-continue">
                  Open client reviews <ArrowRight size={14} aria-hidden="true" />
                </Link>
              </div>
            ) : (
              <div className="flex flex-col sm:flex-row gap-2.5" data-testid="invitation-actions">
                <Link to={`/signup${reviewQuery(grantId)}`} className="btn btn-solid justify-center touch-target flex-1" data-testid="invitation-signup">
                  Create an account <ArrowRight size={14} aria-hidden="true" />
                </Link>
                <Link to={`/login${reviewQuery(grantId)}`} className="btn btn-ghost justify-center touch-target flex-1" data-testid="invitation-login">
                  I already have an account
                </Link>
              </div>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
