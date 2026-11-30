-- Rollback for migrations/0043. Run by hand, after reverting the code that
-- writes these columns (ein/ss4Section.ts and its poller in index.ts).
-- Deletes every stored SS-4 section and ID-check result: export them first.
BEGIN;
DROP INDEX IF EXISTS idx_orders_ss4_status;
ALTER TABLE orders
  DROP COLUMN IF EXISTS ss4_answers,
  DROP COLUMN IF EXISTS ss4_status,
  DROP COLUMN IF EXISTS ss4_blockers,
  DROP COLUMN IF EXISTS ss4_status_history,
  DROP COLUMN IF EXISTS ss4_assembled_at,
  DROP COLUMN IF EXISTS ss4_id_check_status,
  DROP COLUMN IF EXISTS ss4_id_check_failure,
  DROP COLUMN IF EXISTS ss4_id_check_name,
  DROP COLUMN IF EXISTS ss4_id_check_by,
  DROP COLUMN IF EXISTS ss4_id_check_at,
  DROP COLUMN IF EXISTS client_service_agreement_version,
  DROP COLUMN IF EXISTS client_service_agreement_accepted_at;
DELETE FROM schema_migrations WHERE version = '0043_orders_ss4_section';
COMMIT;
