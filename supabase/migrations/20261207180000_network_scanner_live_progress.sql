-- Cyphward Network Scanner live mid-scan progress column.
-- Idempotent. ADD COLUMN with a constant default is metadata-only on PostgreSQL 11+. The CHECK is
-- added NOT VALID (brief lock, no scan) and then validated, which scans existing rows under a
-- SHARE UPDATE EXCLUSIVE lock that does not block reads or writes.

ALTER TABLE network_scan_runs
  ADD COLUMN IF NOT EXISTS progress JSONB NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'network_scan_runs_progress_object_chk'
  ) THEN
    ALTER TABLE network_scan_runs
      ADD CONSTRAINT network_scan_runs_progress_object_chk
      CHECK (jsonb_typeof(progress) = 'object' AND pg_column_size(progress) <= 131072) NOT VALID;
  END IF;
END $$;

ALTER TABLE network_scan_runs VALIDATE CONSTRAINT network_scan_runs_progress_object_chk;
