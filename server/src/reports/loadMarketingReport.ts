import type { Pool } from "pg";
import { buildMarketingReport, type AdRow, type EventCount, type Filters, type LeadRow, type OrderRow, type Period, type ReportInput, type SiteRow, type VisitorRow } from "./marketingReport.js";

/** Days are New York days, the owner's own. */
const ZONE = "America/New_York";
const day = (column: string) => `to_char(${column} AT TIME ZONE '${ZONE}', 'YYYY-MM-DD')`;
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export function previousPeriod(p: Period): Period {
  const days = Math.round((Date.parse(p.to) - Date.parse(p.from)) / 86_400_000) + 1;
  return { from: addDays(p.from, -days), to: addDays(p.from, -1) };
}

const ORDERS = `
  SELECT order_id, filing_session_id, customer_key, ${day("created_at")} AS created_day, product, service_class, destination,
         utm_source, utm_campaign, landing_path, checkout_status, payment_status, total_cents, ${day("held_at")} AS held_day,
         ${day("collected_at")} AS collected_day, collected_cents::float8, stripe_received_cents::float8,
         ${day("released_at")} AS released_day, ${day("refunded_at")} AS refunded_day, refunded_cents::float8, ${day("failed_at")} AS failed_day,
         fulfillment_status, ${day("sunbiz_submitted_at")} AS submitted_day, ${day("proof_of_filing_at")} AS filed_day,
         ${day("fulfillment_completed_at")} AS completed_day,
         extract(epoch FROM proof_of_filing_at - COALESCE(held_at, collected_at))::float8 / 3600 AS hours_to_filed,
         CASE WHEN proof_of_filing_at IS NULL THEN extract(epoch FROM now() - COALESCE(held_at, collected_at))::float8 / 3600 END AS hours_open,
         COALESCE(intake_complete, false) AS intake_complete
  FROM report_orders WHERE NOT is_test AND currency = 'usd'`;

const LEADS = `
  SELECT form, ${day("first_seen")} AS first_day, ${day("qualified_at")} AS qualified_day, service_class, destination, utm_source, utm_campaign
  FROM report_leads WHERE NOT is_test`;

// Browser steps, plus the finished interviews the filing record itself proves.
const EVENTS = `
  SELECT day, event_name, destination, service_class, utm_campaign, page_path, detail, sum(events)::int AS events, sum(identified)::int AS identified
  FROM (
    SELECT ${day("occurred_at")} AS day, event_name, destination_class AS destination, service_class, utm_campaign, page_path, detail,
           1 AS events, (visitor_id IS NOT NULL)::int AS identified
    FROM marketing_events
    WHERE NOT is_test AND occurred_at >= ($1::date::timestamp AT TIME ZONE '${ZONE}') AND occurred_at < (($2::date + 1)::timestamp AT TIME ZONE '${ZONE}')
    UNION ALL
    SELECT ${day("created_at")}, 'filing_completed', COALESCE(first_destination, 'unclassified'), 'llc', utm_campaign, NULL, NULL, 1, (visitor_id IS NOT NULL)::int
    FROM filing_sessions
    WHERE current_stage = 'complete' AND NOT is_test AND created_at >= ($1::date::timestamp AT TIME ZONE '${ZONE}') AND created_at < (($2::date + 1)::timestamp AT TIME ZONE '${ZONE}')
  ) e GROUP BY 1, 2, 3, 4, 5, 6, 7`;

// First time each visitor reached each stage. Only visitors who agreed to analytics have an ID.
const VISITORS = `
  WITH v AS (
    SELECT visitor_id, min(occurred_at) AS first_at,
           (array_agg(destination_class ORDER BY occurred_at))[1] AS destination,
           (array_agg(service_class ORDER BY occurred_at))[1] AS service_class,
           (array_agg(utm_campaign ORDER BY occurred_at))[1] AS utm_campaign,
           min(occurred_at) FILTER (WHERE event_name IN ('service_details_viewed', 'name_search_started', 'name_search_completed', 'booking_opened')) AS interest,
           min(occurred_at) FILTER (WHERE event_name = 'pricing_viewed') AS consideration,
           min(occurred_at) FILTER (WHERE event_name IN ('filing_started', 'filing_step_completed')) AS intent
    FROM marketing_events WHERE visitor_id IS NOT NULL AND NOT is_test GROUP BY visitor_id
    HAVING min(occurred_at) >= ($1::date::timestamp AT TIME ZONE '${ZONE}') AND min(occurred_at) < (($2::date + 1)::timestamp AT TIME ZONE '${ZONE}')
  )
  SELECT ${day("v.first_at")} AS first_day, v.destination, v.service_class, v.utm_campaign, v.first_at, v.interest, v.consideration,
         LEAST(v.intent, f.filed) AS intent, o.collected, o.onboarding
  FROM v
  LEFT JOIN LATERAL (SELECT min(created_at) AS filed FROM filing_sessions fs WHERE fs.visitor_id = v.visitor_id) f ON true
  LEFT JOIN LATERAL (
    SELECT min(collected_at) AS collected, min(COALESCE(sunbiz_submitted_at, proof_of_filing_at)) FILTER (WHERE collected_at IS NOT NULL) AS onboarding
    FROM report_orders ro WHERE ro.visitor_id = v.visitor_id AND NOT ro.is_test
  ) o ON true`;

const EXPERIMENTS = `
  SELECT id, to_char(found_on, 'YYYY-MM-DD') AS found_on, found_by, service_class, destination, funnel_stage, problem, evidence, business_impact, baseline,
         hypothesis, proposed_change, test_method, approval, owner, to_char(starts_on, 'YYYY-MM-DD') AS starts_on, to_char(ends_on, 'YYYY-MM-DD') AS ends_on,
         sample_needed, result, decision
  FROM marketing_experiments ORDER BY (decision IS NOT NULL), id DESC LIMIT 100`;

export async function loadMarketingReport(pool: Pick<Pool, "query">, period: Period, filters: Filters) {
  const previous = previousPeriod(period);
  const range = [previous.from, period.to];
  const [orders, leads, events, visitors, ads, site, loaded, experiments] = await Promise.all([
    pool.query(ORDERS),
    pool.query(LEADS),
    pool.query(EVENTS, range),
    pool.query(VISITORS, [period.from, period.to]),
    pool.query(`SELECT to_char(day, 'YYYY-MM-DD') AS day, dimension, campaign, name, impressions::float8, clicks::float8, cost_cents::float8, conversions::float8
                FROM ad_performance_daily WHERE day BETWEEN $1::date AND $2::date`, range),
    pool.query(`SELECT to_char(day, 'YYYY-MM-DD') AS day, page_path, destination_class, sessions::float8, engaged_sessions::float8, users::float8, page_views::float8, engagement_seconds::float8
                FROM site_analytics_daily WHERE day BETWEEN $1::date AND $2::date`, range),
    pool.query(`SELECT (SELECT max(loaded_at) FROM ad_performance_daily) AS ads, (SELECT max(loaded_at) FROM site_analytics_daily) AS site,
                       (SELECT max(occurred_at) FROM marketing_events WHERE NOT is_test) AS events, (SELECT max(received_at) FROM stripe_webhook_events WHERE payload ->> 'livemode' = 'true') AS stripe`),
    pool.query(EXPERIMENTS),
  ]);
  const at = loaded.rows[0] as { ads: Date | null; site: Date | null; events: Date | null; stripe: Date | null };
  const input: ReportInput = {
    period, previous, filters,
    orders: orders.rows as OrderRow[],
    leads: leads.rows as LeadRow[],
    events: events.rows as EventCount[],
    visitors: visitors.rows.map((v): VisitorRow => ({
      first_day: v.first_day, destination: v.destination, service_class: v.service_class, utm_campaign: v.utm_campaign,
      at: [v.first_at, v.interest, v.consideration, v.intent, v.collected, v.onboarding].map((t: Date | null) => (t ? t.getTime() : null)),
    })),
    ads: at.ads ? (ads.rows as AdRow[]) : null,
    site: at.site ? (site.rows as SiteRow[]) : null,
    experiments: experiments.rows,
  };
  const source = (name: string, updated: Date | null, connected: boolean, supplies: string) => ({ name, connected, updated_at: updated?.toISOString() ?? null, supplies });
  return {
    period, previous_period: previous, filters, time_zone: ZONE, generated_at: new Date().toISOString(),
    sources: [
      source("Filing database", new Date(), true, "Leads, orders and fulfillment"),
      source("Stripe payment notices", at.stripe, at.stripe !== null, "Money held, collected and refunded"),
      source("Website steps", at.events, at.events !== null, "Ad page views, name searches, pricing views and interview steps"),
      source("Google Ads", at.ads, at.ads !== null, "Spend, impressions and clicks"),
      source("Google Analytics", at.site, at.site !== null, "Sessions, engagement and bounce rate"),
      source("Zoho CRM", null, false, "Deal stages, Closed Won and Closed Lost"),
      source("Zoho Desk", null, false, "Customer support activity"),
    ],
    ...buildMarketingReport(input),
  };
}
