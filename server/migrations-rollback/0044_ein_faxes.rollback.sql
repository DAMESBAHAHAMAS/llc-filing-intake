-- Rollback for migrations/0044. Run by hand, after reverting the code that uses
-- these tables (ein/einFaxInbound.ts, routes/webhooksTelnyxFax.ts,
-- routes/einFaxes.ts and the fax sweeper in index.ts).
-- Deletes every stored IRS fax PDF: download the ones still needed first
-- (GET /api/ein-faxes/:faxId/pdf).
-- Orders in awaiting_ein or ein_fax_received go back to 'signed' (the last
-- status 0043 knows), so the old CHECK can be restored; their history keeps the
-- later entries.
BEGIN;
DROP TABLE IF EXISTS ein_faxes;
DROP TABLE IF EXISTS telnyx_fax_events;
UPDATE orders SET ss4_status = 'signed' WHERE ss4_status IN ('awaiting_ein', 'ein_fax_received');
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_ss4_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_ss4_status_check
  CHECK (ss4_status IS NULL OR ss4_status IN ('collecting', 'waiting_on_id_check', 'ready_to_sign', 'signed'));
DELETE FROM schema_migrations WHERE version = '0044_ein_faxes';
COMMIT;
