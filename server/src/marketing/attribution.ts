import type { Pool } from "pg";
import { describeError } from "../db/describeError.js";
import { clickIdOrNull, destinationOrNull, domainOrNull, pathOrNull, tagOrNull, uuidOrNull } from "./clean.js";

/**
 * Where a filing came from. Kept apart from routes/session.ts's own write on
 * purpose: this runs after that write has committed, in its own statement, and
 * swallows every failure, so no tracking value, missing column or slow query can
 * lose a customer's filing.
 *
 * First touch wins: a value already on the filing is never replaced.
 */
export interface Attribution {
  utm_content: string | null;
  utm_term: string | null;
  click_id: string | null;
  click_id_type: string | null;
  landing_path: string | null;
  referrer_domain: string | null;
  first_destination: string | null;
  visitor_id: string | null;
  consent_analytics: boolean | null;
  consent_ads: boolean | null;
  is_test: boolean;
}

const CLICK_ID_TYPES = ["gclid", "gbraid", "wbraid"];

export function readAttribution(raw: unknown): Attribution | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const b = raw as Record<string, unknown>;
  const consentAds = typeof b.consent_ads === "boolean" ? b.consent_ads : null;
  const consentAnalytics = typeof b.consent_analytics === "boolean" ? b.consent_analytics : null;
  const type = CLICK_ID_TYPES.includes(b.click_id_type as string) ? (b.click_id_type as string) : null;
  // The server holds the consent line too: no yes to advertising, no click reference.
  const clickId = consentAds === true && type ? clickIdOrNull(b.click_id) : null;
  return {
    utm_content: tagOrNull(b.utm_content),
    utm_term: tagOrNull(b.utm_term),
    click_id: clickId,
    click_id_type: clickId ? type : null,
    landing_path: pathOrNull(b.landing_path),
    referrer_domain: domainOrNull(b.referrer_domain),
    first_destination: destinationOrNull(b.first_destination),
    visitor_id: consentAnalytics === true ? uuidOrNull(b.visitor_id) : null,
    consent_analytics: consentAnalytics,
    consent_ads: consentAds,
    is_test: b.is_test === true,
  };
}

export async function saveAttribution(pool: Pick<Pool, "query">, filingSessionId: string, raw: unknown): Promise<boolean> {
  const a = readAttribution(raw);
  if (!a) return false;
  try {
    await pool.query(
      `UPDATE filing_sessions SET
         utm_content = COALESCE(utm_content, $2), utm_term = COALESCE(utm_term, $3),
         click_id_type = CASE WHEN click_id IS NULL THEN $5 ELSE click_id_type END,
         click_id = COALESCE(click_id, $4),
         landing_path = COALESCE(landing_path, $6), referrer_domain = COALESCE(referrer_domain, $7),
         first_destination = COALESCE(first_destination, $8), visitor_id = COALESCE(visitor_id, $9::uuid),
         consent_analytics = COALESCE($10, consent_analytics), consent_ads = COALESCE($11, consent_ads),
         is_test = is_test OR $12
       WHERE filing_session_id = $1`,
      [filingSessionId, a.utm_content, a.utm_term, a.click_id, a.click_id_type, a.landing_path, a.referrer_domain,
        a.first_destination, a.visitor_id, a.consent_analytics, a.consent_ads, a.is_test]
    );
    return true;
  } catch (err) {
    console.error(`[attribution] not saved for ${filingSessionId}:`, describeError(err));
    return false;
  }
}
