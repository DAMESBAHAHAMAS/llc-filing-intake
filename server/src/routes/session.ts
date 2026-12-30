import { randomUUID } from "node:crypto";
import { Router } from "express";
import { pool } from "../db/pool.js";
import { describeError } from "../db/describeError.js";
import { stampEsignature } from "../filing/esignature.js";
import { clientKey } from "../middleware/rateLimit.js";
import { readAttribution, saveAttribution } from "../marketing/attribution.js";
import { alertNewLead } from "../marketing/newLeadAlert.js";

export const sessionRouter = Router();

/**
 * Server-defined whitelist of session fields a client may set. Never
 * derived from request body keys — values are parameterized, but which
 * *columns* can be touched is fixed here, not client-controlled.
 *
 * GATE 2 P0 SECURITY FIX (2026-09-09, see DECISIONS.md): payment_status,
 * crm_lead_id, crm_deal_id, crm_sync_status, crm_last_synced_at,
 * pdf_generated_at, and pdf_storage_ref were REMOVED from this list.
 * They are exclusively written by server-side workers (the CRM sync
 * worker, the Stripe webhook handler, the fulfillment worker) via direct
 * SQL, never through this public HTTP endpoint. Before this fix, a
 * client could POST payment_status: "paid" here directly, and the Gate 1
 * sync worker (zoho/client.ts realZohoClient.syncSession) would read
 * exactly that field to decide whether to create a Zoho Deal — i.e. a
 * forged field on this endpoint could create a real Deal with no actual
 * payment. filing_sessions.payment_status already carried a Postgres
 * column COMMENT (migration 0009) claiming this fix already existed; it
 * did not, until now. See the corresponding fix in zoho/client.ts
 * (syncSession no longer creates Deals at all — that is now exclusively
 * the webhook-triggered order_deal path's job, per the frozen CRM
 * sequencing rule: Deal only after a verified Stripe webhook).
 *
 * filing_data (migration 0004) is intentionally back in this list: the
 * canonical structured filing content (Articles I-VI, including
 * registered_agent_path/name/florida_address) has never had anywhere
 * else to be written from — pdf/context.ts and fulfillment/
 * fulfillmentWorker.ts already read it, but nothing wrote it (see
 * DECISIONS.md's schema/migration-drift entry). It is not a payment or
 * CRM-linkage field, so it doesn't carry the P0 fix's forgery risk
 * above — a client lying about its own filing content only affects its
 * own filing, never another customer's payment or CRM record.
 */
const SESSION_FIELDS = [
  "email",
  "phone",
  "full_name",
  "country",
  "entity_name_primary",
  "entity_name_backup",
  "name_check_results",
  "order_total_cents",
  "payment_ref",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "abandoned_at",
  "filing_data",
] as const;

type SessionField = (typeof SESSION_FIELDS)[number];
type SessionPatch = Partial<Record<SessionField, unknown>>;

function extractPatch(body: Record<string, unknown>): SessionPatch {
  const patch: SessionPatch = {};
  for (const field of SESSION_FIELDS) {
    if (body[field] !== undefined) {
      patch[field] = body[field];
    }
  }
  return patch;
}

/**
 * POST /api/session/stage
 *
 * Mints filing_session_id server-side on first call (no id in the
 * request, or an id the DB doesn't recognize), upserts filing_sessions,
 * and — only when the stage actually changes — appends a filing_events
 * row and enqueues a crm_sync_queue job in the SAME transaction as the
 * session write. Idempotent on (filing_session_id, stage): calling this
 * twice in a row with the same session + stage does not create a second
 * event or a second queue job, though the session's other fields are
 * still upserted with whatever was sent (safe either way — upserting
 * identical values twice is a no-op in effect).
 *
 * A sync job is only enqueued once an email exists (either already on
 * the session or provided in this call) — there is no Zoho entity to
 * sync to before that. The worker decides Lead vs. Deal from
 * payload_snapshot (e.g. a paid payment_status means "convert to
 * Deal"), so this endpoint only needs one generic sync_type.
 */
sessionRouter.post("/api/session/stage", async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const stage = typeof body.stage === "string" ? body.stage.trim() : "";

  if (!stage) {
    res.status(400).json({ error: "stage is required" });
    return;
  }

  const requestedId = typeof body.filing_session_id === "string" ? body.filing_session_id : null;
  const patch = extractPatch(body);
  if (patch.filing_data !== undefined) {
    // T144 D9: server receipt time, IP and user agent on the e-signature record.
    patch.filing_data = stampEsignature(patch.filing_data, {
      now: new Date(),
      // Render's proxies hide the client; clientKey reads True-Client-IP.
      ip: ((ip) => (ip === "unknown" ? null : ip))(clientKey(req)),
      userAgent: req.get("user-agent"),
    });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Determine the session id and its CURRENT stage (before this
    // write) — the idempotency check compares against this value.
    let sessionId = requestedId;
    let previousStage: string | null = null;
    let sessionExists = false;
    let hadEmail = false;

    if (sessionId) {
      const existing = await client.query<{ current_stage: string | null; email: string | null }>(
        "SELECT current_stage, email FROM filing_sessions WHERE filing_session_id = $1 FOR UPDATE",
        [sessionId]
      );
      if (existing.rowCount) {
        sessionExists = true;
        previousStage = existing.rows[0].current_stage;
        hadEmail = Boolean(existing.rows[0].email);
      }
    }

    if (!sessionId || !sessionExists) {
      sessionId = sessionId ?? randomUUID();
    }

    // Build a dynamic but safe SET list — only columns in SESSION_FIELDS,
    // only ones actually present in this request, values parameterized.
    const patchKeys = Object.keys(patch) as SessionField[];
    const setClauses = patchKeys.map((key, i) => `${key} = $${i + 3}`);
    const setValues = patchKeys.map((key) => patch[key]);

    if (sessionExists) {
      const sql = `
        UPDATE filing_sessions
        SET current_stage = $2${setClauses.length ? ", " + setClauses.join(", ") : ""}
        WHERE filing_session_id = $1
      `;
      await client.query(sql, [sessionId, stage, ...setValues]);
    } else {
      const insertCols = ["filing_session_id", "current_stage", ...patchKeys];
      const insertPlaceholders = insertCols.map((_, i) => `$${i + 1}`);
      const sql = `
        INSERT INTO filing_sessions (${insertCols.join(", ")})
        VALUES (${insertPlaceholders.join(", ")})
      `;
      await client.query(sql, [sessionId, stage, ...setValues]);
    }

    // crm_deal_id: deliberately NOT in SESSION_FIELDS above — it carries
    // the same class of forgery risk the P0 fix removed payment_status
    // for (a client could otherwise point this session at an unrelated
    // real Zoho Deal it doesn't own, and the webhook would later PUT a
    // stage change onto that Deal — see zoho/client.ts's
    // updateDealStage). Mitigated here with a narrower, purpose-built
    // path: COALESCE means this can only ever be set ONCE per session —
    // a value already on the row is never overwritten, so even a client
    // that races this call can't hijack an id set by an earlier, honest
    // call (e.g. from the Cloudflare Worker's real intake-time Deal
    // creation). This does not verify the id is real or belongs to this
    // session's Contact — that would need a Zoho round-trip this
    // request-path doesn't make; a forged-but-plausible id still reaches
    // updateDealStage, which fails harmlessly against Zoho if the id
    // doesn't exist. Logged as a known residual gap, not fixed here.
    if (typeof body.crm_deal_id === "string" && body.crm_deal_id.trim()) {
      await client.query(
        `UPDATE filing_sessions SET crm_deal_id = COALESCE(crm_deal_id, $2) WHERE filing_session_id = $1`,
        [sessionId, body.crm_deal_id.trim()]
      );
    }

    const stageChanged = previousStage !== stage;
    let eventId: number | null = null;
    let queueId: number | null = null;

    if (stageChanged) {
      const eventResult = await client.query<{ id: string }>(
        `INSERT INTO filing_events (filing_session_id, event_type, payload)
         VALUES ($1, $2, $3)
         RETURNING id`,
        // The visit source is cleaned and kept on the filing (marketing/attribution.ts), not in the event log.
        [sessionId, stage, JSON.stringify({ ...body, attribution: undefined })]
      );
      eventId = Number(eventResult.rows[0].id);

      // Effective email after this write: whatever was just patched, or
      // whatever was already on the row.
      const effectiveEmail =
        (patch.email as string | undefined) ??
        (sessionExists
          ? (await client.query<{ email: string | null }>(
              "SELECT email FROM filing_sessions WHERE filing_session_id = $1",
              [sessionId]
            )).rows[0]?.email
          : null);

      if (effectiveEmail) {
        const snapshot = await client.query(
          "SELECT * FROM filing_sessions WHERE filing_session_id = $1",
          [sessionId]
        );
        const queueResult = await client.query<{ id: string }>(
          `INSERT INTO crm_sync_queue (filing_session_id, sync_type, payload_snapshot)
           VALUES ($1, $2, $3)
           RETURNING id`,
          [sessionId, "session_sync", JSON.stringify(snapshot.rows[0])]
        );
        queueId = Number(queueResult.rows[0].id);
      }
    }

    await client.query("COMMIT");

    // After the filing is safely saved: where it came from, and a note to a
    // person when an email address appears for the first time. Neither is
    // awaited, and neither can fail this request.
    const savedId = sessionId;
    void saveAttribution(pool, savedId, body.attribution);
    if (!hadEmail && typeof patch.email === "string" && patch.email.trim()) {
      const source = readAttribution(body.attribution);
      alertNewLead({
        filingSessionId: savedId,
        fullName: typeof patch.full_name === "string" ? patch.full_name : null,
        email: patch.email.trim(),
        companyName: typeof patch.entity_name_primary === "string" ? patch.entity_name_primary : null,
        source: typeof patch.utm_source === "string" ? patch.utm_source : null,
        campaign: typeof patch.utm_campaign === "string" ? patch.utm_campaign : null,
        destination: source?.first_destination,
        isTest: source?.is_test,
      }).catch((err) => console.error("[new lead alert] failed:", describeError(err)));
    }

    res.status(200).json({
      filing_session_id: sessionId,
      current_stage: stage,
      stage_changed: stageChanged,
      event_id: eventId,
      queued_sync_id: queueId,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(500).json({ error: "session stage write failed", detail: describeError(err) });
  } finally {
    client.release();
  }
});
