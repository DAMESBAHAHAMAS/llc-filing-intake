/**
 * A6Y2-T195: the IRS EIN fax, received (migration 0044).
 *
 * The webhook route (routes/webhooksTelnyxFax.ts) verifies the Telnyx signature,
 * then calls recordWebhookEvent, which de-duplicates by the Telnyx event id and
 * records the fax's status in one transaction. After the 200 is sent, the route
 * runs the follow-up (runFollowUp): for fax.received, download the PDF, store it
 * in ein_faxes, link it to the order awaiting an EIN when exactly one does, alert
 * Damian, then delete the fax at Telnyx. runEinFaxSweepOnce (index.ts) retries a
 * download that did not finish, always asking Telnyx for a fresh link first, and
 * finishes any follow-up the process did not (next_followup_at): an alert not
 * delivered, a Telnyx delete not done, a fax that never finished arriving. Each
 * step is bounded, and a step that fails never skips the next one.
 *
 * Never logged, alerted or stored in an event row: the PDF, its text, the EIN,
 * the media_url, the from/to numbers, any key. Log lines carry only the event
 * type, fax_id, status, page_count and the match result (logFax). Reading the EIN
 * off the page stays a human check: nothing here opens the PDF.
 */
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { markEinFaxReceived, returnToAwaitingEin } from "./ss4Section.js";
import { TelnyxFaxError, type TelnyxFaxApi } from "../telnyx/faxApi.js";

type Db = Pick<Pool, "query" | "connect">;

export interface EinFaxDeps {
  db: Db;
  /** null when TELNYX_API_KEY is not set: no refresh, no delete. */
  api: TelnyxFaxApi | null;
  /** Downloads a signed media_url (telnyx/faxApi.ts downloadFaxPdf). */
  download: (mediaUrl: string) => Promise<Buffer>;
  /** ops/alerts.ts sendOpsAlert. Never throws. */
  alert: (subject: string, body: string) => Promise<unknown>;
  now: () => Date;
}

export const MAX_DOWNLOAD_ATTEMPTS = 5;
/** While one attempt runs, the sweeper leaves the fax alone this long. */
export const DOWNLOAD_LEASE_MS = 5 * 60_000;
/** Grace before the sweeper takes over from the after-the-200 download or follow-up. */
export const FIRST_ATTEMPT_GRACE_MS = 2 * 60_000;
/** Tries to deliver one alert (sendOpsAlert ok:false or a throw) before giving up. */
export const MAX_ALERT_ATTEMPTS = 5;
/** Tries to delete one fax at Telnyx before giving up (and alerting once). */
export const MAX_DELETE_ATTEMPTS = 5;
/** A fax still "receiving" or "media_processing" this long after its last event is alerted once. */
export const STALLED_AFTER_MS = 15 * 60_000;
const STORED = ["matched", "unmatched", "partial"];
export const EIN_FAX_STATUSES = [
  "receiving",
  "media_processing",
  "pending_download",
  "download_failed",
  "matched",
  "unmatched",
  "partial",
  "failed",
] as const;
export type EinFaxStatus = (typeof EIN_FAX_STATUSES)[number];
/** What the operator list shows by default: everything waiting on a person. */
export const NEEDS_A_PERSON: EinFaxStatus[] = ["unmatched", "partial", "failed", "download_failed"];

const FAX_ID = /^[A-Za-z0-9-]{1,64}$/;
export function isFaxId(v: unknown): v is string {
  return typeof v === "string" && FAX_ID.test(v);
}

// ── logging ──────────────────────────────────────────────────────────────

/**
 * The only fields a fax log line may carry (brief rule 3): event type, fax_id,
 * status, page_count and the order match result. `error` is accepted from
 * callers but is never its own field: its fixed code (a TelnyxFaxError kind,
 * "db:<SQLSTATE>", "no_api_key", "alert" or "error") is folded into the status
 * text, e.g. "download failed (http:403)".
 */
export interface FaxLogFields {
  event_type?: string;
  fax_id?: string;
  status?: string;
  page_count?: number | null;
  match?: string;
  error?: string;
}

export function logFax(f: FaxLogFields, level: "log" | "error" = "log"): void {
  const line: { event_type?: string; fax_id?: string; status?: string; page_count?: number; match?: string } = {};
  if (f.event_type) line.event_type = f.event_type;
  if (f.fax_id) line.fax_id = f.fax_id;
  const status = f.status && f.error ? `${f.status} (${f.error})` : f.status || (f.error ? `error (${f.error})` : "");
  if (status) line.status = status;
  if (typeof f.page_count === "number") line.page_count = f.page_count;
  if (f.match) line.match = f.match;
  console[level]("[telnyx fax]", JSON.stringify(line));
}

function errorCode(err: unknown): string {
  if (err instanceof TelnyxFaxError) return err.code;
  const code = (err as { code?: unknown })?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,10}$/i.test(code) ? `db:${code}` : "error";
}

// ── the event ────────────────────────────────────────────────────────────

export interface FaxEvent {
  eventId: string;
  eventType: string;
  occurredAt: Date | null;
  faxId: string | null;
  connectionId: string | null;
  to: string | null;
  from: string | null;
  pageCount: number | null;
  partialContent: boolean;
  /** Held in memory only, for the first download attempt. Never stored or logged. */
  mediaUrl: string | null;
  failureReason: string | null;
}

function str(v: unknown, max = 128): string | null {
  return typeof v === "string" && v.trim() && v.length <= max ? v.trim() : null;
}

/**
 * Reads the parts of a Telnyx fax webhook this service uses. Fields are optional
 * (the inbound fax events are documented only by example). Returns null when the
 * envelope has no event id or type, or a malformed fax_id.
 */
export function parseFaxEvent(body: unknown): FaxEvent | null {
  const data = (body as { data?: Record<string, unknown> } | null)?.data;
  if (!data || typeof data !== "object") return null;
  const eventId = str(data.id);
  const eventType = str(data.event_type, 64);
  if (!eventId || !eventType) return null;
  const p = (data.payload && typeof data.payload === "object" ? data.payload : {}) as Record<string, unknown>;
  const faxId = p.fax_id === undefined || p.fax_id === null ? null : isFaxId(p.fax_id) ? p.fax_id : undefined;
  if (faxId === undefined) return null;
  const occurred = typeof data.occurred_at === "string" ? new Date(data.occurred_at) : null;
  const pages = typeof p.page_count === "number" && Number.isInteger(p.page_count) && p.page_count >= 0 && p.page_count <= 10_000 ? p.page_count : null;
  const reason = str(p.failure_reason, 64);
  return {
    eventId,
    eventType,
    occurredAt: occurred && !Number.isNaN(occurred.getTime()) ? occurred : null,
    faxId,
    connectionId: p.connection_id === undefined || p.connection_id === null ? null : String(p.connection_id).trim(),
    to: str(p.to, 64),
    from: str(p.from, 64),
    pageCount: pages,
    partialContent: p.partial_content === true,
    mediaUrl: typeof p.media_url === "string" && p.media_url ? p.media_url : null,
    // A reason code only (e.g. "sender_call_dropped"); anything else is stored as "other".
    failureReason: reason ? (/^[a-z0-9_.:-]{1,64}$/i.test(reason) ? reason : "other") : null,
  };
}

export type FollowUp = { kind: "download"; faxId: string; mediaUrl: string | null } | { kind: "follow_up"; faxId: string };

export interface RecordResult {
  duplicate: boolean;
  result: string;
  followUp: FollowUp | null;
}

interface FaxRow {
  fax_id: string;
  status: EinFaxStatus;
  page_count: number | null;
}

/** Locks the fax row, creating it as 'receiving' first if Telnyx's events arrived out of order. */
async function lockOrCreateFax(c: Pick<Pool, "query">, faxId: string, now: Date): Promise<FaxRow> {
  const sel = `SELECT fax_id, status, page_count FROM ein_faxes WHERE fax_id = $1 FOR UPDATE`;
  let r = await c.query(sel, [faxId]);
  if (!r.rows[0]) {
    await c.query(
      `INSERT INTO ein_faxes (fax_id, status, created_at, updated_at) VALUES ($1, 'receiving', $2, $2) ON CONFLICT (fax_id) DO NOTHING`,
      [faxId, now.toISOString()],
    );
    r = await c.query(sel, [faxId]);
  }
  return r.rows[0] as FaxRow;
}

/**
 * De-duplicates by the Telnyx event id and records what the event says, in one
 * transaction (a failure rolls both back, so Telnyx's retry is processed). Call
 * only after the signature and the connection/number checks passed.
 */
export async function recordWebhookEvent(deps: EinFaxDeps, ev: FaxEvent): Promise<RecordResult> {
  const now = deps.now();
  const client = await deps.db.connect();
  try {
    await client.query("BEGIN");
    // The SELECT answers a sequential repeat; ON CONFLICT DO NOTHING answers a
    // concurrent one (the second insert finds the first and returns no row).
    const seen = await client.query(`SELECT event_id FROM telnyx_fax_events WHERE event_id = $1`, [ev.eventId]);
    const inserted = seen.rows.length
      ? { rows: [] }
      : await client.query(
          `INSERT INTO telnyx_fax_events (event_id, event_type, fax_id, occurred_at, received_at)
           VALUES ($1, $2, $3, $4, $5) ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
          [ev.eventId, ev.eventType, ev.faxId, ev.occurredAt?.toISOString() ?? null, now.toISOString()],
        );
    if (inserted.rows.length === 0) {
      await client.query("COMMIT");
      logFax({ event_type: ev.eventType, fax_id: ev.faxId ?? undefined, status: "duplicate event" });
      return { duplicate: true, result: "duplicate", followUp: null };
    }

    let result = "ignored_event_type";
    let followUp: FollowUp | null = null;
    let status: string | undefined;
    const t = now.toISOString();

    if (!ev.faxId) {
      result = "no_fax_id";
    } else if (ev.eventType === "fax.receiving.started" || ev.eventType === "fax.media.processing.started") {
      const fax = await lockOrCreateFax(client, ev.faxId, now);
      // Only ever forward: receiving -> media_processing. A late progress event never
      // moves a received, stored or failed fax back.
      const next = ev.eventType === "fax.media.processing.started" && fax.status === "receiving" ? "media_processing" : fax.status;
      // Still arriving: the sweeper alerts once if nothing more is heard (STALLED_AFTER_MS).
      const arriving = next === "receiving" || next === "media_processing";
      await client.query(
        `UPDATE ein_faxes SET status = $2, page_count = COALESCE($3, page_count), updated_at = $4,
                next_followup_at = CASE WHEN $5::boolean THEN $6::timestamptz ELSE next_followup_at END
          WHERE fax_id = $1`,
        [ev.faxId, next, ev.pageCount, t, arriving, new Date(now.getTime() + STALLED_AFTER_MS).toISOString()],
      );
      result = "recorded";
      status = next;
    } else if (ev.eventType === "fax.received") {
      const fax = await lockOrCreateFax(client, ev.faxId, now);
      if (STORED.includes(fax.status)) {
        result = "already_stored";
        status = fax.status;
      } else {
        // A fresh fax.received after a give-up starts the retries again with its new link.
        const resetAttempts = fax.status === "download_failed";
        await client.query(
          `UPDATE ein_faxes
              SET status = 'pending_download', from_number = $2, to_number = $3, page_count = COALESCE($4, page_count),
                  partial_content = $5, received_at = $6, next_attempt_at = $7, updated_at = $8, next_followup_at = NULL,
                  download_attempts = CASE WHEN $9::boolean THEN 0 ELSE download_attempts END
            WHERE fax_id = $1`,
          [
            ev.faxId,
            ev.from,
            ev.to,
            ev.pageCount,
            ev.partialContent,
            (ev.occurredAt ?? now).toISOString(),
            new Date(now.getTime() + FIRST_ATTEMPT_GRACE_MS).toISOString(),
            t,
            resetAttempts,
          ],
        );
        result = "pending_download";
        status = "pending_download";
        followUp = { kind: "download", faxId: ev.faxId, mediaUrl: ev.mediaUrl };
      }
    } else if (ev.eventType === "fax.failed") {
      const fax = await lockOrCreateFax(client, ev.faxId, now);
      if (STORED.includes(fax.status)) {
        // A PDF is already stored: keep it, note the reason.
        await client.query(`UPDATE ein_faxes SET failure_reason = $2, updated_at = $3 WHERE fax_id = $1`, [ev.faxId, ev.failureReason, t]);
        result = "failed_after_store";
        status = fax.status;
      } else if (fax.status === "pending_download") {
        // Telnyx delivered a PDF link and then (or out of order) a failure. Keep the
        // download going: a PDF that arrives is stored as "partial, check manually"
        // with this reason, never dropped and never matched (storeAndMatch).
        await client.query(`UPDATE ein_faxes SET failure_reason = $2, updated_at = $3 WHERE fax_id = $1`, [ev.faxId, ev.failureReason ?? "other", t]);
        result = "failed_while_downloading";
        status = fax.status;
      } else {
        const newlyFailed = fax.status !== "failed";
        await client.query(
          `UPDATE ein_faxes SET status = 'failed', failure_reason = $2, from_number = COALESCE($3, from_number),
                  to_number = COALESCE($4, to_number), next_attempt_at = NULL, updated_at = $5,
                  alerted_at = CASE WHEN $6::boolean THEN NULL ELSE alerted_at END,
                  alert_attempts = CASE WHEN $6::boolean THEN 0 ELSE alert_attempts END,
                  next_followup_at = CASE WHEN $6::boolean THEN $7::timestamptz ELSE next_followup_at END
            WHERE fax_id = $1`,
          [ev.faxId, ev.failureReason, ev.from, ev.to, t, newlyFailed, new Date(now.getTime() + FIRST_ATTEMPT_GRACE_MS).toISOString()],
        );
        result = "failed_recorded";
        status = "failed";
        if (newlyFailed) followUp = { kind: "follow_up", faxId: ev.faxId };
      }
    }

    await client.query(`UPDATE telnyx_fax_events SET processed_at = $2, result = $3 WHERE event_id = $1`, [ev.eventId, t, result]);
    await client.query("COMMIT");
    logFax({ event_type: ev.eventType, fax_id: ev.faxId ?? undefined, status: status ?? result, page_count: ev.pageCount });
    return { duplicate: false, result, followUp };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Runs what the webhook left for after the 200. Never throws. */
export async function runFollowUp(deps: EinFaxDeps, f: FollowUp): Promise<void> {
  try {
    if (f.kind === "download") await processPendingDownload(deps, f.faxId, f.mediaUrl, { force: true });
    else await finishFollowUp(deps, f.faxId, { force: true });
  } catch (err) {
    logFax({ fax_id: f.faxId, status: "follow-up failed", error: errorCode(err) }, "error");
  }
}

// ── download, store, match ───────────────────────────────────────────────

export type DownloadOutcome = "stored" | "retry_later" | "gave_up" | "not_due" | "already_stored";

function backoffMs(attempts: number): number {
  return Math.min(2 ** Math.max(attempts - 1, 0), 30) * 60_000;
}

/**
 * One download attempt for a fax in pending_download. `mediaUrl` is the link
 * from the webhook (first attempt only); without it, Telnyx is asked for a fresh
 * one. An expired link is refreshed and retried once. Attempts are counted and
 * bounded: after MAX_DOWNLOAD_ATTEMPTS the fax becomes download_failed and Damian
 * is alerted once. `force` skips the due-time check (the after-the-200 attempt).
 */
export async function processPendingDownload(
  deps: EinFaxDeps,
  faxId: string,
  mediaUrl: string | null,
  opts: { force?: boolean } = {},
): Promise<DownloadOutcome> {
  const now = deps.now();
  const claim = await deps.db.query(
    `UPDATE ein_faxes SET download_attempts = download_attempts + 1, next_attempt_at = $2, updated_at = $3
      WHERE fax_id = $1 AND status = 'pending_download'
        AND ($4::boolean OR next_attempt_at IS NULL OR next_attempt_at <= $3::timestamptz)
      RETURNING download_attempts`,
    [faxId, new Date(now.getTime() + DOWNLOAD_LEASE_MS).toISOString(), now.toISOString(), opts.force === true],
  );
  if (!claim.rows[0]) return "not_due";
  const attempts = Number(claim.rows[0].download_attempts);
  if (attempts > MAX_DOWNLOAD_ATTEMPTS) return giveUp(deps, faxId, attempts - 1, "attempt_limit");

  let pdf: Buffer;
  try {
    pdf = await fetchPdf(deps, faxId, mediaUrl);
  } catch (err) {
    const code = errorCode(err);
    logFax({ fax_id: faxId, status: "download failed", error: code }, "error");
    if (attempts >= MAX_DOWNLOAD_ATTEMPTS) return giveUp(deps, faxId, attempts, code);
    await deps.db.query(
      `UPDATE ein_faxes SET last_download_error = $2, next_attempt_at = $3, updated_at = $4 WHERE fax_id = $1 AND status = 'pending_download'`,
      [faxId, code, new Date(now.getTime() + backoffMs(attempts)).toISOString(), now.toISOString()],
    );
    return "retry_later";
  }

  const stored = await storeAndMatch(deps, faxId, pdf);
  if (!stored) return "already_stored";
  logFax({ fax_id: faxId, status: stored.status, page_count: stored.pageCount, match: stored.match });
  // The store committed with next_followup_at set: if this process stops now, the
  // sweeper sends the alert and deletes the Telnyx copy.
  await finishFollowUp(deps, faxId, { force: true });
  return "stored";
}

async function fetchPdf(deps: EinFaxDeps, faxId: string, mediaUrl: string | null): Promise<Buffer> {
  if (mediaUrl) {
    try {
      return await deps.download(mediaUrl);
    } catch (err) {
      // The link expired (it lasts about 10 minutes): ask Telnyx for a fresh one and retry once.
      if (!(err instanceof TelnyxFaxError && err.kind === "expired") || !deps.api) throw err;
      logFax({ fax_id: faxId, status: "link expired, refreshing" });
    }
  }
  if (!deps.api) throw new TelnyxFaxError("no_api_key");
  return deps.download(await deps.api.refreshMediaUrl(faxId));
}

async function giveUp(deps: EinFaxDeps, faxId: string, attempts: number, code: string): Promise<"gave_up"> {
  const now = deps.now().toISOString();
  const r = await deps.db.query(
    `UPDATE ein_faxes SET status = 'download_failed', download_attempts = $3, last_download_error = $2, next_attempt_at = NULL,
            alerted_at = NULL, alert_attempts = 0, next_followup_at = $4, updated_at = $4
      WHERE fax_id = $1 AND status = 'pending_download' RETURNING fax_id`,
    [faxId, code, attempts, now],
  );
  if (r.rows[0]) {
    logFax({ fax_id: faxId, status: "download_failed", error: code }, "error");
    await finishFollowUp(deps, faxId, { force: true });
  }
  return "gave_up";
}

interface Stored {
  status: "matched" | "unmatched" | "partial";
  match: string;
  orderId: string | null;
  candidates: number | null;
  pageCount: number | null;
}

/** The candidate orders, locked so two faxes (or a fax and a manual link) cannot both claim one. */
export const EIN_FAX_CANDIDATES_SQL = `SELECT order_id FROM orders WHERE ss4_status = 'awaiting_ein' ORDER BY order_id FOR UPDATE`;

/**
 * Stores the PDF and matches it, in one transaction. The candidate orders
 * (ss4_status = 'awaiting_ein') are locked, so two faxes cannot both claim one
 * order: the second waits, then no longer sees it as a candidate. Should the
 * one candidate still have moved between the lock and the update, the fax is
 * left unmatched with match_result 'claimed_concurrently'.
 */
async function storeAndMatch(deps: EinFaxDeps, faxId: string, pdf: Buffer): Promise<Stored | null> {
  const now = deps.now();
  const client = await deps.db.connect();
  try {
    await client.query("BEGIN");
    const f = await client.query(`SELECT status, partial_content, page_count, failure_reason FROM ein_faxes WHERE fax_id = $1 FOR UPDATE`, [faxId]);
    const fax = f.rows[0] as { status: string; partial_content: boolean; page_count: number | null; failure_reason: string | null } | undefined;
    if (!fax || fax.status !== "pending_download") {
      await client.query("ROLLBACK");
      return null;
    }
    let out: Stored;
    if (fax.partial_content || fax.failure_reason) {
      // Only part of the fax arrived, or Telnyx also reported it failed: never
      // treated as a complete EIN reply, never matched automatically.
      out = {
        status: "partial",
        match: fax.partial_content ? "partial_not_matched" : "failed_not_matched",
        orderId: null,
        candidates: null,
        pageCount: fax.page_count,
      };
    } else {
      const c = await client.query(EIN_FAX_CANDIDATES_SQL);
      const ids = c.rows.map((r: { order_id: string }) => r.order_id);
      if (ids.length === 1 && (await markEinFaxReceived(client, ids[0], { now }))) {
        out = { status: "matched", match: "matched", orderId: ids[0], candidates: 1, pageCount: fax.page_count };
      } else {
        out = {
          status: "unmatched",
          match: ids.length > 1 ? "several_candidates" : ids.length === 1 ? "claimed_concurrently" : "no_candidates",
          orderId: null,
          candidates: ids.length,
          pageCount: fax.page_count,
        };
      }
    }
    await client.query(
      `UPDATE ein_faxes
          SET status = $2, pdf_bytes = $3, byte_size = $4, sha256 = $5, storage_path = $6, stored_at = $7,
              order_id = $8, match_result = $9, match_candidates = $10, last_download_error = NULL,
              next_attempt_at = NULL, updated_at = $7,
              alerted_at = NULL, alert_attempts = 0, delete_attempts = 0, next_followup_at = $11
        WHERE fax_id = $1`,
      [
        faxId,
        out.status,
        pdf,
        pdf.length,
        createHash("sha256").update(pdf).digest("hex"),
        `ein_faxes/${faxId}`,
        now.toISOString(),
        out.orderId,
        out.match,
        out.candidates,
        new Date(now.getTime() + FIRST_ATTEMPT_GRACE_MS).toISOString(),
      ],
    );
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// ── follow-up: alert, Telnyx delete, stalled check ───────────────────────

interface FollowRow {
  status: EinFaxStatus;
  page_count: number | null;
  order_id: string | null;
  match_result: string | null;
  match_candidates: number | null;
  failure_reason: string | null;
  last_download_error: string | null;
  download_attempts: number;
  alerted_at: unknown;
  alert_attempts: number;
  telnyx_deleted_at: unknown;
  telnyx_delete_error: string | null;
  delete_attempts: number;
  byte_size: number | null;
  updated_at: unknown;
}

const HOW_TO_READ = (faxId: string) =>
  `Read it with GET /api/ein-faxes/${faxId}/pdf (operator key) and check the EIN yourself; nothing reads the EIN automatically.`;

const ARRIVING = ["receiving", "media_processing"];

/**
 * The alert a fax's current state calls for, built from its row (so the sweeper
 * sends the same alert the after-the-200 follow-up would have). Never carries
 * fax content, an EIN, the from-number or a link.
 */
function alertFor(faxId: string, r: FollowRow): { subject: string; body: string } | null {
  const pages = r.page_count === null ? "unknown number of pages" : `${r.page_count} page${Number(r.page_count) === 1 ? "" : "s"}`;
  switch (r.status) {
    case "matched": {
      const how =
        r.match_result === "manual" ? `was linked by hand to order ${r.order_id}` : `was linked to order ${r.order_id}, the only order awaiting an EIN`;
      return {
        subject: `EIN fax received: matched to order ${r.order_id}`,
        body: [
          `An IRS fax arrived on the EIN fax line (fax ${faxId}, ${pages}) and ${how}.`,
          `The order's SS-4 status is now "EIN fax received, check".`,
          `If this is not the IRS reply for that order, unlink it with POST /api/ein-faxes/${faxId}/unlink (operator key): the order goes back to "awaiting EIN".`,
          HOW_TO_READ(faxId),
        ].join("\n"),
      };
    }
    case "partial":
      return {
        subject: "EIN fax received: partial, check manually",
        body: [
          r.match_result === "failed_not_matched"
            ? `A fax arrived on the EIN fax line (fax ${faxId}, ${pages}) but Telnyx also reported it failed (${r.failure_reason ?? "no reason given"}).`
            : `A fax arrived on the EIN fax line (fax ${faxId}, ${pages}) but Telnyx marked it as only partly received.`,
          "It was stored and NOT linked to any order. Check it by hand; link it with POST /api/ein-faxes/:faxId/link if it is an EIN reply.",
          HOW_TO_READ(faxId),
        ].join("\n"),
      };
    case "unmatched": {
      const why =
        r.match_result === "several_candidates"
          ? `${r.match_candidates} orders are awaiting an EIN`
          : r.match_result === "claimed_concurrently"
            ? "the only order awaiting an EIN was claimed by another fax at the same moment"
            : r.match_result === "unlinked"
              ? "it was unlinked by hand"
              : "no order is awaiting an EIN";
      return {
        subject: "EIN fax received: unmatched",
        body: [
          `A fax arrived on the EIN fax line (fax ${faxId}, ${pages}) and was not linked: ${why}.`,
          "Link it by hand with POST /api/ein-faxes/:faxId/link { order_id } (operator key).",
          HOW_TO_READ(faxId),
        ].join("\n"),
      };
    }
    case "failed": {
      const reason = r.failure_reason ?? "not given";
      return {
        subject: `EIN fax failed (${reason})`,
        body: [
          `An incoming fax on the EIN fax line failed at Telnyx: fax ${faxId}.`,
          `Telnyx failure reason: ${reason}.`,
          "No PDF was received. If the IRS was expected to fax an EIN, it may fax again; otherwise check the order with the IRS.",
        ].join("\n"),
      };
    }
    case "download_failed":
      return {
        subject: "EIN fax could not be downloaded",
        body: [
          `A fax arrived on the EIN fax line but its PDF could not be downloaded after ${r.download_attempts} attempts: fax ${faxId}.`,
          `Last error: ${r.last_download_error ?? "unknown"}.`,
          ...(r.failure_reason ? [`Telnyx also reported the fax failed (${r.failure_reason}).`] : []),
          "It was not deleted at Telnyx. Download it from the Telnyx portal, then check which order it belongs to.",
        ].join("\n"),
      };
    case "receiving":
    case "media_processing":
      return {
        subject: "EIN fax never finished arriving",
        body: [
          `A fax started arriving on the EIN fax line (fax ${faxId}) at least ${STALLED_AFTER_MS / 60_000} minutes ago, but Telnyx has not reported it received or failed.`,
          "Check it in the Telnyx portal (Programmable Fax). If a fax.received event was lost, its PDF is still there.",
        ].join("\n"),
      };
    default:
      return null;
  }
}

/** Sends one alert attempt. alerted_at is set only when the alert was delivered (sendOpsAlert ok). */
async function deliverAlert(deps: EinFaxDeps, faxId: string, msg: { subject: string; body: string }, priorAttempts: number): Promise<boolean> {
  const attempt = priorAttempts + 1;
  await deps.db.query(`UPDATE ein_faxes SET alert_attempts = $2 WHERE fax_id = $1`, [faxId, attempt]);
  let ok = false;
  try {
    const res = await deps.alert(msg.subject, msg.body);
    ok = (res as { ok?: unknown } | null | undefined)?.ok !== false;
  } catch {
    ok = false;
  }
  if (ok) {
    await deps.db.query(`UPDATE ein_faxes SET alerted_at = $2 WHERE fax_id = $1`, [faxId, deps.now().toISOString()]);
  } else {
    logFax({ fax_id: faxId, status: attempt >= MAX_ALERT_ATTEMPTS ? "alert not delivered, giving up" : "alert not delivered", error: "alert" }, "error");
  }
  return ok;
}

/**
 * After the PDF is stored. A failed delete is logged, recorded and retried
 * (bounded); processing carries on. A 404 means the copy is already gone.
 */
async function deleteAtTelnyx(deps: EinFaxDeps, faxId: string, r: FollowRow): Promise<"deleted" | "retry" | "done"> {
  const now = deps.now().toISOString();
  if (!deps.api) {
    if (r.telnyx_delete_error === "no_api_key") return "done";
    const marked = await deps.db.query(
      `UPDATE ein_faxes SET telnyx_delete_error = 'no_api_key', updated_at = $2
        WHERE fax_id = $1 AND COALESCE(telnyx_delete_error, '') <> 'no_api_key' RETURNING fax_id`,
      [faxId, now],
    );
    logFax({ fax_id: faxId, status: "not deleted at Telnyx", error: "no_api_key" }, "error");
    if (marked.rows[0]) {
      await deps.alert(
        "EIN fax: Telnyx copy not deleted",
        `Fax ${faxId} is stored here, but TELNYX_API_KEY is not set, so its copy at Telnyx was not deleted. Delete it in the Telnyx portal, and set TELNYX_API_KEY in Render.`,
      );
    }
    return "done";
  }
  const claim = await deps.db.query(
    `UPDATE ein_faxes SET delete_attempts = delete_attempts + 1, updated_at = $2
      WHERE fax_id = $1 AND telnyx_deleted_at IS NULL AND delete_attempts < $3 RETURNING delete_attempts`,
    [faxId, now, MAX_DELETE_ATTEMPTS],
  );
  if (!claim.rows[0]) return "done";
  const attempt = Number(claim.rows[0].delete_attempts);
  try {
    await deps.api.deleteFax(faxId);
  } catch (err) {
    if (!(err instanceof TelnyxFaxError && err.status === 404)) {
      const code = errorCode(err);
      logFax({ fax_id: faxId, status: "delete at Telnyx failed", error: code }, "error");
      await deps.db.query(`UPDATE ein_faxes SET telnyx_delete_error = $2, updated_at = $3 WHERE fax_id = $1`, [faxId, code, now]);
      if (attempt < MAX_DELETE_ATTEMPTS) return "retry";
      logFax({ fax_id: faxId, status: "delete at Telnyx given up", error: code }, "error");
      await deps.alert(
        "EIN fax: Telnyx copy not deleted",
        `Fax ${faxId} is stored here, but deleting its copy at Telnyx failed ${attempt} times (last error: ${code}). Delete it in the Telnyx portal.`,
      );
      return "done";
    }
    // 404: the copy is already gone (an earlier attempt deleted it before this was recorded).
  }
  await deps.db.query(`UPDATE ein_faxes SET telnyx_deleted_at = $2, telnyx_delete_error = NULL, updated_at = $2 WHERE fax_id = $1`, [faxId, now]);
  logFax({ fax_id: faxId, status: "deleted at Telnyx" });
  return "deleted";
}

export type FollowUpOutcome = "done" | "later" | "not_due";

/**
 * Finishes what a fax still needs once its state is settled: the alert to
 * Damian (stored, failed, could not be downloaded, never finished arriving) and,
 * for a stored PDF, the delete at Telnyx. Runs right after the event (force)
 * and again from the sweeper while next_followup_at says work is left. Each step
 * is bounded and runs in its own try: an alert that fails, or its bookkeeping,
 * never skips the delete. Never throws.
 */
export async function finishFollowUp(deps: EinFaxDeps, faxId: string, opts: { force?: boolean } = {}): Promise<FollowUpOutcome> {
  const now = deps.now();
  let r: FollowRow | undefined;
  try {
    // Claim it: push next_followup_at out by a lease, so an overlapping pass leaves it alone.
    const claim = await deps.db.query(
      `UPDATE ein_faxes SET next_followup_at = $2
        WHERE fax_id = $1 AND ($4::boolean OR next_followup_at IS NULL OR next_followup_at <= $3::timestamptz)
        RETURNING status, page_count, order_id, match_result, match_candidates, failure_reason, last_download_error,
                  download_attempts, alerted_at, alert_attempts, telnyx_deleted_at, telnyx_delete_error, delete_attempts,
                  byte_size, updated_at`,
      [faxId, new Date(now.getTime() + DOWNLOAD_LEASE_MS).toISOString(), now.toISOString(), opts.force === true],
    );
    r = claim.rows[0] as FollowRow | undefined;
  } catch (err) {
    logFax({ fax_id: faxId, status: "follow-up failed", error: errorCode(err) }, "error");
    return "later";
  }
  if (!r) return "not_due";

  let nextAt: number | null = null;
  const later = (ms: number) => {
    nextAt = nextAt === null ? ms : Math.min(nextAt, ms);
  };

  // 1. The alert.
  if (!r.alerted_at) {
    try {
      const lastEvent = r.updated_at instanceof Date ? r.updated_at.getTime() : new Date(String(r.updated_at)).getTime();
      const sinceLastEvent = now.getTime() - lastEvent;
      if (ARRIVING.includes(r.status) && sinceLastEvent < STALLED_AFTER_MS) {
        later(now.getTime() + STALLED_AFTER_MS - sinceLastEvent);
      } else {
        const msg = alertFor(faxId, r);
        const attempts = Number(r.alert_attempts ?? 0);
        if (msg && attempts < MAX_ALERT_ATTEMPTS) {
          const delivered = await deliverAlert(deps, faxId, msg, attempts);
          if (!delivered && attempts + 1 < MAX_ALERT_ATTEMPTS) later(now.getTime() + backoffMs(attempts + 1));
        }
      }
    } catch (err) {
      logFax({ fax_id: faxId, status: "alert step failed", error: errorCode(err) }, "error");
      if (Number(r.alert_attempts ?? 0) + 1 < MAX_ALERT_ATTEMPTS) later(now.getTime() + backoffMs(Number(r.alert_attempts ?? 0) + 1));
    }
  }

  // 2. The delete at Telnyx, only once the PDF is safely stored.
  if (STORED.includes(r.status) && r.byte_size !== null && !r.telnyx_deleted_at) {
    try {
      if ((await deleteAtTelnyx(deps, faxId, r)) === "retry") later(now.getTime() + backoffMs(Number(r.delete_attempts ?? 0) + 1));
    } catch (err) {
      logFax({ fax_id: faxId, status: "delete step failed", error: errorCode(err) }, "error");
      if (Number(r.delete_attempts ?? 0) + 1 < MAX_DELETE_ATTEMPTS) later(now.getTime() + backoffMs(Number(r.delete_attempts ?? 0) + 1));
    }
  }

  // 3. When to look again (NULL: nothing left). If this write fails, the lease
  //    above expires and the sweeper simply tries again.
  const at: number | null = nextAt;
  try {
    await deps.db.query(`UPDATE ein_faxes SET next_followup_at = $2 WHERE fax_id = $1`, [faxId, at === null ? null : new Date(at).toISOString()]);
  } catch (err) {
    logFax({ fax_id: faxId, status: "follow-up not rescheduled", error: errorCode(err) }, "error");
  }
  return at === null ? "done" : "later";
}

// ── sweeper ──────────────────────────────────────────────────────────────

/**
 * Retries faxes stuck in pending_download (the process died after the 200, or a
 * download failed). The stored link is gone by design, so each retry asks
 * Telnyx for a fresh one. Then finishes follow-ups that are due
 * (next_followup_at): an alert not yet delivered, a Telnyx delete not yet done,
 * a fax that never finished arriving; and, once TELNYX_API_KEY is set, deletes
 * the Telnyx copies that were kept for want of it. At most `limit` faxes of
 * each kind per pass.
 */
export async function runEinFaxSweepOnce(
  deps: EinFaxDeps,
  opts: { limit?: number } = {},
): Promise<{ checked: number; stored: number; retrying: number; gaveUp: number; followedUp: number }> {
  const now = deps.now().toISOString();
  const limit = Math.max(1, Math.min(opts.limit ?? 10, 50));
  const { rows } = await deps.db.query(
    `SELECT fax_id FROM ein_faxes
      WHERE status = 'pending_download' AND (next_attempt_at IS NULL OR next_attempt_at <= $1::timestamptz)
      ORDER BY created_at LIMIT ${limit}`,
    [now],
  );
  const out = { checked: rows.length, stored: 0, retrying: 0, gaveUp: 0, followedUp: 0 };
  for (const r of rows as Array<{ fax_id: string }>) {
    let res: DownloadOutcome;
    try {
      res = await processPendingDownload(deps, r.fax_id, null);
    } catch (err) {
      logFax({ fax_id: r.fax_id, status: "sweep failed", error: errorCode(err) }, "error");
      continue;
    }
    if (res === "stored") out.stored += 1;
    else if (res === "retry_later") out.retrying += 1;
    else if (res === "gave_up") out.gaveUp += 1;
  }

  const due = await deps.db.query(
    `SELECT fax_id FROM ein_faxes WHERE next_followup_at <= $1::timestamptz ORDER BY next_followup_at LIMIT ${limit}`,
    [deps.now().toISOString()],
  );
  const ids = (due.rows as Array<{ fax_id: string }>).map((r) => r.fax_id);
  if (deps.api) {
    const kept = await deps.db.query(
      `SELECT fax_id FROM ein_faxes
        WHERE telnyx_delete_error = 'no_api_key' AND telnyx_deleted_at IS NULL AND status IN ('matched', 'unmatched', 'partial')
        ORDER BY created_at LIMIT ${limit}`,
    );
    for (const r of kept.rows as Array<{ fax_id: string }>) if (!ids.includes(r.fax_id)) ids.push(r.fax_id);
  }
  for (const id of ids) {
    if ((await finishFollowUp(deps, id)) !== "not_due") out.followedUp += 1;
  }
  return out;
}

/** True when migration 0044 is not applied yet (the tables are missing). */
export function isMissingFaxTables(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  return e?.code === "42P01" || /relation .* does not exist/i.test(e?.message ?? "");
}

// ── operator: list, link, read ───────────────────────────────────────────

export interface EinFaxSummary {
  fax_id: string;
  status: EinFaxStatus;
  page_count: number | null;
  partial_content: boolean;
  received_at: string | null;
  stored: boolean;
  byte_size: number | null;
  order_id: string | null;
  match_result: string | null;
  match_candidates: number | null;
  unlinked_from_order_id: string | null;
  failure_reason: string | null;
  download_attempts: number;
  last_download_error: string | null;
  telnyx_deleted: boolean;
  alerted: boolean;
  created_at: string;
}

function iso(v: unknown): string | null {
  if (v instanceof Date) return v.toISOString();
  return typeof v === "string" ? new Date(v).toISOString() : null;
}

/** Metadata only: never the PDF, never the from/to numbers. */
export async function listEinFaxes(db: Pick<Pool, "query">, statuses: EinFaxStatus[] = NEEDS_A_PERSON): Promise<EinFaxSummary[]> {
  const wanted = statuses.filter((s) => (EIN_FAX_STATUSES as readonly string[]).includes(s));
  if (wanted.length === 0) return [];
  const { rows } = await db.query(
    `SELECT fax_id, status, page_count, partial_content, received_at, byte_size, order_id, match_result, match_candidates,
            unlinked_from_order_id, failure_reason, download_attempts, last_download_error, telnyx_deleted_at, alerted_at, created_at
       FROM ein_faxes WHERE status IN (${wanted.map((_, i) => `$${i + 1}`).join(", ")})
      ORDER BY created_at DESC LIMIT 200`,
    wanted,
  );
  return rows.map((r: Record<string, unknown>) => ({
    fax_id: String(r.fax_id),
    status: r.status as EinFaxStatus,
    page_count: r.page_count === null ? null : Number(r.page_count),
    partial_content: r.partial_content === true,
    received_at: iso(r.received_at),
    stored: r.byte_size !== null && r.byte_size !== undefined,
    byte_size: r.byte_size === null || r.byte_size === undefined ? null : Number(r.byte_size),
    order_id: (r.order_id as string | null) ?? null,
    match_result: (r.match_result as string | null) ?? null,
    match_candidates: r.match_candidates === null || r.match_candidates === undefined ? null : Number(r.match_candidates),
    unlinked_from_order_id: (r.unlinked_from_order_id as string | null) ?? null,
    failure_reason: (r.failure_reason as string | null) ?? null,
    download_attempts: Number(r.download_attempts ?? 0),
    last_download_error: (r.last_download_error as string | null) ?? null,
    telnyx_deleted: r.telnyx_deleted_at !== null && r.telnyx_deleted_at !== undefined,
    alerted: r.alerted_at !== null && r.alerted_at !== undefined,
    created_at: iso(r.created_at) ?? "",
  }));
}

export type LinkResult =
  | { ok: true; fax_id: string; order_id: string }
  | { ok: false; error: "fax_not_found" | "fax_not_linkable" | "order_not_found" | "order_not_awaiting_ein"; detail?: string };

/**
 * Links a stored unmatched or partial fax to an order awaiting an EIN, by hand,
 * and moves the order to ein_fax_received. Both rows are locked for the change.
 */
export async function linkEinFax(
  deps: Pick<EinFaxDeps, "db" | "now">,
  faxId: string,
  orderId: string,
  linkedBy: string | null,
): Promise<LinkResult> {
  const now = deps.now();
  const client = await deps.db.connect();
  try {
    await client.query("BEGIN");
    const f = await client.query(`SELECT status, byte_size FROM ein_faxes WHERE fax_id = $1 FOR UPDATE`, [faxId]);
    const fax = f.rows[0] as { status: string; byte_size: number | null } | undefined;
    const fail = async (r: Extract<LinkResult, { ok: false }>) => {
      await client.query("ROLLBACK");
      return r;
    };
    if (!fax) return fail({ ok: false, error: "fax_not_found" });
    if (!["unmatched", "partial"].includes(fax.status) || fax.byte_size === null) {
      const hint = fax.status === "matched" ? "; to move it, unlink it first (POST /api/ein-faxes/:faxId/unlink)" : "";
      return fail({ ok: false, error: "fax_not_linkable", detail: `the fax is ${fax.status}; only a stored unmatched or partial fax can be linked${hint}` });
    }
    const o = await client.query(`SELECT ss4_status FROM orders WHERE order_id = $1 FOR UPDATE`, [orderId]);
    if (!o.rows[0]) return fail({ ok: false, error: "order_not_found" });
    if (o.rows[0].ss4_status !== "awaiting_ein" || !(await markEinFaxReceived(client, orderId, { now }))) {
      const hint = o.rows[0].ss4_status === "ein_fax_received" ? "; if the fax linked to it is the wrong one, unlink that fax first" : "";
      return fail({ ok: false, error: "order_not_awaiting_ein", detail: `the order's SS-4 status is ${o.rows[0].ss4_status ?? "none"}${hint}` });
    }
    await client.query(
      `UPDATE ein_faxes SET status = 'matched', order_id = $2, match_result = 'manual', linked_by = $3, linked_at = $4, updated_at = $4
        WHERE fax_id = $1`,
      [faxId, orderId, linkedBy, now.toISOString()],
    );
    await client.query("COMMIT");
    logFax({ fax_id: faxId, status: "matched", match: "manual" });
    return { ok: true, fax_id: faxId, order_id: orderId };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export type UnlinkResult =
  | { ok: true; fax_id: string; order_id: string; order_ss4_status: "awaiting_ein" }
  | { ok: false; error: "fax_not_found" | "fax_not_linked" | "order_not_ein_fax_received"; detail?: string };

/**
 * Undoes a wrong link, automatic or by hand (a junk or misdialed fax reached the
 * line first and was matched to the one order awaiting an EIN). In one
 * transaction, with the fax and the order locked: the fax goes back to
 * 'unmatched' (match_result 'unlinked', unlinked_from_order_id kept, the PDF
 * kept) and the order goes back from ein_fax_received to awaiting_ein with a
 * history entry, so the right fax can then be linked. Only an order still in
 * ein_fax_received is moved back; one that has moved on is refused untouched.
 */
export async function unlinkEinFax(
  deps: Pick<EinFaxDeps, "db" | "now">,
  faxId: string,
  unlinkedBy: string | null,
): Promise<UnlinkResult> {
  const now = deps.now();
  const client = await deps.db.connect();
  try {
    await client.query("BEGIN");
    const fail = async (r: Extract<UnlinkResult, { ok: false }>) => {
      await client.query("ROLLBACK");
      return r;
    };
    const f = await client.query(`SELECT status, order_id FROM ein_faxes WHERE fax_id = $1 FOR UPDATE`, [faxId]);
    const fax = f.rows[0] as { status: string; order_id: string | null } | undefined;
    if (!fax) return fail({ ok: false, error: "fax_not_found" });
    if (fax.status !== "matched" || !fax.order_id) {
      return fail({ ok: false, error: "fax_not_linked", detail: `the fax is ${fax.status}; only a matched fax can be unlinked` });
    }
    const orderId = fax.order_id;
    const o = await client.query(`SELECT ss4_status FROM orders WHERE order_id = $1 FOR UPDATE`, [orderId]);
    const ss4 = (o.rows[0]?.ss4_status as string | null | undefined) ?? null;
    if (ss4 !== "ein_fax_received") {
      return fail({ ok: false, error: "order_not_ein_fax_received", detail: `the order's SS-4 status is ${ss4 ?? "none"}; nothing was changed` });
    }
    // One order holds one matched fax (a link needs awaiting_ein); checked anyway,
    // so the order only goes back when no other matched fax remains on it.
    const others = await client.query(`SELECT fax_id FROM ein_faxes WHERE order_id = $1 AND status = 'matched' AND fax_id <> $2`, [orderId, faxId]);
    if (others.rows.length === 0 && !(await returnToAwaitingEin(client, orderId, { now }))) {
      return fail({ ok: false, error: "order_not_ein_fax_received", detail: "the order moved while unlinking; nothing was changed" });
    }
    await client.query(
      `UPDATE ein_faxes SET status = 'unmatched', order_id = NULL, match_result = 'unlinked', unlinked_from_order_id = $2,
              linked_by = $3, linked_at = $4, updated_at = $4
        WHERE fax_id = $1`,
      [faxId, orderId, unlinkedBy, now.toISOString()],
    );
    await client.query("COMMIT");
    logFax({ fax_id: faxId, status: "unmatched", match: "unlinked" });
    return { ok: true, fax_id: faxId, order_id: orderId, order_ss4_status: "awaiting_ein" };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** The stored PDF, for the operator download route only. */
export async function readEinFaxPdf(db: Pick<Pool, "query">, faxId: string): Promise<Buffer | null> {
  const { rows } = await db.query(`SELECT pdf_bytes FROM ein_faxes WHERE fax_id = $1 AND pdf_bytes IS NOT NULL`, [faxId]);
  const b = rows[0]?.pdf_bytes;
  return Buffer.isBuffer(b) ? b : null;
}
