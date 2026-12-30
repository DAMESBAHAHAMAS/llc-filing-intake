-- Rollback for migrations/0045. Kept outside migrations/ because the runner
-- applies every .sql file in that folder. Run by hand.
--
-- Puts back the versions 0045 retired and retires the ones it added. The new rows
-- are kept, not deleted, because an order may already name them.
BEGIN;
UPDATE offers SET status = 'retired'
 WHERE status = 'active' AND notes LIKE '%live-mode Stripe Price (migration 0045).';
UPDATE offers SET status = 'active'
 WHERE (offer_code, offer_version) IN (
   ('DIY_STATE_FEE', 'v1'), ('DIY_SERVICE_FEE', 'v2'), ('DIY_CERT_OF_STATUS', 'v1'),
   ('DIY_CERTIFIED_COPY_ADDON', 'v1'), ('EIN_FILING', 'v1'), ('EIN_FILING_EXPRESS', 'v2'),
   ('FASTTRACK', 'v3'), ('REGISTERED_AGENT_3YR', 'v2'), ('CREDENTIALS_KIT', 'v1'));
DELETE FROM schema_migrations WHERE version = '0045_offer_master_live_stripe_prices';
COMMIT;
