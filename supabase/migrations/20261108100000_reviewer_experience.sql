-- Reviewer experience (C6 follow-up). See backend/app/compliance/reviewer.py and reviewer_licence.py.
--
-- Adds to compliance_reviewer_grants (all nullable, no table rewrite):
--   reviewer_type               chosen by the organisation owner when granting: 'dpco_practitioner' or 'outsourced_dpo'.
--                               Set once, on insert. Grants made before this migration keep NULL.
--   firm_name, licence_number,  given by the reviewer on their first visit to the grant, as provided (never checked by
--   details_provided_at         this table). The licence number is for a DPCO practitioner only. Every edit moves
--                               details_provided_at forward, which is what makes an earlier licence check stale.
--   licence_check_at, _by,      recorded only from the Cyphward owner console: "checked against the NDPC published DPCO
--   _note, _withdrawn_at        list". A check counts only while it is not withdrawn and is not older than the details.
--
-- Guard (trigger compliance_reviewer_grants_details_guard, alongside the existing grant guard, which is not changed):
--   * a grant is inserted without any details or licence check (the organisation owner holds INSERT, so this is what
--     stops a customer path from writing a check);
--   * reviewer_type never changes after insert;
--   * details change only on an active grant, only together with a newer details_provided_at, and only when the
--     transaction names (cyphward.reviewer_user_id) the verified account the grant is for, who is not a member;
--   * licence-check columns change only when the transaction names (cyphward.owner_console_session) a live console
--     session of a platform owner, and a new check must be recorded by that owner; details and a check never change in
--     the same statement.
--   The two session settings can be set by any role that can run SQL, so the trigger is defence in depth against a
--   wrong code path, not a boundary against the application role itself. The API enforces the same rules and is tested.
--
-- Privileges: cyphward_app keeps SELECT and INSERT, and gets UPDATE on exactly the columns the reviewer and owner
-- console paths set (plus revoked_at, revoked_by as before). Nothing for PUBLIC, anon or authenticated.
--
-- Additive and idempotent: safe to apply twice. 20261019200000 and 20261019200001 are not edited.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE compliance_reviewer_grants
  ADD COLUMN IF NOT EXISTS reviewer_type              text,
  ADD COLUMN IF NOT EXISTS firm_name                  text,
  ADD COLUMN IF NOT EXISTS licence_number             text,
  ADD COLUMN IF NOT EXISTS details_provided_at        timestamptz,
  ADD COLUMN IF NOT EXISTS licence_check_at           timestamptz,
  ADD COLUMN IF NOT EXISTS licence_check_by           uuid REFERENCES profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS licence_check_note         text,
  ADD COLUMN IF NOT EXISTS licence_check_withdrawn_at timestamptz;

-- Check constraints, added once (every existing row has NULL in the new columns, so validation is a quick scan).
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN SELECT * FROM (VALUES
    ('reviewer_grant_type_known',
     $c$CHECK (reviewer_type IS NULL OR reviewer_type IN ('dpco_practitioner', 'outsourced_dpo'))$c$),
    ('reviewer_grant_firm_name_shape',
     $c$CHECK (firm_name IS NULL OR (char_length(firm_name) BETWEEN 2 AND 120 AND firm_name !~ '[[:cntrl:]]'))$c$),
    ('reviewer_grant_licence_number_shape',
     $c$CHECK (licence_number IS NULL OR licence_number ~ '^[A-Za-z0-9][A-Za-z0-9 /.-]{2,39}$')$c$),
    ('reviewer_grant_licence_for_practitioner',
     $c$CHECK (licence_number IS NULL OR reviewer_type = 'dpco_practitioner')$c$),
    ('reviewer_grant_details_together',
     $c$CHECK ((firm_name IS NULL) = (details_provided_at IS NULL) AND (licence_number IS NULL OR firm_name IS NOT NULL))$c$),
    ('reviewer_grant_licence_check_shape',
     $c$CHECK ((licence_check_at IS NULL) = (licence_check_note IS NULL)
              AND (licence_check_note IS NULL OR char_length(licence_check_note) BETWEEN 5 AND 300)
              AND (licence_check_at IS NULL OR licence_number IS NOT NULL)
              AND (licence_check_withdrawn_at IS NULL OR (licence_check_at IS NOT NULL
                                                          AND licence_check_withdrawn_at >= licence_check_at)))$c$)
  ) AS t(name, def) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conrelid = 'compliance_reviewer_grants'::regclass AND conname = c.name) THEN
      EXECUTE format('ALTER TABLE compliance_reviewer_grants ADD CONSTRAINT %I %s', c.name, c.def);
    END IF;
  END LOOP;
END $$;

-- The owner console's list: grants that carry details, newest first.
CREATE INDEX IF NOT EXISTS idx_reviewer_grants_details
  ON compliance_reviewer_grants (details_provided_at DESC) WHERE details_provided_at IS NOT NULL;

-- ── Guard trigger ─────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION compliance_reviewer_grants_details_guard() RETURNS trigger AS $$
DECLARE
  details_changed boolean;
  check_changed   boolean;
  setting         text;
  actor           uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.firm_name IS NOT NULL OR NEW.licence_number IS NOT NULL OR NEW.details_provided_at IS NOT NULL
       OR NEW.licence_check_at IS NOT NULL OR NEW.licence_check_by IS NOT NULL OR NEW.licence_check_note IS NOT NULL
       OR NEW.licence_check_withdrawn_at IS NOT NULL THEN
      RAISE EXCEPTION 'a reviewer grant starts without reviewer details or a licence check' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.reviewer_type IS DISTINCT FROM OLD.reviewer_type THEN
    RAISE EXCEPTION 'the reviewer type of a grant cannot be changed' USING ERRCODE = 'check_violation';
  END IF;

  details_changed := NEW.firm_name IS DISTINCT FROM OLD.firm_name
                     OR NEW.licence_number IS DISTINCT FROM OLD.licence_number
                     OR NEW.details_provided_at IS DISTINCT FROM OLD.details_provided_at;
  -- licence_check_by turning NULL alone during a cascaded profile delete (ON DELETE SET NULL, pg_trigger_depth() > 1)
  -- is let through; a direct UPDATE clearing licence_check_by still requires the owner-console check below.
  check_changed := NEW.licence_check_at IS DISTINCT FROM OLD.licence_check_at
                   OR NEW.licence_check_note IS DISTINCT FROM OLD.licence_check_note
                   OR NEW.licence_check_withdrawn_at IS DISTINCT FROM OLD.licence_check_withdrawn_at
                   OR (NEW.licence_check_by IS DISTINCT FROM OLD.licence_check_by
                       AND NOT (NEW.licence_check_by IS NULL AND pg_trigger_depth() > 1));

  IF details_changed AND check_changed THEN
    RAISE EXCEPTION 'reviewer details and a licence check are never changed together' USING ERRCODE = 'check_violation';
  END IF;

  IF details_changed THEN
    IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NOT NULL OR OLD.expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'reviewer details can only be given on an active grant' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.firm_name IS NULL OR NEW.details_provided_at IS NULL
       OR (OLD.details_provided_at IS NOT NULL AND NEW.details_provided_at <= OLD.details_provided_at)
       OR (OLD.licence_check_at IS NOT NULL AND NEW.details_provided_at <= OLD.licence_check_at) THEN
      RAISE EXCEPTION 'reviewer details need a firm name and a newer time' USING ERRCODE = 'check_violation';
    END IF;
    setting := coalesce(current_setting('cyphward.reviewer_user_id', true), '');
    IF setting !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
      RAISE EXCEPTION 'reviewer details can only be given by the reviewer' USING ERRCODE = 'check_violation';
    END IF;
    actor := setting::uuid;
    IF NOT EXISTS (SELECT 1 FROM profiles p
                   WHERE p.id = actor AND lower(p.email) = NEW.reviewer_email AND p.email_verified_at IS NOT NULL)
       OR EXISTS (SELECT 1 FROM organization_members m WHERE m.org_id = NEW.org_id AND m.user_id = actor) THEN
      RAISE EXCEPTION 'reviewer details can only be given by the reviewer' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF check_changed THEN
    setting := coalesce(current_setting('cyphward.owner_console_session', true), '');
    IF setting !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
      RAISE EXCEPTION 'a licence check can only be recorded from the owner console' USING ERRCODE = 'check_violation';
    END IF;
    SELECT s.user_id INTO actor
      FROM owner_sessions s JOIN platform_owners o ON o.user_id = s.user_id
     WHERE s.id = setting::uuid AND s.revoked_at IS NULL AND s.purpose = 'console'
       AND s.expires_at > clock_timestamp();
    IF actor IS NULL THEN
      RAISE EXCEPTION 'a licence check can only be recorded from the owner console' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.licence_check_at IS DISTINCT FROM OLD.licence_check_at
       OR NEW.licence_check_note IS DISTINCT FROM OLD.licence_check_note
       OR NEW.licence_check_by IS DISTINCT FROM OLD.licence_check_by THEN
      -- Recording (or re-recording) a check: by this owner, not withdrawn, for the details as they are now.
      IF NEW.licence_check_at IS NULL OR NEW.licence_check_by IS DISTINCT FROM actor
         OR NEW.licence_check_withdrawn_at IS NOT NULL OR NEW.licence_number IS NULL
         OR NEW.details_provided_at IS NULL OR NEW.licence_check_at < NEW.details_provided_at THEN
        RAISE EXCEPTION 'a licence check must be recorded by the signed-in owner for the current details'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSIF NOT (OLD.licence_check_withdrawn_at IS NULL AND NEW.licence_check_withdrawn_at IS NOT NULL) THEN
      -- Withdrawing is the only other change, once; a withdrawal is never cleared except by recording a new check.
      RAISE EXCEPTION 'a licence check can only be withdrawn once' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_compliance_reviewer_grants_details_guard ON compliance_reviewer_grants;
CREATE TRIGGER trg_compliance_reviewer_grants_details_guard
  BEFORE INSERT OR UPDATE ON compliance_reviewer_grants
  FOR EACH ROW EXECUTE FUNCTION compliance_reviewer_grants_details_guard();

-- ── Privileges ────────────────────────────────────────────────────────────

REVOKE ALL ON compliance_reviewer_grants FROM PUBLIC;
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON compliance_reviewer_grants FROM %I', r);
    END IF;
  END LOOP;
END $$;

-- The complete set for the app role, re-asserted (REVOKE ALL on the table also drops column-level grants).
REVOKE ALL ON compliance_reviewer_grants FROM cyphward_app;
GRANT SELECT, INSERT ON compliance_reviewer_grants TO cyphward_app;
GRANT UPDATE (revoked_at, revoked_by,
              firm_name, licence_number, details_provided_at,
              licence_check_at, licence_check_by, licence_check_note, licence_check_withdrawn_at)
  ON compliance_reviewer_grants TO cyphward_app;

COMMIT;
