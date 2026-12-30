-- Rollback for migrations/0046. Kept outside migrations/ because the runner
-- applies every .sql file in that folder. Run by hand. Drops the tracking data.
BEGIN;
DROP TABLE IF EXISTS marketing_events;
ALTER TABLE filing_sessions
  DROP COLUMN IF EXISTS utm_content, DROP COLUMN IF EXISTS utm_term, DROP COLUMN IF EXISTS click_id,
  DROP COLUMN IF EXISTS click_id_type, DROP COLUMN IF EXISTS landing_path, DROP COLUMN IF EXISTS referrer_domain,
  DROP COLUMN IF EXISTS first_destination, DROP COLUMN IF EXISTS visitor_id, DROP COLUMN IF EXISTS consent_analytics,
  DROP COLUMN IF EXISTS consent_ads, DROP COLUMN IF EXISTS is_test;
DELETE FROM schema_migrations WHERE version = '0046_marketing_tracking';
COMMIT;
