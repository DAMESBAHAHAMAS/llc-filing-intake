import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildMarketingReport, funnel, type AdRow, type OrderRow, type ReportInput, type VisitorRow } from "../src/reports/marketingReport.js";
import { previousPeriod } from "../src/reports/loadMarketingReport.js";
import { dashboardAccess, reportAuthorized } from "../src/reports/access.js";
import { readReportQuery, reportCors } from "../src/routes/reports.js";

const P = { from: "2027-01-01", to: "2027-01-07" };
const order = (x: Partial<OrderRow> = {}): OrderRow => ({
  order_id: randomUUID(), filing_session_id: randomUUID(), customer_key: randomUUID(), created_day: "2027-01-02", product: "FASTTRACK", service_class: "llc",
  destination: "cold", utm_source: "google", utm_campaign: "florida-llc", landing_path: "/lp/a", checkout_status: "checkout_created", payment_status: "authorized",
  total_cents: 49900, held_day: "2027-01-02", collected_day: null, collected_cents: 0, stripe_received_cents: null, released_day: null, refunded_day: null,
  refunded_cents: 0, failed_day: null, fulfillment_status: "requires_review", submitted_day: null, filed_day: null, completed_day: null, hours_to_filed: null,
  hours_open: 10, intake_complete: true, ...x,
});
const paid = (x: Partial<OrderRow> = {}) => order({ payment_status: "paid", collected_day: "2027-01-05", collected_cents: 49900, stripe_received_cents: 49900, ...x });
const ad = (x: Partial<AdRow> = {}): AdRow => ({ day: "2027-01-02", dimension: "campaign", campaign: "Florida-LLC", name: "Florida-LLC", impressions: 1000, clicks: 50, cost_cents: 10000, conversions: 1, ...x });
const report = (x: Partial<ReportInput> = {}) =>
  buildMarketingReport({ period: P, previous: previousPeriod(P), filters: {}, orders: [], leads: [], events: [], visitors: [], ads: null, site: null, experiments: [], ...x });

describe("money", () => {
  it("never counts a card hold as revenue", () => {
    const r = report({ orders: [order(), paid({ total_cents: 13900, collected_cents: 13900, stripe_received_cents: 13900 })] });
    expect(r.current).toMatchObject({ orders: 2, paid_customers: 1, held_cents: 63800, waiting_cents: 49900, collected_cents: 13900, revenue_cents: 13900 });
  });
  it("takes refunds off on the day they happen, in full or in part", () => {
    const r = report({ orders: [paid({ refunded_day: "2027-01-06", refunded_cents: 10000 }), paid({ held_day: "2026-12-20", collected_day: "2026-12-29", refunded_day: "2027-01-03", refunded_cents: 49900, payment_status: "refunded" })] });
    expect(r.current).toMatchObject({ collected_cents: 49900, refunded_cents: 59900, revenue_cents: -10000, refunds: 2 });
    expect(r.previous.revenue_cents).toBe(49900);
  });
  it("one person with two paid orders is one customer", () => {
    expect(report({ orders: [paid({ customer_key: "a" }), paid({ customer_key: "a" })] }).current).toMatchObject({ orders: 2, paid_customers: 1 });
  });
  it("says so when an order and Stripe's own notice disagree, or the notice is missing", () => {
    expect(report({ orders: [paid()] }).stripe_match.status).toBe("matched");
    expect(report().stripe_match.status).toBe("nothing_to_match");
    for (const wrong of [paid({ stripe_received_cents: 100, collected_cents: 100 }), paid({ stripe_received_cents: null })]) {
      const r = report({ orders: [paid(), wrong] });
      expect(r.stripe_match).toMatchObject({ status: "mismatch", orders: 2, order_ids: [wrong.order_id] });
      expect(r.attention[0]).toMatchObject({ level: "problem" });
    }
  });
});

describe("sources that aren't connected", () => {
  it("give no figure instead of zero", () => {
    const { current, ads } = report({ orders: [paid()] });
    expect(current).toMatchObject({ spend_cents: null, clicks: null, sessions: null, bounce: null, acquisition_cost_cents: null, overall_conversion: null });
    expect(ads).toBeNull();
  });
  it("connected with nothing to report is a real zero, and no rate is made from it", () => {
    const { current } = report({ ads: [], site: [] });
    expect(current).toMatchObject({ spend_cents: 0, clicks: 0, sessions: 0 });
    expect(current.click_through).toEqual({ part: 0, whole: 0, value: null });
  });
});

describe("ad costs", () => {
  it("divide by people the ads brought, not by everyone", () => {
    const lead = { form: "filing" as const, first_day: "2027-01-02", qualified_day: "2027-01-02", service_class: "llc", destination: "cold" as const, utm_source: "google", utm_campaign: "florida-llc" };
    const r = report({ ads: [ad(), ad({ dimension: "search_term", name: "florida llc" })], leads: [lead, { ...lead, utm_campaign: null, destination: "warm" }], orders: [paid(), paid({ utm_campaign: null })] });
    expect(r.current).toMatchObject({ spend_cents: 10000, leads: 2, cost_per_lead_cents: 10000, paid_customers: 2, acquisition_cost_cents: 10000 });
    expect(r.ads?.campaign[0]).toMatchObject({ cost_per_click_cents: 200, qualified_leads: 1, paid_customers: 1 });
    expect(r.ads?.search_term).toHaveLength(1);
  });
});

describe("cold and warm", () => {
  it("stay apart, with unclassified on its own row", () => {
    const r = report({ orders: [paid(), paid({ destination: "warm", utm_campaign: null }), order({ destination: "unclassified", utm_campaign: null })], ads: [ad()] });
    expect(r.by_destination.map((d) => [d.key, d.orders, d.revenue_cents, d.spend_cents])).toEqual([["cold", 1, 49900, 10000], ["warm", 1, 49900, 0], ["unclassified", 1, 0, 0]]);
    const warm = report({ filters: { destination: "warm" }, orders: [paid(), paid({ destination: "warm" })] });
    expect(warm.current.orders).toBe(1);
    expect(warm.by_destination).toHaveLength(1);
  });
});

describe("funnel", () => {
  const v = (...at: Array<number | null>): VisitorRow => ({ first_day: "2027-01-02", destination: "cold", service_class: "llc", utm_campaign: null, at });
  const H = 3_600_000;
  it("counts each visitor once at the furthest stage, even when a stage was skipped", () => {
    const f = funnel([v(0, H, 2 * H, null, null, null), v(0, null, null, 4 * H, 6 * H, null), v(0, null, null, null, null, null)], P);
    expect(f.map((s) => s.entered)).toEqual([3, 2, 2, 1, 1, 0]);
    expect(f[0]).toMatchObject({ progressed: 2, conversion: { part: 2, whole: 3 }, average_hours: 2.5 });
    expect(f[5].progressed).toBeNull();
  });
});

describe("the request", () => {
  it("accepts real dates and known filters only", () => {
    expect(readReportQuery({ ...P, destination: "cold", campaign: "Florida-LLC" })).toEqual({ period: P, filters: { destination: "cold", campaign: "florida-llc" } });
    for (const bad of [{}, { from: "2027-02-30", to: "2027-03-01" }, { from: P.to, to: P.from }, { from: "2020-01-01", to: P.to }, { ...P, destination: "hot" }, { ...P, service: "x" }]) expect(typeof readReportQuery(bad)).toBe("string");
    expect(previousPeriod(P)).toEqual({ from: "2026-12-25", to: "2026-12-31" });
  });
  const access = { url: "https://dash.example", anonKey: "anon", ownerEmail: "owner@example.invalid" };
  const req = (headers: Record<string, string>) => ({ header: (n: string) => headers[n.toLowerCase()] }) as unknown as express.Request;
  const answers = (body: unknown, ok = true) => vi.fn(async () => ({ ok, json: async () => body })) as unknown as typeof fetch;
  const token = { authorization: `Bearer ${"a".repeat(40)}` };
  it("answers the owner's own sign-in and nobody else's", async () => {
    expect(await reportAuthorized(req(token), access, answers({ email: "Owner@example.invalid", email_confirmed_at: "2026-01-01" }))).toBe(true);
    expect(await reportAuthorized(req(token), access, answers({ email: "other@example.invalid", email_confirmed_at: "2026-01-01" }))).toBe(false);
    expect(await reportAuthorized(req(token), access, answers({ email: "owner@example.invalid", email_confirmed_at: null }))).toBe(false);
    expect(await reportAuthorized(req(token), access, answers({}, false))).toBe(false);
    expect(await reportAuthorized(req(token), null, answers({ email: "owner@example.invalid", email_confirmed_at: "x" }))).toBe(false);
    expect(await reportAuthorized(req({}), access)).toBe(false);
    expect(dashboardAccess({ DASHBOARD_SUPABASE_URL: "https://x", DASHBOARD_SUPABASE_ANON_KEY: "k" })).toBeNull();
  });
});

describe("against the database", async () => {
  const { pool } = await import("../src/db/pool.js");
  const { reportsRouter } = await import("../src/routes/reports.js");
  const sessions: string[] = [];
  const events: string[] = [];
  let base = "";
  let close = () => {};
  const visitor = randomUUID();

  const filing = async (x: Record<string, unknown> = {}) => {
    const row = { current_stage: "complete", email: `${randomUUID()}@example.invalid`, utm_source: "google", utm_campaign: "report-test", first_destination: "cold", created_at: "2030-03-04T15:00:00Z", ...x };
    const cols = Object.keys(row);
    const { rows } = await pool.query(`INSERT INTO filing_sessions (${cols.join(",")}) VALUES (${cols.map((_, n) => `$${n + 1}`).join(",")}) RETURNING filing_session_id`, Object.values(row));
    sessions.push(rows[0].filing_session_id);
    return rows[0].filing_session_id as string;
  };
  const placeOrder = async (session: string, x: Record<string, unknown> = {}) => {
    const row = { filing_session_id: session, crm_intent: "x", product: "FASTTRACK", line_items: "[]", total_cents: 49900, checkout_status: "checkout_created", created_at: "2030-03-04T15:30:00Z", stripe_checkout_session_id: "cs_live_x", ...x };
    const cols = Object.keys(row);
    const { rows } = await pool.query(`INSERT INTO orders (${cols.join(",")}) VALUES (${cols.map((_, n) => `$${n + 1}`).join(",")}) RETURNING order_id`, Object.values(row));
    return rows[0].order_id as string;
  };
  const notice = async (orderId: string, type: string, object: unknown, livemode = true, at = "2030-03-05T15:00:00Z") => {
    const id = `evt_${randomUUID()}`;
    events.push(id);
    await pool.query("INSERT INTO stripe_webhook_events (id, type, order_id, payload, received_at) VALUES ($1, $2, $3, $4, $5)", [id, type, orderId, JSON.stringify({ livemode, data: { object } }), at]);
  };

  beforeAll(async () => {
    process.env.OPERATOR_API_KEY = "report-test-key";
    const app = express();
    app.use("/api/reports", reportCors);
    app.use(reportsRouter);
    const server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();

    const live = await placeOrder(await filing({ visitor_id: visitor }), { payment_status: "paid", authorized_at: "2030-03-04T16:00:00Z", captured_at: "2030-03-05T15:00:00Z", paid_at: "2030-03-05T15:00:00Z", proof_of_filing_at: "2030-03-06T16:00:00Z" });
    await notice(live, "payment_intent.succeeded", { amount_received: 49900 });
    await notice(live, "charge.refunded", { amount_refunded: 5000 });
    await notice(live, "charge.refunded", { amount_refunded: 9900 }, true, "2030-03-06T15:00:00Z");
    // A hold just before midnight in New York belongs to that New York day.
    await placeOrder(await filing({ first_destination: "warm" }), { payment_status: "authorized", authorized_at: "2030-03-08T04:30:00Z" });
    // Four kinds of test order, none of which may count.
    await placeOrder(await filing({ is_test: true }), { payment_status: "authorized", authorized_at: "2030-03-04T16:00:00Z" });
    await placeOrder(await filing({ current_stage: "qa_stripe_test" }), { payment_status: "authorized", authorized_at: "2030-03-04T16:00:00Z" });
    await placeOrder(await filing(), { payment_status: "authorized", authorized_at: "2030-03-04T16:00:00Z", stripe_checkout_session_id: "cs_test_abc" });
    const testMode = await placeOrder(await filing(), { payment_status: "paid", paid_at: "2030-03-05T15:00:00Z" });
    await notice(testMode, "payment_intent.succeeded", { amount_received: 49900 }, false);
    for (const [name, at, test] of [["landing_page_view", "2030-03-04T14:00:00Z", false], ["pricing_viewed", "2030-03-04T14:10:00Z", false], ["filing_started", "2030-03-04T14:20:00Z", false], ["landing_page_view", "2030-03-04T14:00:00Z", true]] as const) {
      await pool.query("INSERT INTO marketing_events (event_id, event_name, occurred_at, visitor_id, destination_class, utm_campaign, page_path, consent_analytics, is_test) VALUES ($1,$2,$3,$4,'cold','report-test','/lp/x',true,$5)", [randomUUID(), name, at, test ? randomUUID() : visitor, test]);
    }
  });
  afterAll(async () => {
    await pool.query("DELETE FROM stripe_webhook_events WHERE id = ANY($1)", [events]);
    await pool.query("DELETE FROM orders WHERE filing_session_id = ANY($1)", [sessions]);
    await pool.query("DELETE FROM filing_sessions WHERE filing_session_id = ANY($1)", [sessions]);
    await pool.query("DELETE FROM marketing_events WHERE utm_campaign = 'report-test'");
    close();
    delete process.env.OPERATOR_API_KEY;
  });
  const get = (query: string, headers: Record<string, string> = { "x-operator-key": "report-test-key" }) => fetch(`${base}/api/reports/marketing?${query}`, { headers });

  it("refuses anyone else, and sets no browser permission for other sites", async () => {
    const res = await get("from=2030-03-04&to=2030-03-08", { origin: "https://evil.test" });
    expect(res.status).toBe(401);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
  it("matches the records to the cent and leaves every test order out", async () => {
    const res = await get("from=2030-03-04&to=2030-03-07&campaign=report-test");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("@example.invalid");
    const r = JSON.parse(text);
    expect(r.current).toMatchObject({ orders: 2, paid_customers: 1, held_cents: 99800, waiting_cents: 49900, collected_cents: 49900, refunded_cents: 9900, revenue_cents: 40000, landing_views: 1 });
    expect(r.stripe_match).toMatchObject({ status: "matched", ours_cents: 49900, stripe_cents: 49900 });
    expect(r.by_destination.map((d: { key: string; orders: number }) => [d.key, d.orders])).toEqual([["cold", 1], ["warm", 1], ["unclassified", 0]]);
    expect(r.funnel.map((s: { entered: number }) => s.entered)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(r.fulfillment.average_hours_to_filed).toBe(48);
    expect(r.sources.find((s: { name: string }) => s.name === "Google Ads")).toMatchObject({ connected: false });
    // The warm hold was placed on the 7th in New York, though it was already the 8th in UTC.
    expect(((await (await get("from=2030-03-08&to=2030-03-08&campaign=report-test")).json()) as { current: { orders: number } }).current.orders).toBe(0);
  });
});
