-- 0046 — Marketing tracking: where a filing came from, and what visitors do on the way.
--
-- Additive only. Nothing here touches orders, payments, offers or the CRM queue.
-- 0044 and 0045 are reserved by open branches.

-- 1) The source of a filing, saved once and never overwritten (marketing/attribution.ts).
ALTER TABLE filing_sessions ADD COLUMN IF NOT EXISTS utm_content text;
ALTER TABLE filing_sessions ADD COLUMN IF NOT EXISTS utm_term text;
-- Google's ad click reference. Saved only when the visitor agreed to advertising.
ALTER TABLE filing_sessions ADD COLUMN IF NOT EXISTS click_id text;
ALTER TABLE filing_sessions ADD COLUMN IF NOT EXISTS click_id_type text
  CONSTRAINT filing_sessions_click_id_type_check CHECK (click_id_type IS NULL OR click_id_type IN ('gclid', 'gbraid', 'wbraid'));
ALTER TABLE filing_sessions ADD COLUMN IF NOT EXISTS landing_path text;
ALTER TABLE filing_sessions ADD COLUMN IF NOT EXISTS referrer_domain text;
ALTER TABLE filing_sessions ADD COLUMN IF NOT EXISTS first_destination text
  CONSTRAINT filing_sessions_first_destination_check CHECK (first_destination IS NULL OR first_destination IN ('cold', 'warm', 'unclassified'));
ALTER TABLE filing_sessions ADD COLUMN IF NOT EXISTS visitor_id uuid;
ALTER TABLE filing_sessions ADD COLUMN IF NOT EXISTS consent_analytics boolean;
ALTER TABLE filing_sessions ADD COLUMN IF NOT EXISTS consent_ads boolean;
ALTER TABLE filing_sessions ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN filing_sessions.first_destination IS
  'cold, warm or unclassified: the label of the first arrival, from the campaign link or page address. Never a guess about the person, and never changed later.';

-- 2) What visitors do before a filing exists. No name, email, phone, company name,
--    IP address or browser signature is ever written here.
CREATE TABLE IF NOT EXISTS marketing_events (
  event_id           uuid PRIMARY KEY,
  event_name         text NOT NULL CHECK (event_name IN (
                       'landing_page_view', 'service_details_viewed', 'name_search_started', 'name_search_completed',
                       'pricing_viewed', 'filing_started', 'filing_step_completed', 'cta_clicked', 'booking_opened')),
  occurred_at        timestamptz NOT NULL DEFAULT now(),
  -- NULL when the visitor hasn't agreed to analytics: the event is counted, the browser isn't.
  visitor_id         uuid,
  visit_id           uuid,
  destination_class  text NOT NULL DEFAULT 'unclassified' CHECK (destination_class IN ('cold', 'warm', 'unclassified')),
  service_class      text NOT NULL DEFAULT 'llc' CHECK (service_class IN ('llc', 'series_llc')),
  page_path          text,
  referrer_domain    text,
  utm_source         text,
  utm_medium         text,
  utm_campaign       text,
  utm_content        text,
  utm_term           text,
  -- One short value: which button, or which filing step. Never free text from a visitor.
  detail             text,
  consent_analytics  boolean NOT NULL DEFAULT false,
  is_test            boolean NOT NULL DEFAULT false
);

CREATE INDEX IF NOT EXISTS idx_marketing_events_time ON marketing_events (occurred_at, event_name);
CREATE INDEX IF NOT EXISTS idx_marketing_events_visitor ON marketing_events (visitor_id, occurred_at) WHERE visitor_id IS NOT NULL;

ALTER TABLE marketing_events ENABLE ROW LEVEL SECURITY;
