/**
 * Preserves onboarding query intents (?plan= and ?invite=) strictly across the
 * Google OAuth full-page redirect fallback (which drops query parameters when a
 * popup is blocked, common on mobile Safari).
 *
 * Security invariant (review M3): never read stashed sessionStorage values on
 * normal /login or /signup mounts — only stash immediately before launching the
 * full-page OAuth redirect, and consume (read + delete) once inside AuthCallback.
 */
import type { SelfServePlanId } from './publicPlans';

export const PLAN_INTENT_KEY = 'cyphward-plan-intent';
export const INVITE_INTENT_KEY = 'cyphward-invite-intent';
const VALID_PLANS = new Set<string>(['starter', 'growth', 'scale']);

function normalizePlan(value: string | null | undefined): SelfServePlanId | null {
  const p = (value || '').trim().toLowerCase();
  return VALID_PLANS.has(p) ? (p as SelfServePlanId) : null;
}

/** Parse ?plan= from URL query parameters only (no sessionStorage fallback). */
export function parsePlanParam(search: string | URLSearchParams): SelfServePlanId | null {
  const params = typeof search === 'string' ? new URLSearchParams(search) : search;
  return normalizePlan(params.get('plan'));
}

/** Parse ?invite= from URL query parameters only (no sessionStorage fallback). */
export function parseInviteParam(search: string | URLSearchParams): string | null {
  const params = typeof search === 'string' ? new URLSearchParams(search) : search;
  const tok = (params.get('invite') || '').trim();
  return tok || null;
}

/** Stash plan strictly right before a full-page Google OAuth redirect. */
export function stashPlanIntentForOAuth(plan: string | null | undefined): void {
  const valid = normalizePlan(plan);
  if (!valid) return;
  try {
    sessionStorage.setItem(PLAN_INTENT_KEY, valid);
  } catch {
    // ignore
  }
}

/** Stash invite token strictly right before a full-page Google OAuth redirect. */
export function stashInviteIntentForOAuth(token: string | null | undefined): void {
  const clean = (token || '').trim();
  if (!clean) return;
  try {
    sessionStorage.setItem(INVITE_INTENT_KEY, clean);
  } catch {
    // ignore
  }
}

/** Read and immediately clear any OAuth-stashed plan intent (AuthCallback only). */
export function takeStashedPlanIntent(): SelfServePlanId | null {
  try {
    const val = normalizePlan(sessionStorage.getItem(PLAN_INTENT_KEY));
    sessionStorage.removeItem(PLAN_INTENT_KEY);
    return val;
  } catch {
    return null;
  }
}

/** Read and immediately clear any OAuth-stashed invite intent (AuthCallback only). */
export function takeStashedInviteIntent(): string | null {
  try {
    const val = (sessionStorage.getItem(INVITE_INTENT_KEY) || '').trim();
    sessionStorage.removeItem(INVITE_INTENT_KEY);
    return val || null;
  } catch {
    return null;
  }
}

export function clearSignupIntents(): void {
  try {
    sessionStorage.removeItem(PLAN_INTENT_KEY);
    sessionStorage.removeItem(INVITE_INTENT_KEY);
  } catch {
    // ignore
  }
}
