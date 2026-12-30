import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { clickIdOrNull, domainOrNull, pathOrNull, tagOrNull } from "../src/marketing/clean.js";
import { readAttribution, saveAttribution } from "../src/marketing/attribution.js";
import { readEvent } from "../src/marketing/events.js";
import { alertNewLead, newLeadMessage } from "../src/marketing/newLeadAlert.js";

const NOW = new Date("2027-01-01T15:00:00Z");
const ID = "0b6f7a52-1f0a-4c39-9a55-0f6f1f7f3a11";
const event = (extra: Record<string, unknown> = {}) => ({ event_id: ID, event_name: "cta_clicked", ...extra });

describe("cleaning what a browser sends", () => {
  it("keeps campaign tags and drops personal or unsafe values", () => {
    expect(tagOrNull(" Florida-LLC-Nonresident ")).toBe("florida-llc-nonresident");
    expect(tagOrNull("campaign_123456789012")).toBe("campaign_123456789012");
    for (const bad of ["jo@example.com", "jo%40example.com", "+1 954 555 0100", "<script>", "", 7, null]) expect(tagOrNull(bad)).toBeNull();
  });
  it("keeps a path without its query, and a referrer's domain only", () => {
    expect(pathOrNull("/lp/international-founders?email=x")).toBe("/lp/international-founders");
    expect(pathOrNull("https://evil.test/x")).toBeNull();
    expect(domainOrNull("www.google.com")).toBe("www.google.com");
    expect(domainOrNull("https://www.google.com/search?q=me")).toBeNull();
    expect(clickIdOrNull("Cj0KCQiA_test-123")).toBe("Cj0KCQiA_test-123");
    expect(clickIdOrNull("a b c d e f g h")).toBeNull();
  });
});

describe("consent is enforced on the server too", () => {
  it("drops the click reference without a yes to advertising, and the visitor id without a yes to analytics", () => {
    const base = { click_id: "Cj0KCQiA_test-123", click_id_type: "gclid", visitor_id: ID, utm_term: "florida llc" };
    expect(readAttribution({ ...base, consent_ads: false, consent_analytics: false })).toMatchObject({ click_id: null, click_id_type: null, visitor_id: null, utm_term: "florida llc" });
    expect(readAttribution(base)).toMatchObject({ click_id: null, visitor_id: null, consent_ads: null });
    expect(readAttribution({ ...base, consent_ads: true, consent_analytics: true })).toMatchObject({ click_id: "Cj0KCQiA_test-123", click_id_type: "gclid", visitor_id: ID });
    expect(readEvent(event({ visitor_id: ID, visit_id: ID }), NOW)).toMatchObject({ visitor_id: null, visit_id: null, consent_analytics: false });
    expect(readEvent(event({ visitor_id: ID, consent_analytics: true }), NOW)).toMatchObject({ visitor_id: ID });
  });
});

describe("events a browser may report", () => {
  it("refuses money events and unknown names", () => {
    for (const name of ["payment_success", "payment_authorized", "payment_refunded", "checkout_started", "purchase", "anything"]) {
      expect(readEvent(event({ event_name: name }), NOW)).toBeNull();
    }
    expect(readEvent({ ...event(), event_id: "not-an-id" }, NOW)).toBeNull();
  });
  it("uses the server's time when a browser clock is far off, and unclassified when no label came", () => {
    expect(readEvent(event({ occurred_at: "2020-01-01T00:00:00Z" }), NOW)?.occurred_at).toEqual(NOW);
    expect(readEvent(event({ occurred_at: "2027-01-01T14:55:00Z" }), NOW)?.occurred_at.toISOString()).toBe("2027-01-01T14:55:00.000Z");
    expect(readEvent(event({ destination_class: "hot" }), NOW)?.destination_class).toBe("unclassified");
  });
});

describe("new lead alert", () => {
  const lead = { filingSessionId: ID, fullName: "Ana Example", email: "ana@company.example", companyName: "ANA LLC", source: "google", campaign: "florida-llc-nonresident", destination: "cold" };
  it("leaves contact details out when alerts would go to the server log", () => {
    const { body } = newLeadMessage(lead, false);
    expect(body).not.toContain("ana@");
    expect(body).not.toContain("Ana Example");
    expect(newLeadMessage(lead, true).body).toContain("ana@company.example");
  });
  it("can be switched off, and marks test entries", async () => {
    const alert = vi.fn(async () => undefined);
    await alertNewLead(lead, { alert, env: { NEW_LEAD_ALERTS: "off" } });
    expect(alert).not.toHaveBeenCalled();
    await alertNewLead({ ...lead, isTest: true }, { alert, env: {} });
    expect(alert.mock.calls[0][0 as never]).toContain("[TEST]");
  });
});

it("a failed save of the source is swallowed, so a filing is never lost to it", async () => {
  const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const broken = { query: async () => { throw new Error('column "utm_term" does not exist'); } } as never;
  expect(await saveAttribution(broken, ID, { utm_term: "x" })).toBe(false);
  quiet.mockRestore();
});

/** Real PostgreSQL with 0046 applied (like syncWorker.integration.test.ts, needs DATABASE_URL). */
describe.skipIf(!process.env.DATABASE_URL)("against the database", () => {
  let pool: typeof import("../src/db/pool.js")["pool"];
  let base = "";
  let server: import("node:http").Server;
  const sessions: string[] = [];
  const events: string[] = [];

  beforeAll(async () => {
    process.env.NEW_LEAD_ALERTS = "off";
    ({ pool } = await import("../src/db/pool.js"));
    const { sessionRouter } = await import("../src/routes/session.js");
    const { marketingEventsRouter } = await import("../src/routes/marketingEvents.js");
    const app = express();
    app.use(express.json(), sessionRouter, marketingEventsRouter);
    server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await pool.query("DELETE FROM marketing_events WHERE event_id = ANY($1::uuid[])", [events.splice(0)]);
    const ids = sessions.splice(0);
    await pool.query("DELETE FROM crm_sync_queue WHERE filing_session_id = ANY($1::uuid[])", [ids]);
    await pool.query("DELETE FROM filing_events WHERE filing_session_id = ANY($1::uuid[])", [ids]);
    await pool.query("DELETE FROM filing_sessions WHERE filing_session_id = ANY($1::uuid[])", [ids]);
  });
  afterAll(() => server?.close());

  const post = (path: string, body: unknown) =>
    fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  it("stores an event sent twice once, and answers 204 either way", async () => {
    const id = randomUUID();
    events.push(id);
    const body = { events: [event({ event_id: id, page_path: "/lp/international-founders", detail: "hero" }), event({ event_id: randomUUID(), event_name: "payment_success" })] };
    expect((await post("/api/events", body)).status).toBe(204);
    expect((await post("/api/events", body)).status).toBe(204);
    const { rows } = await pool.query("SELECT event_name, detail FROM marketing_events WHERE event_id = $1", [id]);
    expect(rows).toEqual([{ event_name: "cta_clicked", detail: "hero" }]);
    expect((await pool.query("SELECT count(*)::int n FROM marketing_events WHERE event_name = 'payment_success'")).rows[0].n).toBe(0);
  });

  it("keeps the first source of a filing when a later save carries another", async () => {
    const stage = async (id: string | undefined, attribution: unknown) => {
      const res = await post("/api/session/stage", { filing_session_id: id, stage: "complete", email: "t@example.invalid", utm_source: "google", attribution });
      expect(res.status).toBe(200);
      return ((await res.json()) as { filing_session_id: string }).filing_session_id;
    };
    const id = await stage(undefined, { first_destination: "cold", utm_term: "florida llc", landing_path: "/lp/international-founders" });
    sessions.push(id);
    const read = async () => (await pool.query("SELECT first_destination, utm_term, landing_path, click_id, visitor_id FROM filing_sessions WHERE filing_session_id = $1", [id])).rows[0];
    await vi.waitFor(async () => expect((await read()).first_destination).toBe("cold"));
    await stage(id, { first_destination: "warm", utm_term: "other", visitor_id: "garbage" });
    await new Promise((r) => setTimeout(r, 150));
    expect(await read()).toEqual({ first_destination: "cold", utm_term: "florida llc", landing_path: "/lp/international-founders", click_id: null, visitor_id: null });
    const { rows } = await pool.query("SELECT payload FROM filing_events WHERE filing_session_id = $1", [id]);
    expect(rows[0].payload.attribution).toBeUndefined();
  });
});
