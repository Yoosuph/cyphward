-- Expand canonical plan catalog to starter, growth, scale, and enterprise.
--
-- Strictly additive: existing starter/growth organizations and subscriptions are
-- untouched. `scale` unlocks Cloud Security (read-only AWS & Microsoft 365 checks,
-- up to 5 connected accounts); `enterprise` is assigned manually by Cyphward for
-- banks, PSPs, and multi-account regulated institutions.
-- Also aligns subscriptions.plan default to 'growth' (matching organizations.plan)
-- and uses NOT VALID + VALIDATE CONSTRAINT to avoid prolonged ACCESS EXCLUSIVE locks.

ALTER TABLE subscriptions ALTER COLUMN plan SET DEFAULT 'growth';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'organizations_plan_check') THEN
    ALTER TABLE organizations DROP CONSTRAINT organizations_plan_check;
  END IF;
  ALTER TABLE organizations
    ADD CONSTRAINT organizations_plan_check
    CHECK (plan IN ('starter', 'growth', 'scale', 'enterprise')) NOT VALID;
  ALTER TABLE organizations VALIDATE CONSTRAINT organizations_plan_check;

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'subscriptions_plan_check') THEN
    ALTER TABLE subscriptions DROP CONSTRAINT subscriptions_plan_check;
  END IF;
  ALTER TABLE subscriptions
    ADD CONSTRAINT subscriptions_plan_check
    CHECK (plan IN ('starter', 'growth', 'scale', 'enterprise')) NOT VALID;
  ALTER TABLE subscriptions VALIDATE CONSTRAINT subscriptions_plan_check;
END $$;
