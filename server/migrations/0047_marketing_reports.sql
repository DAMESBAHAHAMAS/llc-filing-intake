-- 0047 — Marketing reports: one clean row per order and per lead, plus tables for
-- figures that come from outside this service. Needs 0046.
--
-- Additive only. The views read orders, filings and Stripe's signed notices; nothing
-- here changes them, and no payment code writes anything new.

-- 1) Orders, with the three money figures kept apart: held, collected, refunded.
CREATE OR REPLACE VIEW report_orders AS
SELECT
  o.order_id,
  o.filing_session_id,
  o.created_at,
  o.product,
  'llc'::text AS service_class,
  COALESCE(fs.first_destination, 'unclassified') AS destination,
  fs.utm_source, fs.utm_medium, fs.utm_campaign, fs.landing_path, fs.visitor_id,
  -- One customer is one email address; without one, one filing.
  COALESCE(NULLIF(lower(trim(fs.email)), ''), o.filing_session_id::text) AS customer_key,
  o.checkout_status,
  o.payment_status,
  o.total_cents,
  o.currency,
  o.authorized_at AS held_at,
  CASE WHEN o.payment_status IN ('paid', 'refunded') THEN COALESCE(o.captured_at, o.paid_at) END AS collected_at,
  CASE WHEN o.payment_status IN ('paid', 'refunded') THEN COALESCE(s.received_cents, o.total_cents) ELSE 0 END AS collected_cents,
  -- What Stripe's own signed notice said was received; NULL when no notice is on file.
  s.received_cents AS stripe_received_cents,
  o.released_at,
  COALESCE(r.refunded_at, CASE WHEN o.payment_status = 'refunded' THEN o.updated_at END) AS refunded_at,
  COALESCE(r.refunded_cents, CASE WHEN o.payment_status = 'refunded' THEN o.total_cents ELSE 0 END) AS refunded_cents,
  f.failed_at,
  o.fulfillment_status,
  o.fulfillment_started_at,
  o.fulfillment_completed_at,
  o.sunbiz_submitted_at,
  o.proof_of_filing_at,
  fs.current_stage = 'complete' AS intake_complete,
  -- Stripe marks its test mode in the session reference and in every notice.
  (fs.is_test
    OR COALESCE(fs.current_stage, '') LIKE 'qa%'
    OR COALESCE(o.stripe_checkout_session_id, '') LIKE 'cs\_test\_%'
    OR COALESCE(m.any_test, false)) AS is_test
FROM orders o
JOIN filing_sessions fs USING (filing_session_id)
LEFT JOIN LATERAL (
  SELECT sum((e.payload #>> '{data,object,amount_received}')::bigint)::bigint AS received_cents
  FROM stripe_webhook_events e
  WHERE e.order_id = o.order_id AND e.type = 'payment_intent.succeeded'
) s ON true
LEFT JOIN LATERAL (
  -- amount_refunded is the running total for the charge, so the largest is the latest.
  SELECT max((e.payload #>> '{data,object,amount_refunded}')::bigint) AS refunded_cents, max(e.received_at) AS refunded_at
  FROM stripe_webhook_events e
  WHERE e.order_id = o.order_id AND e.type = 'charge.refunded'
) r ON r.refunded_cents IS NOT NULL
LEFT JOIN LATERAL (
  SELECT max(e.received_at) AS failed_at FROM stripe_webhook_events e
  WHERE e.order_id = o.order_id AND e.type = 'payment_intent.payment_failed'
) f ON true
LEFT JOIN LATERAL (
  SELECT bool_or(e.payload ->> 'livemode' = 'false') AS any_test FROM stripe_webhook_events e WHERE e.order_id = o.order_id
) m ON true;

-- 2) Leads: one row per email address, at its first arrival, whichever form it used.
CREATE OR REPLACE VIEW report_leads AS
WITH entries AS (
  SELECT lower(trim(email)) AS lead_key, created_at AS first_seen, 'filing'::text AS form, 'llc'::text AS service_class,
         COALESCE(first_destination, 'unclassified') AS destination, utm_source, utm_medium, utm_campaign, landing_path,
         (is_test OR COALESCE(current_stage, '') LIKE 'qa%') AS is_test
  FROM filing_sessions WHERE NULLIF(trim(email), '') IS NOT NULL
  UNION ALL
  SELECT lower(trim(email)), signed_up_at, 'scorecard', 'llc', 'unclassified', utm_source, utm_medium, utm_campaign, NULL, is_test
  FROM scorecard_subscribers
), firsts AS (
  SELECT DISTINCT ON (lead_key) * FROM entries ORDER BY lead_key, first_seen
)
SELECT f.*, q.qualified_at
FROM firsts f
LEFT JOIN LATERAL (
  -- Qualified: finished the interview and chose a package, which is when an order is made.
  SELECT min(o.created_at) AS qualified_at
  FROM filing_sessions fs JOIN orders o USING (filing_session_id)
  WHERE lower(trim(fs.email)) = f.lead_key AND fs.current_stage = 'complete'
) q ON true;

-- 3) Figures from outside this service. Empty until each source is connected; reports
--    then say "not connected", never zero.
CREATE TABLE IF NOT EXISTS ad_performance_daily (
  day          date NOT NULL,
  dimension    text NOT NULL CHECK (dimension IN ('campaign', 'ad_group', 'ad', 'search_term', 'country', 'audience')),
  campaign     text NOT NULL,
  -- The ad group, ad, search term, country or audience. Same as campaign on campaign rows.
  name         text NOT NULL,
  impressions  bigint NOT NULL DEFAULT 0 CHECK (impressions >= 0),
  clicks       bigint NOT NULL DEFAULT 0 CHECK (clicks >= 0),
  cost_cents   bigint NOT NULL DEFAULT 0 CHECK (cost_cents >= 0),
  conversions  numeric(12, 2) NOT NULL DEFAULT 0,
  loaded_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (day, dimension, campaign, name)
);

CREATE TABLE IF NOT EXISTS site_analytics_daily (
  day                 date NOT NULL,
  -- '' is the whole site; Google's site totals are not the sum of its pages.
  page_path           text NOT NULL DEFAULT '',
  destination_class   text NOT NULL DEFAULT 'all' CHECK (destination_class IN ('all', 'cold', 'warm', 'unclassified')),
  sessions            bigint NOT NULL DEFAULT 0 CHECK (sessions >= 0),
  engaged_sessions    bigint NOT NULL DEFAULT 0 CHECK (engaged_sessions >= 0 AND engaged_sessions <= sessions),
  users               bigint NOT NULL DEFAULT 0 CHECK (users >= 0),
  page_views          bigint NOT NULL DEFAULT 0 CHECK (page_views >= 0),
  engagement_seconds  bigint NOT NULL DEFAULT 0 CHECK (engagement_seconds >= 0),
  loaded_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (day, page_path, destination_class)
);

-- 4) One register for opportunities and tests.
CREATE TABLE IF NOT EXISTS marketing_experiments (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  found_on         date NOT NULL DEFAULT CURRENT_DATE,
  found_by         text NOT NULL,
  service_class    text NOT NULL DEFAULT 'llc' CHECK (service_class IN ('llc', 'series_llc')),
  destination      text CHECK (destination IN ('cold', 'warm')),
  funnel_stage     text NOT NULL CHECK (funnel_stage IN ('awareness', 'interest', 'consideration', 'intent', 'purchase', 'onboarding')),
  problem          text NOT NULL,
  evidence         text NOT NULL,
  business_impact  text,
  baseline         text,
  hypothesis       text,
  proposed_change  text,
  test_method      text,
  approval         text NOT NULL DEFAULT 'pending' CHECK (approval IN ('pending', 'approved', 'rejected')),
  owner            text,
  starts_on        date,
  ends_on          date,
  sample_needed    integer,
  result           text,
  decision         text CHECK (decision IN ('keep', 'modify', 'kill')),
  documentation    text,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  -- A test runs only after approval, and a decision needs a result.
  CHECK (starts_on IS NULL OR approval = 'approved'),
  CHECK (decision IS NULL OR result IS NOT NULL)
);

ALTER TABLE ad_performance_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE site_analytics_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_experiments ENABLE ROW LEVEL SECURITY;
-- The views hold email-based keys: readable by this service only, never through the public data API.
ALTER VIEW report_orders SET (security_invoker = true);
ALTER VIEW report_leads SET (security_invoker = true);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON report_orders, report_leads, ad_performance_daily, site_analytics_daily, marketing_experiments FROM anon, authenticated;
  END IF;
END $$;
