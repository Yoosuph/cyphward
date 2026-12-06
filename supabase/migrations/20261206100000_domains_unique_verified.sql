-- Only one organization may hold a VERIFIED domain at a time.
-- Unverified (pending) claims from abandoned signups no longer block the real
-- domain owner from registering and proving DNS control; when one workspace
-- verifies a domain, competing pending rows in other workspaces are revoked.
-- Pre-flight check before applying to production:
--   SELECT lower(domain), count(*) FROM domains WHERE verification_status = 'verified' GROUP BY 1 HAVING count(*) > 1;
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE UNIQUE INDEX IF NOT EXISTS idx_domains_unique_verified_domain
  ON domains (lower(domain))
  WHERE verification_status = 'verified';

COMMIT;
