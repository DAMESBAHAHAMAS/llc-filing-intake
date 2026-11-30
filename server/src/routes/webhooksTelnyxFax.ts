import express, { Router, type Express } from "express";
import { pool } from "../db/pool.js";
import { sendOpsAlert } from "../ops/alerts.js";
import { isMissingFaxTables, logFax, parseFaxEvent, recordWebhookEvent, runFollowUp, type EinFaxDeps } from "../ein/einFaxInbound.js";
import { telnyxFaxConfig, type TelnyxFaxConfig } from "../telnyx/config.js";
import { createTelnyxFaxApi, downloadFaxPdf } from "../telnyx/faxApi.js";
import { TelnyxSignatureError, verifyTelnyxSignature } from "../telnyx/signature.js";

/** The real dependencies: the shared pool, global fetch, sendOpsAlert. */
export function defaultEinFaxDeps(config: TelnyxFaxConfig): EinFaxDeps {
  return {
    db: pool,
    api: createTelnyxFaxApi({ apiKey: config.apiKey }),
    download: (url) => downloadFaxPdf(url),
    alert: sendOpsAlert,
    now: () => new Date(),
  };
}

/** The URL set on the Telnyx Fax Application: no /api prefix. */
export const TELNYX_FAX_WEBHOOK_PATH = "/webhooks/telnyx-fax";
/** At most one "event not recorded" alert per this window, per process. */
export const RECORD_FAILURE_ALERT_WINDOW_MS = 15 * 60_000;

type RouterDeps = {
  config?: TelnyxFaxConfig;
  fax?: EinFaxDeps;
  schedule?: (task: () => Promise<void>) => void;
  nowMs?: () => number;
};

/**
 * Mounts the webhook the one way it works: express.raw() on this path only, then
 * the router. index.ts calls this after corsMiddleware and BEFORE the global
 * express.json() (the signature covers the raw bytes; a parsed body fails every
 * check). The tests mount it through this same function.
 */
export function mountTelnyxFaxWebhook(app: Express, deps: RouterDeps = {}): void {
  app.use(TELNYX_FAX_WEBHOOK_PATH, express.raw({ type: () => true, limit: "256kb" }));
  app.use(createTelnyxFaxWebhookRouter(deps));
}

/** Runs a task after the response is sent. Errors are logged by runFollowUp itself. */
function afterResponse(task: () => Promise<void>): void {
  setImmediate(() => {
    task().catch(() => console.error("[telnyx fax] background task failed"));
  });
}

/**
 * POST /webhooks/telnyx-fax (A6Y2-T195): Telnyx Programmable Fax webhooks for
 * the EIN fax line. No /api prefix: this is the URL set on the "DK EIN Fax"
 * Fax Application. Mounted in index.ts with express.raw() on this path only,
 * before express.json(), because the signature covers the raw bytes.
 *
 *   503  the webhook is not configured (TELNYX_PUBLIC_KEY, TELNYX_FAX_CONNECTION_ID
 *        or TELNYX_FAX_FROM_NUMBER missing or unreadable): nothing is processed
 *   401  signature missing, malformed, wrong, or timestamp more than 5 min off
 *   400  signed but not a readable event
 *   200  processed, a repeat of an event already seen, or a "foreign" event
 *        (another connection or another number), which is ignored
 *   500  the database write failed: Telnyx retries. Damian is alerted (at most
 *        once per 15 minutes), since a fax not recorded has no sweeper behind it
 *        (e.g. migration 0044 not applied yet).
 *
 * The download, storage, alert and Telnyx delete run after the 200. Nothing links
 * a fax to an order: that needs Damian's approval (operator link route).
 */
export function createTelnyxFaxWebhookRouter(deps: RouterDeps = {}): Router {
  const config = deps.config ?? telnyxFaxConfig();
  const fax = deps.fax ?? defaultEinFaxDeps(config);
  const schedule = deps.schedule ?? afterResponse;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const router = Router();
  let lastRecordAlertMs: number | null = null;

  router.post(TELNYX_FAX_WEBHOOK_PATH, async (req, res) => {
    if (!config.publicKey || config.issues.length > 0) {
      res.status(503).json({ error: "fax webhook not configured" });
      return;
    }
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    try {
      verifyTelnyxSignature(raw, req.header("telnyx-signature-ed25519"), req.header("telnyx-timestamp"), config.publicKey, nowMs());
    } catch (err) {
      console.error("[telnyx fax] request refused:", err instanceof TelnyxSignatureError ? err.message : "signature check failed");
      res.status(401).json({ error: "invalid signature" });
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      res.status(400).json({ error: "invalid JSON" });
      return;
    }
    const ev = parseFaxEvent(body);
    if (!ev) {
      res.status(400).json({ error: "invalid event" });
      return;
    }

    // Our Fax Application and our number only. Anything else is acknowledged so
    // Telnyx stops retrying, and nothing is stored.
    if (ev.connectionId !== config.connectionId || ev.to !== config.faxNumber) {
      logFax({ event_type: ev.eventType, fax_id: ev.faxId ?? undefined, status: "foreign event" });
      res.status(200).json({ received: true, ignored: "foreign_event" });
      return;
    }

    let recorded;
    try {
      recorded = await recordWebhookEvent(fax, ev);
    } catch (err) {
      const code = (err as { code?: unknown })?.code;
      const errCode = typeof code === "string" && /^[A-Z0-9_]{1,10}$/i.test(code) ? `db:${code}` : "error";
      logFax({ event_type: ev.eventType, fax_id: ev.faxId ?? undefined, status: "not recorded", error: errCode }, "error");
      res.status(500).json({ error: "could not record the event" });
      const t = nowMs();
      if (lastRecordAlertMs === null || t - lastRecordAlertMs >= RECORD_FAILURE_ALERT_WINDOW_MS) {
        lastRecordAlertMs = t;
        const missing = isMissingFaxTables(err);
        fax
          .alert(
            "EIN fax webhook: event not recorded",
            [
              `A Telnyx fax webhook (${ev.eventType}${ev.faxId ? `, fax ${ev.faxId}` : ""}) could not be recorded (${errCode}); Telnyx will retry it for a while.`,
              missing ? "Migration 0044 is not applied: apply it, or the EIN fax is lost once Telnyx stops retrying." : "Check the database and the Render logs.",
              `Further failures in the next ${RECORD_FAILURE_ALERT_WINDOW_MS / 60_000} minutes are not alerted. If an EIN fax was expected, check the Telnyx portal.`,
            ].join("\n"),
          )
          .catch(() => undefined);
      }
      return;
    }
    res.status(200).json(recorded.duplicate ? { received: true, duplicate: true } : { received: true });
    const followUp = recorded.followUp;
    if (followUp) schedule(() => runFollowUp(fax, followUp));
  });

  return router;
}
