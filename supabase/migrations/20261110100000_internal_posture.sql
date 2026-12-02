-- Internal Read-Only Posture Engine (Phase 1). See backend/app/posture/store.py.
--
-- Three tenant-scoped tables, all behind RLS and explicit cyphward_app grants:
--   posture_connections    configured AWS (AssumeRole + ExternalId) and Microsoft 365
--                          (read-only Graph App Registration) connections. AWS rows
--                          never store secrets; M365 client secrets are stored only as
--                          X25519+AES-256-GCM sealed envelopes (cw-seal-v1:...) bound
--                          to (org_id, connection_id, provider) via AEAD AAD.
--   posture_runs           durable job queue and run history claimed over outbound HTTPS
--                          by the isolated posture collector worker (separate from scans
--                          and privacy_browser_jobs). Claim tokens are stored hashed.
--   posture_check_results  strictly append-only observed posture check outcomes.
--                          cyphward_app receives SELECT and INSERT only (no UPDATE/DELETE).
--
-- Additive and idempotent: safe to apply twice. Feature flag INTERNAL_POSTURE_ENABLED
-- defaults to off, so applying this changes nothing until enabled.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS posture_connections (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id              uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider            text NOT NULL CHECK (provider IN ('aws', 'microsoft_365')),
  display_name        text NOT NULL CHECK (char_length(display_name) BETWEEN 2 AND 100 AND display_name !~ '[[:cntrl:]]'),
  external_account_id text CHECK (external_account_id IS NULL OR (char_length(external_account_id) BETWEEN 4 AND 128 AND external_account_id !~ '[[:cntrl:]]')),
  config              jsonb NOT NULL DEFAULT '{}'::jsonb
                        CHECK (jsonb_typeof(config) = 'object' AND pg_column_size(config) <= 16384),
  external_id         text CHECK (external_id IS NULL OR external_id ~ '^cw-ext-[A-Za-z0-9_-]{32,96}$'),
  secret_ciphertext   text CHECK (secret_ciphertext IS NULL OR (secret_ciphertext ~ '^cw-seal-v1:[A-Za-z0-9_-]{1,32}:[A-Za-z0-9_-]+$' AND char_length(secret_ciphertext) BETWEEN 50 AND 4096)),
  secret_hint         text CHECK (secret_hint IS NULL OR (char_length(secret_hint) BETWEEN 1 AND 8 AND secret_hint !~ '[[:cntrl:]]')),
  secret_expires_at   timestamptz,
  status              text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'connected', 'error', 'disconnected')),
  last_tested_at      timestamptz,
  last_collected_at   timestamptz,
  last_error_code     text CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{2,64}$'),
  last_error_summary  text CHECK (last_error_summary IS NULL OR (char_length(last_error_summary) <= 300 AND last_error_summary !~ '[[:cntrl:]]')),
  created_by          uuid REFERENCES profiles(id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  disconnected_at     timestamptz,
  UNIQUE (org_id, id),
  -- AWS connections always carry a server-generated ExternalId and NEVER store secrets.
  CONSTRAINT posture_conn_aws_no_secret
    CHECK (provider <> 'aws' OR (external_id IS NOT NULL AND secret_ciphertext IS NULL AND secret_hint IS NULL)),
  -- Microsoft 365 connections do not use AWS ExternalId.
  CONSTRAINT posture_conn_m365_no_external_id
    CHECK (provider <> 'microsoft_365' OR external_id IS NULL),
  -- Ciphertext and masked hint always appear together.
  CONSTRAINT posture_conn_secret_hint_pair
    CHECK ((secret_ciphertext IS NULL) = (secret_hint IS NULL)),
  -- Disconnected connections must have secrets wiped and disconnected_at recorded.
  CONSTRAINT posture_conn_disconnected_clean
    CHECK (
      (status <> 'disconnected' AND disconnected_at IS NULL)
      OR (status = 'disconnected' AND disconnected_at IS NOT NULL AND secret_ciphertext IS NULL AND secret_hint IS NULL)
    ),
  -- Active Microsoft 365 connections must have a sealed secret.
  CONSTRAINT posture_conn_m365_active_secret
    CHECK (provider <> 'microsoft_365' OR status = 'disconnected' OR secret_ciphertext IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_posture_connections_external_id
  ON posture_connections (external_id) WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_posture_connections_org_status
  ON posture_connections (org_id, status, created_at DESC);

CREATE OR REPLACE FUNCTION posture_connections_guard() RETURNS trigger AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'posture connection id is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION 'posture connection org_id is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.provider IS DISTINCT FROM OLD.provider THEN
    RAISE EXCEPTION 'posture connection provider is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.external_id IS DISTINCT FROM OLD.external_id THEN
    RAISE EXCEPTION 'posture connection external_id is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.external_account_id IS NOT NULL AND NEW.external_account_id IS DISTINCT FROM OLD.external_account_id THEN
    RAISE EXCEPTION 'posture connection external_account_id is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'disconnected' AND NEW.status <> 'disconnected' THEN
    RAISE EXCEPTION 'a disconnected posture connection cannot be reactivated' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS posture_connections_guard ON posture_connections;
CREATE TRIGGER posture_connections_guard
  BEFORE UPDATE ON posture_connections
  FOR EACH ROW EXECUTE FUNCTION posture_connections_guard();


CREATE TABLE IF NOT EXISTS posture_runs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  connection_id    uuid NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('test', 'collect')),
  trigger_source   text NOT NULL CHECK (trigger_source IN ('manual', 'scheduled', 'connect')),
  status           text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  attempts         integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 10),
  max_attempts     integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 5),
  claimed_by       text CHECK (claimed_by IS NULL OR char_length(claimed_by) BETWEEN 1 AND 64),
  claim_generation integer NOT NULL DEFAULT 0 CHECK (claim_generation >= 0),
  claim_token_hash text CHECK (claim_token_hash IS NULL OR claim_token_hash ~ '^[0-9a-f]{64}$'),
  lease_expires_at timestamptz,
  summary          jsonb CHECK (summary IS NULL OR (jsonb_typeof(summary) = 'object' AND pg_column_size(summary) <= 8192)),
  error_code       text CHECK (error_code IS NULL OR error_code ~ '^[a-z0-9_]{2,64}$'),
  error_summary    text CHECK (error_summary IS NULL OR (char_length(error_summary) <= 300 AND error_summary !~ '[[:cntrl:]]')),
  requested_by     uuid REFERENCES profiles(id) ON DELETE SET NULL,
  requested_at     timestamptz NOT NULL DEFAULT now(),
  started_at       timestamptz,
  completed_at     timestamptz,
  UNIQUE (org_id, connection_id, id),
  FOREIGN KEY (org_id, connection_id) REFERENCES posture_connections (org_id, id) ON DELETE CASCADE,
  CONSTRAINT posture_runs_running_lease
    CHECK (
      (status = 'running' AND claimed_by IS NOT NULL AND claim_token_hash IS NOT NULL AND lease_expires_at IS NOT NULL)
      OR (status <> 'running' AND claimed_by IS NULL AND claim_token_hash IS NULL AND lease_expires_at IS NULL)
    )
);

-- At most one queued or running job per connection.
CREATE UNIQUE INDEX IF NOT EXISTS uq_posture_runs_active_conn
  ON posture_runs (org_id, connection_id) WHERE status IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS idx_posture_runs_queue
  ON posture_runs (requested_at, id) WHERE status IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS idx_posture_runs_conn_recent
  ON posture_runs (org_id, connection_id, requested_at DESC);


CREATE TABLE IF NOT EXISTS posture_check_results (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id              uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  connection_id       uuid NOT NULL,
  run_id              uuid NOT NULL,
  provider            text NOT NULL CHECK (provider IN ('aws', 'microsoft_365')),
  check_key           text NOT NULL CHECK (check_key ~ '^[a-z0-9_]+(\.[a-z0-9_]+){1,4}$' AND char_length(check_key) <= 96),
  title               text NOT NULL CHECK (char_length(title) BETWEEN 2 AND 160 AND title !~ '[[:cntrl:]]'),
  severity            text NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low')),
  status              text NOT NULL CHECK (status IN ('pass', 'fail', 'not_evaluated', 'not_applicable')),
  reason_code         text NOT NULL CHECK (reason_code ~ '^[a-z0-9_]{2,64}$'),
  summary             text NOT NULL CHECK (char_length(summary) BETWEEN 2 AND 400 AND summary !~ '[[:cntrl:]]'),
  resources_evaluated integer NOT NULL DEFAULT 0 CHECK (resources_evaluated >= 0),
  resources_failing   integer NOT NULL DEFAULT 0 CHECK (resources_failing >= 0 AND resources_failing <= resources_evaluated),
  evidence            jsonb NOT NULL DEFAULT '{}'::jsonb
                        CHECK (jsonb_typeof(evidence) = 'object' AND pg_column_size(evidence) <= 32768),
  remediation_hint    text NOT NULL CHECK (char_length(remediation_hint) BETWEEN 2 AND 600 AND remediation_hint !~ '[[:cntrl:]]'),
  observed_at         timestamptz NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, check_key),
  FOREIGN KEY (org_id, connection_id, run_id) REFERENCES posture_runs (org_id, connection_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_posture_results_latest
  ON posture_check_results (org_id, connection_id, check_key, observed_at DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_posture_results_run
  ON posture_check_results (org_id, run_id);

-- ── Row-level security & least-privilege grants ───────────────────────────
DO $$
DECLARE
  tbl text;
  r   text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['posture_connections', 'posture_runs', 'posture_check_results'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS cyphward_app_all ON %I', tbl);
    EXECUTE format('CREATE POLICY cyphward_app_all ON %I FOR ALL TO cyphward_app USING (true) WITH CHECK (true)', tbl);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', tbl);
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
        EXECUTE format('REVOKE ALL ON %I FROM %I', tbl, r);
      END IF;
    END LOOP;
    EXECUTE format('REVOKE ALL ON %I FROM cyphward_app', tbl);
  END LOOP;
END $$;

-- Connections and runs are never hard-deleted by the app role (rows leave only via org purge cascade).
GRANT SELECT, INSERT, UPDATE ON posture_connections TO cyphward_app;
GRANT SELECT, INSERT, UPDATE ON posture_runs TO cyphward_app;
-- Check results are strictly append-only.
GRANT SELECT, INSERT ON posture_check_results TO cyphward_app;

COMMIT;
