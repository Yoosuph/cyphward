import { useEffect, useState } from 'react';
import { getMyReviewGrants, type MyReviewGrant } from './api';
import { useAuth } from './auth';

/**
 * The organisations the signed-in account may review right now (C6). Empty for almost everyone; the
 * "Client reviews" switch in the header appears only when it is not. The server decides on every request; this is
 * only what to show and where to route.
 */
export function useReviewGrantsState(enabled = true): { grants: MyReviewGrant[]; loaded: boolean } {
  const { user, loading } = useAuth();
  const [state, setState] = useState<{ grants: MyReviewGrant[]; loaded: boolean; for: string | null }>({ grants: [], loaded: false, for: null });
  const userId = user?.id;

  useEffect(() => {
    if (loading || !userId || !enabled) {
      setState({ grants: [], loaded: !loading && !userId, for: null });
      return;
    }
    let cancelled = false;
    void getMyReviewGrants().then(list => { if (!cancelled) setState({ grants: list, loaded: true, for: userId }); });
    return () => { cancelled = true; };
  }, [userId, loading, enabled]);

  // Never report another account's list as loaded while a new one is fetched.
  return { grants: state.for === userId ? state.grants : [], loaded: state.loaded && (state.for === userId || !userId) };
}

export function useReviewGrants(): MyReviewGrant[] {
  return useReviewGrantsState().grants;
}
