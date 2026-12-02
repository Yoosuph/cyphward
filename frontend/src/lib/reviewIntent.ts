/**
 * Reviewer invitation intent (reviewer experience).
 *
 * Someone who opens an emailed invitation (/reviews/accept?grant=<id>) and then signs in or creates an account
 * should land in /reviews, not in the organisation set-up. The grant id rides along as ?review=<id> through sign-in,
 * sign-up and email confirmation, and is also kept in this tab's sessionStorage for the Google redirect (which drops
 * the query). It only decides where to go next: it grants nothing, and /reviews still shows only what the server's
 * per-request grant check allows for the signed-in, confirmed email address.
 */
const KEY = 'cyphward-review-intent';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isGrantId(value: string | null | undefined): value is string {
  return !!value && UUID.test(value);
}

export function rememberReviewIntent(grantId: string): void {
  if (!isGrantId(grantId)) return;
  try {
    sessionStorage.setItem(KEY, grantId);
  } catch {
    // ignore: the query parameter still carries it
  }
}

export function clearReviewIntent(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // ignore
  }
}

/** The grant id from ?review= (or ?grant= on /reviews), else from this tab's storage. */
export function reviewIntent(search: string | URLSearchParams): string | null {
  const params = typeof search === 'string' ? new URLSearchParams(search) : search;
  const fromQuery = params.get('review');
  if (isGrantId(fromQuery)) {
    rememberReviewIntent(fromQuery);
    return fromQuery;
  }
  try {
    const stored = sessionStorage.getItem(KEY);
    return isGrantId(stored) ? stored : null;
  } catch {
    return null;
  }
}

/** Where a person with this intent goes once signed in (and confirmed). */
export function reviewsPath(grantId: string | null): string {
  return isGrantId(grantId) ? `/reviews?grant=${grantId}` : '/reviews';
}

/** The query that carries the intent through sign-in, sign-up and email confirmation. */
export function reviewQuery(grantId: string | null): string {
  return isGrantId(grantId) ? `?review=${grantId}` : '';
}
