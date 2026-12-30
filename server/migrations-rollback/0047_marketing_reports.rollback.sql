-- Rollback for 0047. Drops the report views and the three report-only tables.
-- Orders, filings, events and payments are untouched.
BEGIN;
DROP VIEW IF EXISTS report_leads;
DROP VIEW IF EXISTS report_orders;
DROP TABLE IF EXISTS marketing_experiments;
DROP TABLE IF EXISTS site_analytics_daily;
DROP TABLE IF EXISTS ad_performance_daily;
DELETE FROM schema_migrations WHERE version = '0047_marketing_reports';
COMMIT;
