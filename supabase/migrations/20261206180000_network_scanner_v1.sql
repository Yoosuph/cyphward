-- Cyphward Network Scanner (cyphward-sensor) v1 schema.
-- See backend/app/network_scanner/store.py and backend/app/api/network_scanner.py.
--
-- Three tenant-scoped tables behind RLS and least-privilege cyphward_app grants:
--   network_sensors     per-org registered sensors (pending_enrollment | active | paused | revoked).
--                       Single-use enrollment tokens and revocable API keys are stored ONLY as
--                       SHA-256 hex digests; revoking wipes all token/key hashes immediately.
--   network_scan_runs   audit log and daemon job queue for both cli_oneshot and dashboard_queued
--                       runs, with per-sensor active queue uniqueness and client_run_id idempotency.
--   network_findings    deduplicated internal network & Active Directory findings keyed by
--                       (org_id, sensor_id, fingerprint) with open | resolved | accepted lifecycle.
--
-- Additive and idempotent: safe to apply twice without downtime.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS network_sensors (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                 uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name                   text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 100 AND name !~ '[[:cntrl:]]'),
  status                 text NOT NULL DEFAULT 'pending_enrollment'
                           CHECK (status IN ('pending_enrollment', 'active', 'paused', 'revoked')),
  enrollment_token_hash  text CHECK (enrollment_token_hash IS NULL OR enrollment_token_hash ~ '^[0-9a-f]{64}$'),
  enrollment_expires_at  timestamptz,
  api_key_hash           text CHECK (api_key_hash IS NULL OR api_key_hash ~ '^[0-9a-f]{64}$'),
  api_key_prefix         text CHECK (api_key_prefix IS NULL OR api_key_prefix ~ '^cws_live_[A-Za-z0-9_-]{4,16}$'),
  hostname               text CHECK (hostname IS NULL OR (char_length(hostname) BETWEEN 1 AND 255 AND hostname !~ '[[:cntrl:]]')),
  os                     text CHECK (os IS NULL OR os ~ '^[a-z0-9._-]{1,32}$'),
  arch                   text CHECK (arch IS NULL OR arch ~ '^[a-z0-9._-]{1,32}$'),
  sensor_version         text CHECK (sensor_version IS NULL OR (char_length(sensor_version) BETWEEN 1 AND 64 AND sensor_version !~ '[[:cntrl:]]')),
  allowed_cidrs          jsonb NOT NULL DEFAULT '[]'::jsonb
                           CHECK (jsonb_typeof(allowed_cidrs) = 'array' AND jsonb_array_length(allowed_cidrs) <= 64 AND pg_column_size(allowed_cidrs) <= 8192),
  last_seen_at           timestamptz,
  enrolled_at            timestamptz,
  created_by             uuid REFERENCES profiles(id) ON DELETE SET NULL,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  revoked_at             timestamptz,
  UNIQUE (org_id, id),
  CONSTRAINT network_sensors_pending_has_token
    CHECK (
      status <> 'pending_enrollment'
      OR (enrollment_token_hash IS NOT NULL AND enrollment_expires_at IS NOT NULL AND api_key_hash IS NULL)
    ),
  CONSTRAINT network_sensors_enrolled_has_key
    CHECK (
      status NOT IN ('active', 'paused')
      OR (api_key_hash IS NOT NULL AND api_key_prefix IS NOT NULL AND enrollment_token_hash IS NULL AND enrolled_at IS NOT NULL)
    ),
  CONSTRAINT network_sensors_revoked_clean
    CHECK (
      (status <> 'revoked' AND revoked_at IS NULL)
      OR (status = 'revoked' AND revoked_at IS NOT NULL AND api_key_hash IS NULL AND enrollment_token_hash IS NULL)
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_network_sensors_enroll_hash
  ON network_sensors (enrollment_token_hash) WHERE enrollment_token_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_network_sensors_api_key_hash
  ON network_sensors (api_key_hash) WHERE api_key_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_network_sensors_org_status
  ON network_sensors (org_id, status, created_at DESC);

CREATE OR REPLACE FUNCTION network_sensors_guard() RETURNS trigger AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'network sensor id is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION 'network sensor org_id is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'revoked' AND NEW.status <> 'revoked' THEN
    RAISE EXCEPTION 'a revoked network sensor cannot be reactivated' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('active', 'paused') AND NEW.status = 'pending_enrollment' THEN
    RAISE EXCEPTION 'an enrolled network sensor cannot revert to pending_enrollment' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS network_sensors_guard ON network_sensors;
CREATE TRIGGER network_sensors_guard
  BEFORE UPDATE ON network_sensors
  FOR EACH ROW EXECUTE FUNCTION network_sensors_guard();


CREATE TABLE IF NOT EXISTS network_scan_runs (
  id                               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                           uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  sensor_id                        uuid NOT NULL,
  client_run_id                    text CHECK (client_run_id IS NULL OR client_run_id ~ '^[A-Za-z0-9_-]{8,128}$'),
  trigger_mode                     text NOT NULL CHECK (trigger_mode IN ('cli_oneshot', 'dashboard_queued')),
  status                           text NOT NULL DEFAULT 'queued'
                                     CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  requested_cidrs                  jsonb NOT NULL DEFAULT '[]'::jsonb
                                     CHECK (jsonb_typeof(requested_cidrs) = 'array' AND jsonb_array_length(requested_cidrs) <= 64 AND pg_column_size(requested_cidrs) <= 8192),
  requested_ports                  jsonb NOT NULL DEFAULT '[]'::jsonb
                                     CHECK (jsonb_typeof(requested_ports) = 'array' AND jsonb_array_length(requested_ports) <= 256 AND pg_column_size(requested_ports) <= 8192),
  effective_ports                  jsonb NOT NULL DEFAULT '[]'::jsonb
                                     CHECK (jsonb_typeof(effective_ports) = 'array' AND jsonb_array_length(effective_ports) <= 256 AND pg_column_size(effective_ports) <= 8192),
  effective_cidrs                  jsonb NOT NULL DEFAULT '[]'::jsonb
                                     CHECK (jsonb_typeof(effective_cidrs) = 'array' AND jsonb_array_length(effective_cidrs) <= 64 AND pg_column_size(effective_cidrs) <= 8192),
  excluded_cidrs                   jsonb NOT NULL DEFAULT '[]'::jsonb
                                     CHECK (jsonb_typeof(excluded_cidrs) = 'array' AND jsonb_array_length(excluded_cidrs) <= 128 AND pg_column_size(excluded_cidrs) <= 8192),
  sensor_version                   text CHECK (sensor_version IS NULL OR (char_length(sensor_version) BETWEEN 1 AND 64 AND sensor_version !~ '[[:cntrl:]]')),
  hosts_targeted                   integer NOT NULL DEFAULT 0 CHECK (hosts_targeted >= 0 AND hosts_targeted <= 4096),
  hosts_discovered                 integer NOT NULL DEFAULT 0 CHECK (hosts_discovered >= 0 AND hosts_discovered <= 4096),
  open_ports_count                 integer NOT NULL DEFAULT 0 CHECK (open_ports_count >= 0 AND open_ports_count <= 1048576),
  truncated                        boolean NOT NULL DEFAULT false,
  total_findings_before_truncation integer NOT NULL DEFAULT 0 CHECK (total_findings_before_truncation >= 0),
  findings_summary                 jsonb NOT NULL DEFAULT '{"critical":0,"high":0,"medium":0,"low":0,"info":0,"total":0}'::jsonb
                                     CHECK (jsonb_typeof(findings_summary) = 'object' AND pg_column_size(findings_summary) <= 2048),
  hosts_snapshot                   jsonb NOT NULL DEFAULT '[]'::jsonb
                                     CHECK (jsonb_typeof(hosts_snapshot) = 'array' AND octet_length(hosts_snapshot::text) <= 1048576 AND pg_column_size(hosts_snapshot) <= 2097152),
  error_message                    text CHECK (error_message IS NULL OR (char_length(error_message) <= 1000 AND error_message !~ '[[:cntrl:]]')),
  requested_by                     uuid REFERENCES profiles(id) ON DELETE SET NULL,
  requested_at                     timestamptz NOT NULL DEFAULT now(),
  claimed_at                       timestamptz,
  lease_expires_at                 timestamptz,
  started_at                       timestamptz,
  completed_at                     timestamptz,
  UNIQUE (org_id, sensor_id, id),
  FOREIGN KEY (org_id, sensor_id) REFERENCES network_sensors (org_id, id) ON DELETE CASCADE,
  CONSTRAINT network_runs_running_lease
    CHECK (
      (status = 'running' AND claimed_at IS NOT NULL AND lease_expires_at IS NOT NULL)
      OR (status <> 'running' AND lease_expires_at IS NULL)
    )
);

-- Idempotent one-shot CLI run uploads per sensor.
CREATE UNIQUE INDEX IF NOT EXISTS uq_network_runs_client_run_id
  ON network_scan_runs (org_id, sensor_id, client_run_id) WHERE client_run_id IS NOT NULL;
-- At most one queued or running job per sensor at a time.
CREATE UNIQUE INDEX IF NOT EXISTS uq_network_runs_active_sensor
  ON network_scan_runs (org_id, sensor_id) WHERE status IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS idx_network_runs_sensor_recent
  ON network_scan_runs (org_id, sensor_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_network_runs_org_recent
  ON network_scan_runs (org_id, requested_at DESC);


CREATE TABLE IF NOT EXISTS network_findings (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  sensor_id       uuid NOT NULL,
  last_run_id     uuid NOT NULL,
  fingerprint     text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{32,64}$'),
  check_id        text NOT NULL CHECK (check_id ~ '^INT-[A-Z]+-[0-9]{3}$'),
  category        text NOT NULL CHECK (category IN ('active_directory', 'exposed_services', 'remote_access', 'internal_tls')),
  title           text NOT NULL CHECK (char_length(title) BETWEEN 2 AND 200 AND title !~ '[[:cntrl:]]'),
  severity        text NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'accepted')),
  host_ip         text NOT NULL CHECK (char_length(host_ip) BETWEEN 3 AND 64 AND host_ip !~ '[[:cntrl:]]'),
  hostname        text CHECK (hostname IS NULL OR (char_length(hostname) BETWEEN 1 AND 255 AND hostname !~ '[[:cntrl:]]')),
  port            integer NOT NULL CHECK (port BETWEEN 1 AND 65535),
  protocol        text NOT NULL DEFAULT 'tcp' CHECK (protocol IN ('tcp', 'udp')),
  description     text NOT NULL CHECK (char_length(description) BETWEEN 2 AND 1000 AND description !~ '[[:cntrl:]]'),
  remediation     text NOT NULL CHECK (char_length(remediation) BETWEEN 2 AND 1000 AND remediation !~ '[[:cntrl:]]'),
  evidence        jsonb NOT NULL DEFAULT '{}'::jsonb
                    CHECK (jsonb_typeof(evidence) = 'object' AND octet_length(evidence::text) <= 16384 AND pg_column_size(evidence) <= 65536),
  accepted_note   text CHECK (accepted_note IS NULL OR (char_length(accepted_note) <= 500 AND accepted_note !~ '[[:cntrl:]]')),
  accepted_by     uuid REFERENCES profiles(id) ON DELETE SET NULL,
  accepted_at     timestamptz,
  first_seen_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at    timestamptz NOT NULL DEFAULT now(),
  resolved_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, sensor_id, fingerprint),
  FOREIGN KEY (org_id, sensor_id) REFERENCES network_sensors (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, sensor_id, last_run_id) REFERENCES network_scan_runs (org_id, sensor_id, id) ON DELETE CASCADE,
  CONSTRAINT network_findings_status_timestamps
    CHECK (
      (status = 'open' AND resolved_at IS NULL AND accepted_at IS NULL)
      OR (status = 'resolved' AND resolved_at IS NOT NULL AND accepted_at IS NULL)
      OR (status = 'accepted' AND accepted_at IS NOT NULL AND resolved_at IS NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_network_findings_org_status_sev
  ON network_findings (org_id, status, severity, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_network_findings_sensor_status
  ON network_findings (org_id, sensor_id, status);
CREATE INDEX IF NOT EXISTS idx_network_findings_run
  ON network_findings (org_id, last_run_id);

-- ── Row-level security & least-privilege grants ───────────────────────────
DO $$
DECLARE
  tbl text;
  r   text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['network_sensors', 'network_scan_runs', 'network_findings'] LOOP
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

-- Rows are soft-revoked/updated, never hard-deleted by the app role (org purge cascades as owner).
GRANT SELECT, INSERT, UPDATE ON network_sensors TO cyphward_app;
GRANT SELECT, INSERT, UPDATE ON network_scan_runs TO cyphward_app;
GRANT SELECT, INSERT, UPDATE ON network_findings TO cyphward_app;

COMMIT;
