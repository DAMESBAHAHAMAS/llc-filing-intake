import { Router, type NextFunction, type Request, type Response } from "express";
import { pool } from "../db/pool.js";
import { describeError } from "../db/describeError.js";
import { reportAuthorized } from "../reports/access.js";
import { loadMarketingReport } from "../reports/loadMarketingReport.js";
import { DESTINATIONS, type Destination, type Filters, type Period } from "../reports/marketingReport.js";

export const reportsRouter = Router();

const MAX_DAYS = 366;
const isDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);

export function readReportQuery(q: Record<string, unknown>): { period: Period; filters: Filters } | string {
  let valid = false;
  try { valid = isDay(q.from) && isDay(q.to); } catch { /* an impossible date */ }
  if (!valid) return "from and to must be dates like 2026-12-31";
  const period = { from: q.from as string, to: q.to as string };
  const days = (Date.parse(period.to) - Date.parse(period.from)) / 86_400_000 + 1;
  if (days < 1 || days > MAX_DAYS) return `the period must be 1 to ${MAX_DAYS} days`;
  const filters: Filters = {};
  if (q.destination) {
    if (!DESTINATIONS.includes(q.destination as Destination)) return "destination must be cold, warm or unclassified";
    filters.destination = q.destination as Destination;
  }
  if (q.service) {
    if (q.service !== "llc" && q.service !== "series_llc") return "service must be llc or series_llc";
    filters.service = q.service;
  }
  if (typeof q.campaign === "string" && q.campaign) filters.campaign = q.campaign.toLowerCase().slice(0, 100);
  return { period, filters };
}

/** The dashboard is on another address, so only its origin may read these answers in a browser. */
export function reportCors(req: Request, res: Response, next: NextFunction): void {
  const origin = req.headers.origin;
  if (origin && origin === process.env.DASHBOARD_ORIGIN?.replace(/\/+$/, "")) {
    res.header("Access-Control-Allow-Origin", origin);
    res.header("Access-Control-Allow-Headers", "Authorization, Content-Type");
  }
  res.header("Vary", "Origin");
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
}

/** GET /api/reports/marketing?from=&to=&destination=&service=&campaign=  Read-only; no names or email addresses in the answer. */
reportsRouter.get("/api/reports/marketing", async (req, res) => {
  res.header("Cache-Control", "no-store");
  if (!(await reportAuthorized(req))) {
    res.status(401).json({ error: "sign in to the dashboard first" });
    return;
  }
  const query = readReportQuery(req.query as Record<string, unknown>);
  if (typeof query === "string") {
    res.status(400).json({ error: query });
    return;
  }
  try {
    res.json(await loadMarketingReport(pool, query.period, query.filters));
  } catch (err) {
    console.error("[marketing report] failed:", describeError(err));
    res.status(500).json({ error: "the report could not be built" });
  }
});
