-- Cyphward Network Scanner live mid-scan progress column.
-- Safe, idempotent, metadata-only ALTER TABLE on PostgreSQL 11+.

ALTER TABLE network_scan_runs
  ADD COLUMN IF NOT EXISTS progress JSONB NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'network_scan_runs_progress_object_chk'
  ) THEN
    ALTER TABLE network_scan_runs
      ADD CONSTRAINT network_scan_runs_progress_object_chk
      CHECK (jsonb_typeof(progress) = 'object' AND pg_column_size(progress) <= 131072);
  END IF;
END $$;
