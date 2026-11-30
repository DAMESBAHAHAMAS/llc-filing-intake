import type { KeyObject } from "node:crypto";
import { parseTelnyxPublicKey, TelnyxSignatureError } from "./signature.js";

/**
 * Settings for the inbound EIN fax webhook (A6Y2-T195). Read once at startup;
 * set in Render, never in code:
 *   TELNYX_PUBLIC_KEY         verifies webhook signatures (required)
 *   TELNYX_FAX_CONNECTION_ID  the Fax Application id ("DK EIN Fax"); not a secret (required)
 *   TELNYX_FAX_FROM_NUMBER    our fax number in E.164, e.g. +19542506689 (required)
 *   TELNYX_API_KEY            refreshes expired links and deletes faxes at Telnyx (secret, optional)
 *
 * A missing or unreadable required setting does NOT stop the service (it also
 * runs checkout and the Stripe webhook): it is reported at startup and the fax
 * webhook answers every request 503 until it is fixed. Unsigned or unverifiable
 * requests are never accepted.
 */
export interface TelnyxFaxConfig {
  publicKey: KeyObject | null;
  connectionId: string;
  faxNumber: string;
  apiKey: string | undefined;
  /** Problems that make the webhook refuse every request. Never contains a key value. */
  issues: string[];
}

export function telnyxFaxConfig(env: NodeJS.ProcessEnv = process.env): TelnyxFaxConfig {
  const issues: string[] = [];
  let publicKey: KeyObject | null = null;
  try {
    publicKey = parseTelnyxPublicKey(env.TELNYX_PUBLIC_KEY);
  } catch (err) {
    issues.push(err instanceof TelnyxSignatureError ? err.message : "TELNYX_PUBLIC_KEY could not be read");
  }
  const connectionId = (env.TELNYX_FAX_CONNECTION_ID ?? "").trim();
  if (!connectionId) issues.push("TELNYX_FAX_CONNECTION_ID is not set");
  const faxNumber = (env.TELNYX_FAX_FROM_NUMBER ?? "").trim();
  if (!faxNumber) issues.push("TELNYX_FAX_FROM_NUMBER is not set");
  else if (!/^\+[1-9]\d{7,14}$/.test(faxNumber)) issues.push("TELNYX_FAX_FROM_NUMBER is not an E.164 number (e.g. +19542506689)");
  const apiKey = (env.TELNYX_API_KEY ?? "").trim() || undefined;
  return { publicKey, connectionId, faxNumber, apiKey, issues };
}

/** The startup lines for index.ts: an error when the webhook cannot run, a warning without TELNYX_API_KEY. */
export function telnyxFaxStartupMessages(cfg: TelnyxFaxConfig): { error: string | null; warning: string | null } {
  return {
    error:
      cfg.issues.length > 0
        ? `[telnyx fax] STARTUP ERROR: ${cfg.issues.join("; ")}. POST /webhooks/telnyx-fax refuses every request (503) until this is fixed in Render; no unsigned request is accepted.`
        : null,
    warning: cfg.apiKey
      ? null
      : "[telnyx fax] TELNYX_API_KEY is not set: expired fax links cannot be refreshed and received faxes are not deleted at Telnyx.",
  };
}

/**
 * TELNYX_FAX_SWEEP_INTERVAL_MS for index.ts: default 60000; 0 disables the
 * sweeper; anything unreadable falls back to the default (a typo must not turn
 * off the only retry path silently).
 */
export const DEFAULT_TELNYX_FAX_SWEEP_INTERVAL_MS = 60_000;
export function telnyxFaxSweepIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.TELNYX_FAX_SWEEP_INTERVAL_MS ?? "").trim();
  if (!raw) return DEFAULT_TELNYX_FAX_SWEEP_INTERVAL_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_TELNYX_FAX_SWEEP_INTERVAL_MS;
}
