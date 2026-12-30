import type { Pool } from "pg";
import { destinationOrNull, domainOrNull, pathOrNull, tagOrNull, uuidOrNull } from "./clean.js";

/**
 * Visitor events from the website. Only steps the browser alone can see are
 * accepted here. Orders, holds, payments and refunds are never accepted from a
 * browser: reports read those from the orders table and Stripe's signed notices.
 */
export const BROWSER_EVENTS = [
  "landing_page_view",
  "service_details_viewed",
  "name_search_started",
  "name_search_completed",
  "pricing_viewed",
  "filing_started",
  "filing_step_completed",
  "cta_clicked",
  "booking_opened",
] as const;

export const MAX_EVENTS_PER_CALL = 20;
/** A browser clock may be wrong; an event claimed outside this window gets the server's time. */
const CLOCK_TOLERANCE_MS = 10 * 60_000;

export interface MarketingEvent {
  event_id: string;
  event_name: string;
  occurred_at: Date;
  visitor_id: string | null;
  visit_id: string | null;
  destination_class: string;
  service_class: string;
  page_path: string | null;
  referrer_domain: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_content: string | null;
  utm_term: string | null;
  detail: string | null;
  consent_analytics: boolean;
  is_test: boolean;
}

export function readEvent(raw: unknown, now: Date): MarketingEvent | null {
  if (typeof raw !== "object" || raw === null) return null;
  const b = raw as Record<string, unknown>;
  const id = uuidOrNull(b.event_id);
  if (!id || !(BROWSER_EVENTS as readonly unknown[]).includes(b.event_name)) return null;
  const consent = b.consent_analytics === true;
  const claimed = typeof b.occurred_at === "string" ? Date.parse(b.occurred_at) : NaN;
  const at = Number.isFinite(claimed) && Math.abs(claimed - now.getTime()) <= CLOCK_TOLERANCE_MS ? new Date(claimed) : now;
  return {
    event_id: id,
    event_name: b.event_name as string,
    occurred_at: at,
    // No yes to analytics: count the step, not the browser.
    visitor_id: consent ? uuidOrNull(b.visitor_id) : null,
    visit_id: consent ? uuidOrNull(b.visit_id) : null,
    destination_class: destinationOrNull(b.destination_class) ?? "unclassified",
    service_class: b.service_class === "series_llc" ? "series_llc" : "llc",
    page_path: pathOrNull(b.page_path),
    referrer_domain: domainOrNull(b.referrer_domain),
    utm_source: tagOrNull(b.utm_source),
    utm_medium: tagOrNull(b.utm_medium),
    utm_campaign: tagOrNull(b.utm_campaign),
    utm_content: tagOrNull(b.utm_content),
    utm_term: tagOrNull(b.utm_term),
    detail: typeof b.detail === "string" && /^[a-z0-9_-]{1,60}$/.test(b.detail) ? b.detail : null,
    consent_analytics: consent,
    is_test: b.is_test === true,
  };
}

const COLUMNS = [
  "event_id", "event_name", "occurred_at", "visitor_id", "visit_id", "destination_class", "service_class", "page_path",
  "referrer_domain", "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "detail", "consent_analytics", "is_test",
] as const;

/** Saves the events. The same event_id twice is stored once. Returns how many were new. */
export async function saveEvents(pool: Pick<Pool, "query">, events: MarketingEvent[]): Promise<number> {
  if (events.length === 0) return 0;
  const values: unknown[] = [];
  const tuples = events.map((e) => `(${COLUMNS.map((c) => `$${values.push(e[c])}`).join(", ")})`);
  const res = await pool.query(
    `INSERT INTO marketing_events (${COLUMNS.join(", ")}) VALUES ${tuples.join(", ")} ON CONFLICT (event_id) DO NOTHING`,
    values
  );
  return res.rowCount ?? 0;
}
