-- Rollback for migrations/0045. Kept outside migrations/ because the runner
-- applies every .sql file in that folder. Run by hand.
--
-- Puts back the versions 0045 retired and retires the ones it added. The new rows
-- are kept, not deleted, because an order may already name them. To go forward again,
-- swap the two statuses back rather than running 0045 a second time.
BEGIN;
UPDATE offers SET status = 'retired'
 WHERE status = 'active' AND notes LIKE '%live-mode Stripe Price (migration 0045).';
UPDATE offers SET status = 'active'
 WHERE (offer_code, offer_version) IN (
   ('EIN_FILING_EXPRESS', 'v2'), ('FASTTRACK', 'v3'),
   ('REGISTERED_AGENT_3YR', 'v2'), ('CREDENTIALS_KIT', 'v1'));
DELETE FROM schema_migrations WHERE version = '0045_offer_master_live_stripe_prices';
COMMIT;
