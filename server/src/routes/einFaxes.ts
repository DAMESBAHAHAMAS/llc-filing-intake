import { Router } from "express";
import type { Pool } from "pg";
import { pool } from "../db/pool.js";
import {
  EIN_FAX_STATUSES,
  NEEDS_A_PERSON,
  isFaxId,
  isMissingFaxTables,
  linkEinFax,
  listEinFaxes,
  readEinFaxPdf,
  unlinkEinFax,
  type EinFaxStatus,
} from "../ein/einFaxInbound.js";
import { operatorAuthorized } from "./orders.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Operator routes for received IRS EIN faxes (A6Y2-T195). Every call needs the
 * operator key (x-operator-key = OPERATOR_API_KEY); without it, 401. A PDF is
 * never public.
 *
 *   GET  /api/ein-faxes[?status=unmatched,partial,...]
 *        -> 200 { faxes: [metadata] }   (default: unmatched, partial, failed, download_failed)
 *   POST /api/ein-faxes/:faxId/link { order_id, linked_by? }
 *        -> 200 { fax_id, order_id, status: "matched" }
 *   POST /api/ein-faxes/:faxId/unlink { unlinked_by? }
 *        -> 200 { fax_id, order_id, status: "unmatched", order_ss4_status: "awaiting_ein" }
 *        undoes a wrong link (automatic or by hand); then link the right fax
 *   GET  /api/ein-faxes/:faxId/pdf
 *        -> 200 application/pdf (attachment, no-store)
 *
 * 503 "migration_0044_not_applied" before the tables exist.
 */
export function createEinFaxesRouter(deps: { db?: Pick<Pool, "query" | "connect">; now?: () => Date } = {}): Router {
  const db = deps.db ?? pool;
  const now = deps.now ?? (() => new Date());
  const router = Router();

  const failed = (res: import("express").Response, err: unknown) => {
    if (isMissingFaxTables(err)) res.status(503).json({ error: "migration_0044_not_applied" });
    else res.status(500).json({ error: "internal_error" });
  };

  router.get("/api/ein-faxes", async (req, res) => {
    if (!operatorAuthorized(req)) {
      res.status(401).json({ error: "operator key required" });
      return;
    }
    let statuses: EinFaxStatus[] = NEEDS_A_PERSON;
    if (typeof req.query.status === "string" && req.query.status.trim()) {
      const asked = req.query.status.split(",").map((s) => s.trim());
      const bad = asked.filter((s) => !(EIN_FAX_STATUSES as readonly string[]).includes(s));
      if (bad.length > 0) {
        res.status(400).json({ error: "invalid_status", allowed: EIN_FAX_STATUSES });
        return;
      }
      statuses = asked as EinFaxStatus[];
    }
    try {
      res.status(200).json({ faxes: await listEinFaxes(db, statuses) });
    } catch (err) {
      failed(res, err);
    }
  });

  router.post("/api/ein-faxes/:faxId/link", async (req, res) => {
    if (!operatorAuthorized(req)) {
      res.status(401).json({ error: "operator key required" });
      return;
    }
    const faxId = req.params.faxId;
    const orderId = typeof req.body?.order_id === "string" ? req.body.order_id.trim() : "";
    const linkedByRaw = typeof req.body?.linked_by === "string" ? req.body.linked_by.trim() : "";
    if (!isFaxId(faxId)) {
      res.status(400).json({ error: "invalid_fax_id" });
      return;
    }
    if (!UUID.test(orderId)) {
      res.status(400).json({ error: "order_id is required (the order's UUID)" });
      return;
    }
    if (linkedByRaw.length > 120) {
      res.status(400).json({ error: "linked_by is too long" });
      return;
    }
    try {
      const r = await linkEinFax({ db, now }, faxId, orderId, linkedByRaw || null);
      if (r.ok) {
        res.status(200).json({ fax_id: r.fax_id, order_id: r.order_id, status: "matched" });
        return;
      }
      const code = r.error === "fax_not_found" || r.error === "order_not_found" ? 404 : 409;
      res.status(code).json({ error: r.error, ...(r.detail ? { detail: r.detail } : {}) });
    } catch (err) {
      failed(res, err);
    }
  });

  router.post("/api/ein-faxes/:faxId/unlink", async (req, res) => {
    if (!operatorAuthorized(req)) {
      res.status(401).json({ error: "operator key required" });
      return;
    }
    const faxId = req.params.faxId;
    const byRaw = typeof req.body?.unlinked_by === "string" ? req.body.unlinked_by.trim() : "";
    if (!isFaxId(faxId)) {
      res.status(400).json({ error: "invalid_fax_id" });
      return;
    }
    if (byRaw.length > 120) {
      res.status(400).json({ error: "unlinked_by is too long" });
      return;
    }
    try {
      const r = await unlinkEinFax({ db, now }, faxId, byRaw || null);
      if (r.ok) {
        res.status(200).json({ fax_id: r.fax_id, order_id: r.order_id, status: "unmatched", order_ss4_status: r.order_ss4_status });
        return;
      }
      res.status(r.error === "fax_not_found" ? 404 : 409).json({ error: r.error, ...(r.detail ? { detail: r.detail } : {}) });
    } catch (err) {
      failed(res, err);
    }
  });

  router.get("/api/ein-faxes/:faxId/pdf", async (req, res) => {
    if (!operatorAuthorized(req)) {
      res.status(401).json({ error: "operator key required" });
      return;
    }
    const faxId = req.params.faxId;
    if (!isFaxId(faxId)) {
      res.status(400).json({ error: "invalid_fax_id" });
      return;
    }
    try {
      const pdf = await readEinFaxPdf(db, faxId);
      if (!pdf) {
        res.status(404).json({ error: "no stored PDF for this fax" });
        return;
      }
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="ein-fax-${faxId}.pdf"`);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.status(200).send(pdf);
    } catch (err) {
      failed(res, err);
    }
  });

  return router;
}
