import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { newDb } from "pg-mem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DATABASE_URL ??= "postgres://unused.invalid/none";
});

import { mountTelnyxFaxWebhook, TELNYX_FAX_WEBHOOK_PATH } from "../src/routes/webhooksTelnyxFax.js";
import { createEinFaxesRouter } from "../src/routes/einFaxes.js";
import {
  MAX_ALERT_ATTEMPTS,
  MAX_DELETE_ATTEMPTS,
  MAX_DOWNLOAD_ATTEMPTS,
  STALLED_AFTER_MS,
  logFax,
  runEinFaxSweepOnce,
  type EinFaxDeps,
} from "../src/ein/einFaxInbound.js";
import { telnyxFaxConfig, telnyxFaxStartupMessages, telnyxFaxSweepIntervalMs } from "../src/telnyx/config.js";
import { createTelnyxFaxApi, downloadFaxPdf, TelnyxFaxError, type FetchLike } from "../src/telnyx/faxApi.js";
import { parseTelnyxPublicKey, verifyTelnyxSignature } from "../src/telnyx/signature.js";
import { assembleSs4Section, recordIdCheck, runSs4AssemblyOnce } from "../src/ein/ss4Section.js";
import { looksLikeTaxNumber } from "../src/ein/ss4Answers.js";
import { ss4StandardAnswers } from "../src/ein/ss4StandardAnswers.js";

/**
 * A6Y2-T195: receiving the IRS EIN fax at POST /webhooks/telnyx-fax, with the
 * real SQL of migrations 0043 and 0044 in pg-mem (minus RLS, which pg-mem cannot
 * run). Telnyx is never called: a throwaway Ed25519 key pair signs the fixtures,
 * and every Telnyx and media request goes to a mocked fetch. Fictional data only:
 * the one real number is our own fax line, +19542506689.
 */

// ── fixtures ──────────────────────────────────────────────────────────────

const CONNECTION_ID = "3104407973175231735";
const OUR_FAX = "+19542506689";
const SENDER = "+15555550123"; // fictional (555-01xx)
const API_KEY = "KEY_fictional_test_value_0123456789abcdef";
const FAX_1 = "0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0";
const FAX_2 = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const MEDIA = "https://media.example.test/fax/original.pdf?X-Amz-Signature=fictionalsig";
const FRESH_MEDIA = "https://media.example.test/fax/fresh.pdf?X-Amz-Signature=fictionalsig2";
/** Built at run time so no EIN-shaped string sits in this file. */
const FAKE_EIN = ["98", "7654321"].join("-");
const PDF = Buffer.from(`%PDF-1.4\n% fictional IRS CP 575 notice for tests\nEIN ${FAKE_EIN}\n%%EOF\n`, "latin1");

const NOW = new Date("2026-11-30T15:00:00Z");
const NOW_S = Math.floor(NOW.getTime() / 1000);

const S1 = "11111111-1111-4111-8111-111111111111";
const O1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const O2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
const O3 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";

const keys = generateKeyPairSync("ed25519");
const RAW_PUBLIC_B64 = (keys.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(12).toString("base64");
const DER_PUBLIC_B64 = (keys.publicKey.export({ format: "der", type: "spki" }) as Buffer).toString("base64");
const PRIVATE_PEM = keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const other = generateKeyPairSync("ed25519");

function env(over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    TELNYX_PUBLIC_KEY: RAW_PUBLIC_B64,
    TELNYX_FAX_CONNECTION_ID: CONNECTION_ID,
    TELNYX_FAX_FROM_NUMBER: OUR_FAX,
    TELNYX_API_KEY: API_KEY,
    ...over,
  } as NodeJS.ProcessEnv;
}

function event(eventType: string, payload: Record<string, unknown> = {}, id: string = randomUUID()) {
  const status: Record<string, string> = {
    "fax.receiving.started": "receiving",
    "fax.media.processing.started": "media.processing",
    "fax.received": "received",
    "fax.failed": "failed",
  };
  return {
    data: {
      event_type: eventType,
      id,
      occurred_at: "2026-11-30T14:59:50.123456Z",
      payload: {
        connection_id: CONNECTION_ID,
        direction: "inbound",
        fax_id: FAX_1,
        from: SENDER,
        to: OUR_FAX,
        status: status[eventType] ?? "unknown",
        user_id: "fictional-user-0001",
        caller_id: SENDER,
        ...(eventType === "fax.received"
          ? { media_url: MEDIA, page_count: 1, partial_content: false, call_duration_secs: 42 }
          : eventType === "fax.media.processing.started"
            ? { page_count: 1 }
            : eventType === "fax.failed"
              ? { failure_reason: "sender_call_dropped" }
              : {}),
        ...payload,
      },
      record_type: "event",
    },
    meta: { attempt: 1, delivered_to: "https://llc-data-spine.onrender.com/webhooks/telnyx-fax" },
  };
}

function signBody(body: string, ts: string, key: KeyObject = keys.privateKey): string {
  return sign(null, Buffer.concat([Buffer.from(`${ts}|`), Buffer.from(body)]), key).toString("base64");
}

// ── database ─────────────────────────────────────────────────────────────

const BASE = `
  CREATE TABLE filing_sessions (filing_session_id uuid PRIMARY KEY, filing_data jsonb, phone text, country text);
  CREATE TABLE orders (
    order_id uuid PRIMARY KEY, filing_session_id uuid NOT NULL, product text NOT NULL DEFAULT 'florida_llc',
    line_items jsonb NOT NULL, payment_status text NOT NULL, sunbiz_filing_date date
  );
`;

function migration(file: string): string {
  const sql = readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8")
    .replace(/^--.*$/gm, "")
    .replace(/ALTER TABLE \w+ ENABLE ROW LEVEL SECURITY;/g, "")
    .replace(/COMMENT ON COLUMN[\s\S]*?';/g, "");
  // 0044 drops the ss4_status CHECK by the exact name 0043 gives it, with no IF
  // EXISTS. Hold the two files to that name, so a rename in either fails here.
  if (file.startsWith("0043") && !/ss4_status text\s+CONSTRAINT orders_ss4_status_check CHECK \(/.test(sql)) {
    throw new Error("0043 must name the ss4_status CHECK orders_ss4_status_check (0044 drops it by that name)");
  }
  if (file.startsWith("0044") && !/DROP CONSTRAINT orders_ss4_status_check;/.test(sql)) {
    throw new Error("0044 must drop orders_ss4_status_check by name, without IF EXISTS");
  }
  return sql;
}

async function newPool(o: { without0044?: boolean } = {}) {
  const db = newDb();
  const { Pool } = db.adapters.createPg();
  const pool = new Pool();
  await pool.query(BASE);
  await pool.query(migration("0043_orders_ss4_section.sql"));
  if (!o.without0044) await pool.query(migration("0044_ein_faxes.sql"));
  return pool;
}

type TestPool = Awaited<ReturnType<typeof newPool>>;

async function addOrder(pool: TestPool, orderId: string, ss4Status: string | null) {
  await pool.query(`INSERT INTO filing_sessions (filing_session_id, filing_data) VALUES ($1, '{}') ON CONFLICT DO NOTHING`, [S1]);
  await pool.query(
    `INSERT INTO orders (order_id, filing_session_id, line_items, payment_status, ss4_status, ss4_status_history)
     VALUES ($1, $2, '[{"offer_code":"FASTTRACK"}]', 'paid', $3, $4)`,
    [orderId, S1, ss4Status, JSON.stringify(ss4Status ? [{ status: "signed", at: "2026-11-28T15:00:00.000Z" }, { status: ss4Status, at: "2026-11-29T15:00:00.000Z" }] : null)],
  );
}

async function order(pool: TestPool, orderId: string) {
  const { rows } = await pool.query(`SELECT ss4_status, ss4_status_history FROM orders WHERE order_id = $1`, [orderId]);
  const h = rows[0].ss4_status_history;
  return { ss4_status: rows[0].ss4_status as string | null, history: typeof h === "string" ? JSON.parse(h) : h };
}

async function fax(pool: TestPool, faxId: string = FAX_1) {
  const { rows } = await pool.query(`SELECT * FROM ein_faxes WHERE fax_id = $1`, [faxId]);
  return rows[0] as Record<string, any> | undefined;
}

async function count(pool: TestPool, table: string): Promise<number> {
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ${table}`);
  return Number(rows[0].n);
}

// ── mocked Telnyx ────────────────────────────────────────────────────────

interface Call {
  method: string;
  url: string;
  auth: string | null;
}

function telnyxMock(opts: { media?: (url: string) => Response; deleteStatus?: number; refreshUrl?: string } = {}) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (input: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    calls.push({ method, url: input, auth: headers.get("authorization") });
    if (input.startsWith("https://media.example.test/")) {
      return opts.media ? opts.media(input) : new Response(PDF, { status: 200, headers: { "Content-Type": "application/pdf" } });
    }
    const m = /^https:\/\/api\.telnyx\.com\/v2\/faxes\/([^/]+)(\/actions\/refresh)?$/.exec(input);
    if (!m) throw new Error(`unexpected request in test: ${method}`);
    if (method === "POST" && m[2]) return new Response(JSON.stringify({ data: { result: "ok" } }), { status: 200 });
    if (method === "GET") return new Response(JSON.stringify({ data: { id: m[1], record_type: "fax", media_url: opts.refreshUrl ?? FRESH_MEDIA } }), { status: 200 });
    if (method === "DELETE") return new Response(null, { status: opts.deleteStatus ?? 204 });
    throw new Error(`unexpected request in test: ${method}`);
  });
  return { fetch: fetch as unknown as FetchLike & typeof fetch, calls };
}

// ── harness ──────────────────────────────────────────────────────────────

const OPERATOR_KEY = "op-fictional-key-for-tests";
const servers: http.Server[] = [];
let logs: string[] = [];

beforeEach(() => {
  logs = [];
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
      logs.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
    });
  }
  process.env.OPERATOR_API_KEY = OPERATOR_KEY;
});

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.OPERATOR_API_KEY;
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

/** Makes the next query whose SQL matches `pattern` throw once (a crash or a lost connection at that point). */
type FailOnce = (pattern: RegExp) => void;

interface Harness {
  pool: TestPool;
  base: string;
  calls: Call[];
  telnyxFetch: FetchLike;
  failOnce: FailOnce;
  alerts: Array<{ subject: string; body: string }>;
  tasks: Array<() => Promise<void>>;
  deps: EinFaxDeps;
  clock: { now: Date };
  send: (body: unknown, o?: { ts?: string; sig?: string | null; tsHeader?: string | null; rawOverride?: string; key?: KeyObject }) => Promise<{ status: number; json: any }>;
  flush: () => Promise<void>;
}

async function setup(
  o: {
    env?: NodeJS.ProcessEnv;
    telnyx?: Parameters<typeof telnyxMock>[0];
    pool?: TestPool;
    noApi?: boolean;
    /** What the mocked sendOpsAlert returns (or throws), per call number (0-based). Default: delivered. */
    alertResult?: (call: number) => unknown;
  } = {},
): Promise<Harness> {
  const pool = o.pool ?? (await newPool());
  const failing: RegExp[] = [];
  const failOnce: FailOnce = (pattern) => failing.push(pattern);
  // deps.db: the pool, with one-shot failures injected on matching statements.
  const db = {
    query: ((sql: string, params?: unknown[]) => {
      const i = failing.findIndex((re) => re.test(sql));
      if (i >= 0) {
        failing.splice(i, 1);
        return Promise.reject(Object.assign(new Error("injected failure"), { code: "08006" }));
      }
      return pool.query(sql, params);
    }) as TestPool["query"],
    connect: () => pool.connect(),
  } as unknown as EinFaxDeps["db"];
  const config = telnyxFaxConfig(o.env ?? env());
  const { fetch: telnyxFetch, calls } = telnyxMock(o.telnyx);
  const alerts: Harness["alerts"] = [];
  const tasks: Harness["tasks"] = [];
  const clock = { now: NOW };
  let alertCalls = 0;
  const deps: EinFaxDeps = {
    db,
    api: o.noApi ? null : createTelnyxFaxApi({ apiKey: config.apiKey, fetch: telnyxFetch }),
    download: (url) => downloadFaxPdf(url, { fetch: telnyxFetch }),
    alert: async (subject, body) => {
      const n = alertCalls++;
      const result = o.alertResult ? o.alertResult(n) : { channel: "log", ok: true };
      if (result instanceof Error) throw result;
      // Only delivered alerts reach Damian; the test records those.
      if ((result as { ok?: boolean }).ok !== false) alerts.push({ subject, body });
      return result;
    },
    now: () => clock.now,
  };
  const app = express();
  // The same mount index.ts uses (raw body on the webhook path only, before express.json()).
  mountTelnyxFaxWebhook(app, { config, fax: deps, schedule: (t) => tasks.push(t), nowMs: () => clock.now.getTime() });
  app.use(express.json());
  app.use(createEinFaxesRouter({ db: pool, now: () => clock.now }));
  const server = app.listen(0);
  servers.push(server);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const send: Harness["send"] = async (body, s = {}) => {
    const raw = s.rawOverride ?? JSON.stringify(body);
    const ts = s.ts ?? String(Math.floor(clock.now.getTime() / 1000));
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const sig = s.sig === undefined ? signBody(JSON.stringify(body), ts, s.key) : s.sig;
    if (sig !== null) headers["telnyx-signature-ed25519"] = sig;
    const tsHeader = s.tsHeader === undefined ? ts : s.tsHeader;
    if (tsHeader !== null) headers["telnyx-timestamp"] = tsHeader;
    const res = await fetch(`${base}/webhooks/telnyx-fax`, { method: "POST", headers, body: raw });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  const flush = async () => {
    while (tasks.length) await tasks.shift()!();
  };
  return { pool, base, calls, telnyxFetch, failOnce, alerts, tasks, deps, clock, send, flush };
}

const op = (h: Harness, path: string, init: RequestInit = {}, key: string | null = OPERATOR_KEY) =>
  fetch(`${h.base}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...(key ? { "x-operator-key": key } : {}), ...(init.headers ?? {}) },
  });

// ── signature and key handling ───────────────────────────────────────────

describe("Telnyx signature verification", () => {
  const body = Buffer.from(JSON.stringify(event("fax.received")));
  const ts = String(NOW_S);

  it("accepts the raw 32-byte key, the 44-byte DER key and PEM", () => {
    const sig = signBody(body.toString(), ts);
    for (const k of [RAW_PUBLIC_B64, DER_PUBLIC_B64, keys.publicKey.export({ format: "pem", type: "spki" }).toString()]) {
      expect(() => verifyTelnyxSignature(body, sig, ts, parseTelnyxPublicKey(k), NOW.getTime())).not.toThrow();
    }
  });

  it("verifies the raw bytes, not re-serialized JSON", () => {
    const spaced = Buffer.from(JSON.stringify(event("fax.received"), null, 2));
    const sig = signBody(spaced.toString(), ts);
    expect(() => verifyTelnyxSignature(spaced, sig, ts, parseTelnyxPublicKey(RAW_PUBLIC_B64), NOW.getTime())).not.toThrow();
    const reserialized = Buffer.from(JSON.stringify(JSON.parse(spaced.toString())));
    expect(() => verifyTelnyxSignature(reserialized, sig, ts, parseTelnyxPublicKey(RAW_PUBLIC_B64), NOW.getTime())).toThrow();
  });

  it("refuses unusable keys without repeating their value", () => {
    const x25519 = generateKeyPairSync("x25519").publicKey;
    const bad = [
      undefined,
      "",
      "not base64!",
      Buffer.alloc(31, 7).toString("base64"),
      (x25519.export({ format: "der", type: "spki" }) as Buffer).toString("base64"),
      x25519.export({ format: "pem", type: "spki" }).toString(),
    ];
    for (const v of bad) {
      let message = "";
      try {
        parseTelnyxPublicKey(v);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toMatch(/TELNYX_PUBLIC_KEY/);
      if (v) expect(message).not.toContain(v.trim().slice(0, 12));
    }
  });

  it("refuses a wrong signature, a wrong-length signature, and timestamps more than 5 minutes off", () => {
    const key = parseTelnyxPublicKey(RAW_PUBLIC_B64);
    expect(() => verifyTelnyxSignature(body, signBody(body.toString(), ts, other.privateKey), ts, key, NOW.getTime())).toThrow(/verification failed/);
    expect(() => verifyTelnyxSignature(body, Buffer.alloc(32).toString("base64"), ts, key, NOW.getTime())).toThrow(/malformed/);
    expect(() => verifyTelnyxSignature(body, signBody(body.toString(), ts), "12.5", key, NOW.getTime())).toThrow(/malformed/);
    for (const off of [301, -301]) {
      const t = String(NOW_S + off);
      expect(() => verifyTelnyxSignature(body, signBody(body.toString(), t), t, key, NOW.getTime())).toThrow(/tolerance/);
    }
    const edge = String(NOW_S - 300);
    expect(() => verifyTelnyxSignature(body, signBody(body.toString(), edge), edge, key, NOW.getTime())).not.toThrow();
  });
});

describe("startup without TELNYX_PUBLIC_KEY (the service keeps running; the webhook refuses everything)", () => {
  it("reports a clear startup error naming the variable", () => {
    const msg = telnyxFaxStartupMessages(telnyxFaxConfig(env({ TELNYX_PUBLIC_KEY: undefined })));
    expect(msg.error).toMatch(/STARTUP ERROR: TELNYX_PUBLIC_KEY is not set/);
    expect(msg.error).toMatch(/refuses every request \(503\)/);
    const garbled = telnyxFaxStartupMessages(telnyxFaxConfig(env({ TELNYX_PUBLIC_KEY: "AAAA" })));
    expect(garbled.error).toMatch(/TELNYX_PUBLIC_KEY/);
    expect(telnyxFaxStartupMessages(telnyxFaxConfig(env())).error).toBeNull();
    expect(telnyxFaxStartupMessages(telnyxFaxConfig(env({ TELNYX_API_KEY: undefined }))).warning).toMatch(/TELNYX_API_KEY is not set/);
  });

  it("answers 503 to every request, signed or not, and stores nothing", async () => {
    for (const e of [env({ TELNYX_PUBLIC_KEY: undefined }), env({ TELNYX_FAX_CONNECTION_ID: "" }), env({ TELNYX_FAX_FROM_NUMBER: "9542506689" })]) {
      const h = await setup({ env: e });
      expect((await h.send(event("fax.received"))).status).toBe(503);
      expect((await h.send(event("fax.received"), { sig: null, tsHeader: null })).status).toBe(503);
      expect(h.tasks).toHaveLength(0);
      expect(await count(h.pool, "telnyx_fax_events")).toBe(0);
      expect(await count(h.pool, "ein_faxes")).toBe(0);
      expect(h.calls).toHaveLength(0);
    }
  });
});

// ── brief section F ──────────────────────────────────────────────────────

describe("F1: a valid signed fax.received", () => {
  it("fetches the PDF from the mocked URL, stores it, records the event, deletes it at Telnyx and alerts", async () => {
    const h = await setup();
    await addOrder(h.pool, O1, "awaiting_ein");
    expect((await h.send(event("fax.receiving.started"))).status).toBe(200);
    expect((await h.send(event("fax.media.processing.started"))).status).toBe(200);
    expect((await fax(h.pool))!.status).toBe("media_processing");

    const res = await h.send(event("fax.received"));
    expect(res).toEqual({ status: 200, json: { received: true } });
    // Acknowledged before anything was downloaded.
    expect(h.calls).toHaveLength(0);
    expect((await fax(h.pool))!.status).toBe("pending_download");
    await h.flush();

    const f = (await fax(h.pool))!;
    // Stored, never linked automatically, even with exactly one order waiting.
    expect(f.status).toBe("unmatched");
    expect(Buffer.compare(f.pdf_bytes, PDF)).toBe(0);
    expect(f.byte_size).toBe(PDF.length);
    expect(f.sha256).toBe(createHash("sha256").update(PDF).digest("hex"));
    expect(f.storage_path).toBe(`ein_faxes/${FAX_1}`);
    expect(f.from_number).toBe(SENDER);
    expect(f.to_number).toBe(OUR_FAX);
    expect(f.page_count).toBe(1);
    expect(f.partial_content).toBe(false);
    expect(new Date(f.received_at).toISOString()).toBe("2026-11-30T14:59:50.123Z");
    expect(f.order_id).toBeNull();
    expect(f.match_result).toBe("awaiting_approval");
    expect(f.match_candidates).toBe(1);
    expect(f.telnyx_deleted_at).not.toBeNull();
    // The link itself is never stored.
    expect(JSON.stringify(f)).not.toContain("media.example.test");

    const events = (await h.pool.query(`SELECT * FROM telnyx_fax_events ORDER BY event_type`)).rows;
    expect(events.map((e: { event_type: string }) => e.event_type)).toEqual(["fax.media.processing.started", "fax.received", "fax.receiving.started"]);
    expect(events.every((e: { processed_at: unknown; fax_id: string }) => e.processed_at && e.fax_id === FAX_1)).toBe(true);
    expect(Object.keys(events[0]).sort()).toEqual(["event_id", "event_type", "fax_id", "occurred_at", "processed_at", "received_at", "result"]);

    expect(h.calls.map((c) => `${c.method} ${c.url.split("?")[0]}`)).toEqual([
      "GET https://media.example.test/fax/original.pdf",
      `DELETE https://api.telnyx.com/v2/faxes/${FAX_1}`,
    ]);
    expect(h.calls[0].auth).toBeNull(); // the signed link gets no Authorization header
    expect(h.calls[1].auth).toBe(`Bearer ${API_KEY}`);

    expect(h.alerts).toHaveLength(1);
    expect(h.alerts[0].subject).toBe("EIN fax received: awaiting your approval");
    expect(h.alerts[0].body).not.toContain(O1);
    const o = await order(h.pool, O1);
    expect(o.ss4_status).toBe("awaiting_ein");
    expect(o.history).toHaveLength(2);
  });
});

describe("F2: requests that fail the signature or timestamp checks", () => {
  it("answers 401 and stores nothing", async () => {
    const h = await setup();
    const ev = event("fax.received");
    const old = String(NOW_S - 301);
    const cases = [
      { sig: signBody(JSON.stringify(ev), String(NOW_S), other.privateKey) }, // wrong key
      { rawOverride: JSON.stringify({ ...ev, meta: { attempt: 2 } }) }, // body changed after signing
      { sig: null }, // no signature header
      { tsHeader: null }, // no timestamp header
      { sig: null, tsHeader: null },
      { ts: old, tsHeader: old }, // signed 301 s ago
      { tsHeader: String(NOW_S + 1) }, // timestamp not the one signed
      { sig: "not-base64!!" },
    ];
    for (const c of cases) expect((await h.send(ev, c)).status).toBe(401);
    expect(await count(h.pool, "telnyx_fax_events")).toBe(0);
    expect(await count(h.pool, "ein_faxes")).toBe(0);
    expect(h.tasks).toHaveLength(0);
    expect(h.calls).toHaveLength(0);
    expect(h.alerts).toHaveLength(0);
  });
});

describe("F3: the same event id twice", () => {
  it("is processed once", async () => {
    const h = await setup();
    const ev = event("fax.received", {}, "e0000000-0000-4000-8000-000000000001");
    expect((await h.send(ev)).json).toEqual({ received: true });
    expect((await h.send(ev)).json).toEqual({ received: true, duplicate: true });
    await h.flush();
    expect((await h.send(ev)).json).toEqual({ received: true, duplicate: true });
    await h.flush();
    expect(await count(h.pool, "telnyx_fax_events")).toBe(1);
    expect(h.calls.filter((c) => c.url.startsWith("https://media.example.test/"))).toHaveLength(1);
    expect(h.calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
    expect(h.alerts).toHaveLength(1);
  });

  it("a second fax.received for a stored fax (new event id) changes nothing", async () => {
    const h = await setup();
    await h.send(event("fax.received"));
    await h.flush();
    expect((await h.send(event("fax.received"))).status).toBe(200);
    await h.flush();
    expect(h.calls.filter((c) => c.url.startsWith("https://media.example.test/"))).toHaveLength(1);
    expect(h.alerts).toHaveLength(1);
  });
});

describe("F4: a wrong connection_id or a wrong 'to' number", () => {
  it("is acknowledged (200) as a foreign event and nothing is stored", async () => {
    const h = await setup();
    for (const payload of [{ connection_id: "9999999999999999999" }, { to: "+15555550199" }, { connection_id: undefined }, { to: undefined }]) {
      const res = await h.send(event("fax.received", payload));
      expect(res).toEqual({ status: 200, json: { received: true, ignored: "foreign_event" } });
    }
    expect(await count(h.pool, "telnyx_fax_events")).toBe(0);
    expect(await count(h.pool, "ein_faxes")).toBe(0);
    expect(h.tasks).toHaveLength(0);
    expect(h.calls).toHaveLength(0);
    expect(logs.some((l) => l.includes('"status":"foreign event"'))).toBe(true);
  });
});

describe("F5: an expired link", () => {
  it("calls the refresh endpoint, reads the fresh link and retries once", async () => {
    const h = await setup({
      telnyx: { media: (url) => (url.includes("original.pdf") ? new Response("<Error>Request has expired</Error>", { status: 403 }) : new Response(PDF, { status: 200 })) },
    });
    await h.send(event("fax.received"));
    await h.flush();
    expect(h.calls.map((c) => `${c.method} ${c.url.split("?")[0]}`)).toEqual([
      "GET https://media.example.test/fax/original.pdf",
      `POST https://api.telnyx.com/v2/faxes/${FAX_1}/actions/refresh`,
      `GET https://api.telnyx.com/v2/faxes/${FAX_1}`,
      "GET https://media.example.test/fax/fresh.pdf",
      `DELETE https://api.telnyx.com/v2/faxes/${FAX_1}`,
    ]);
    expect(h.calls[1].auth).toBe(`Bearer ${API_KEY}`);
    expect(h.calls[3].auth).toBeNull();
    const f = (await fax(h.pool))!;
    expect(f.status).toBe("unmatched");
    expect(Buffer.compare(f.pdf_bytes, PDF)).toBe(0);
    expect(f.download_attempts).toBe(1);
  });
});

describe("F6: partial_content true", () => {
  it("is stored as partial, not matched, and alerted", async () => {
    const h = await setup();
    await addOrder(h.pool, O1, "awaiting_ein");
    await h.send(event("fax.received", { partial_content: true }));
    await h.flush();
    const f = (await fax(h.pool))!;
    expect(f.status).toBe("partial");
    expect(f.partial_content).toBe(true);
    expect(f.order_id).toBeNull();
    expect(f.match_result).toBe("partial_not_matched");
    expect((await order(h.pool, O1)).ss4_status).toBe("awaiting_ein");
    expect(h.alerts.map((a) => a.subject)).toEqual(["EIN fax received: partial, check manually"]);
  });
});

describe("F7: no fax is ever linked automatically (Damian, 30 Nov 2026)", () => {
  it("one order awaiting an EIN: the fax is stored unmatched and the order does not move", async () => {
    const h = await setup();
    await addOrder(h.pool, O1, "awaiting_ein");
    await addOrder(h.pool, O2, "signed");
    await addOrder(h.pool, O3, null);
    await h.send(event("fax.received"));
    await h.flush();
    expect((await fax(h.pool))!).toMatchObject({ status: "unmatched", order_id: null, match_result: "awaiting_approval", match_candidates: 1 });
    const o = await order(h.pool, O1);
    expect(o.ss4_status).toBe("awaiting_ein");
    expect(o.history.map((e: { status: string }) => e.status)).not.toContain("ein_fax_received");
    expect((await order(h.pool, O2)).ss4_status).toBe("signed");
    expect(h.alerts.map((a) => a.subject)).toEqual(["EIN fax received: awaiting your approval"]);
    expect(h.alerts[0].body).toContain("no fax is linked to an order without your approval");
    expect(h.alerts[0].body).toContain("Orders awaiting an EIN when it was stored: 1.");
  });

  it("no order awaiting an EIN: stored unmatched", async () => {
    const h = await setup();
    await addOrder(h.pool, O2, "signed");
    await h.send(event("fax.received"));
    await h.flush();
    expect((await fax(h.pool))!).toMatchObject({ status: "unmatched", order_id: null, match_result: "awaiting_approval", match_candidates: 0 });
    expect(h.alerts[0].body).toContain("Orders awaiting an EIN when it was stored: 0.");
  });

  it("two orders awaiting an EIN: stored unmatched, and neither order moves", async () => {
    const h = await setup();
    await addOrder(h.pool, O1, "awaiting_ein");
    await addOrder(h.pool, O2, "awaiting_ein");
    await h.send(event("fax.received"));
    await h.flush();
    expect((await fax(h.pool))!).toMatchObject({ status: "unmatched", match_result: "awaiting_approval", match_candidates: 2 });
    expect((await order(h.pool, O1)).ss4_status).toBe("awaiting_ein");
    expect((await order(h.pool, O2)).ss4_status).toBe("awaiting_ein");
  });

  it("two faxes, one waiting order: both stored unmatched, the order untouched", async () => {
    const h = await setup();
    await addOrder(h.pool, O1, "awaiting_ein");
    await h.send(event("fax.received"));
    await h.send(event("fax.received", { fax_id: FAX_2 }));
    await h.flush();
    expect((await fax(h.pool, FAX_1))!).toMatchObject({ status: "unmatched", order_id: null });
    expect((await fax(h.pool, FAX_2))!).toMatchObject({ status: "unmatched", order_id: null });
    expect((await order(h.pool, O1)).ss4_status).toBe("awaiting_ein");
  });

  it("storing a fax never writes to orders: only the operator link route does", async () => {
    const h = await setup();
    await addOrder(h.pool, O1, "awaiting_ein");
    const writes: string[] = [];
    const ORDER_WRITE = /\b(UPDATE|INSERT\s+INTO|DELETE\s+FROM)\s+orders\b/i;
    const watch = (sql: unknown) => {
      if (typeof sql === "string" && ORDER_WRITE.test(sql)) writes.push(sql);
    };
    const realDb = h.deps.db;
    const realConnect = h.pool.connect.bind(h.pool);
    (h.deps as { db: EinFaxDeps["db"] }).db = {
      query: ((sql: string, params?: unknown[]) => {
        watch(sql);
        return realDb.query(sql, params);
      }) as EinFaxDeps["db"]["query"],
      connect: async () => {
        const client = await realConnect();
        const q = client.query.bind(client);
        (client as { query: unknown }).query = (sql: string, params?: unknown[]) => {
          watch(sql);
          return q(sql, params);
        };
        return client;
      },
    } as EinFaxDeps["db"];
    await h.send(event("fax.received"));
    await h.flush();
    expect((await fax(h.pool))!.status).toBe("unmatched");
    expect(writes).toEqual([]);
  });
});

describe("F8: fax.failed", () => {
  it("records the failure reason and alerts with the reason code only", async () => {
    const h = await setup();
    await h.send(event("fax.receiving.started"));
    expect((await h.send(event("fax.failed"))).status).toBe(200);
    await h.flush();
    const f = (await fax(h.pool))!;
    expect(f.status).toBe("failed");
    expect(f.failure_reason).toBe("sender_call_dropped");
    expect(h.alerts.map((a) => a.subject)).toEqual(["EIN fax failed (sender_call_dropped)"]);
    expect(h.alerts[0].body).not.toContain(SENDER);
    expect(h.calls).toHaveLength(0);
    // A repeat failure for the same fax (new event id) is not alerted again.
    await h.send(event("fax.failed"));
    await h.flush();
    expect(h.alerts).toHaveLength(1);
  });
});

// ── after the 200: the sweeper, retries, delete ──────────────────────────

describe("the sweeper and retries", () => {
  it("finishes a fax whose after-the-200 download never ran, refreshing the link first", async () => {
    const h = await setup();
    await h.send(event("fax.received"));
    h.tasks.length = 0; // the process stopped before the download
    expect(await runEinFaxSweepOnce(h.deps)).toEqual({ checked: 0, stored: 0, retrying: 0, gaveUp: 0, followedUp: 0 }); // still in its grace period
    h.clock.now = new Date(NOW.getTime() + 3 * 60_000);
    expect(await runEinFaxSweepOnce(h.deps)).toEqual({ checked: 1, stored: 1, retrying: 0, gaveUp: 0, followedUp: 0 });
    expect(h.calls.map((c) => `${c.method} ${c.url.split("?")[0]}`)).toEqual([
      `POST https://api.telnyx.com/v2/faxes/${FAX_1}/actions/refresh`,
      `GET https://api.telnyx.com/v2/faxes/${FAX_1}`,
      "GET https://media.example.test/fax/fresh.pdf",
      `DELETE https://api.telnyx.com/v2/faxes/${FAX_1}`,
    ]);
    expect((await fax(h.pool))!.status).toBe("unmatched");
  });

  it("gives up after the attempt limit, alerts once and leaves the fax at Telnyx", async () => {
    const h = await setup({ telnyx: { media: () => new Response("busy", { status: 503 }) } });
    await h.send(event("fax.received"));
    await h.flush();
    expect((await fax(h.pool))!).toMatchObject({ status: "pending_download", download_attempts: 1, last_download_error: "http:503" });
    for (let i = 0; i < 12; i++) {
      h.clock.now = new Date(h.clock.now.getTime() + 60 * 60_000);
      await runEinFaxSweepOnce(h.deps);
    }
    const f = (await fax(h.pool))!;
    expect(f.status).toBe("download_failed");
    expect(f.download_attempts).toBe(MAX_DOWNLOAD_ATTEMPTS);
    expect(f.pdf_bytes).toBeNull();
    expect(h.alerts.map((a) => a.subject)).toEqual(["EIN fax could not be downloaded"]);
    expect(h.alerts[0].body).toContain("http:503");
    expect(h.calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
  });

  it("rejects a download that is not a PDF, is too large, or is not https", async () => {
    const notPdf = telnyxMock({ media: () => new Response("<html>login</html>", { status: 200 }) });
    await expect(downloadFaxPdf(MEDIA, { fetch: notPdf.fetch })).rejects.toMatchObject({ kind: "not_pdf" });
    const big = telnyxMock();
    await expect(downloadFaxPdf(MEDIA, { fetch: big.fetch, maxBytes: 10 })).rejects.toMatchObject({ kind: "too_large" });
    const plain = telnyxMock();
    await expect(downloadFaxPdf("http://media.example.test/x.pdf", { fetch: plain.fetch })).rejects.toBeInstanceOf(TelnyxFaxError);
    expect(plain.calls).toHaveLength(0);
    expect(await downloadFaxPdf(MEDIA, { fetch: telnyxMock().fetch })).toEqual(PDF);
  });

  it("without TELNYX_API_KEY: stores the PDF, skips the delete and alerts once that the Telnyx copy remains", async () => {
    const h = await setup({ env: env({ TELNYX_API_KEY: undefined }), noApi: true });
    await h.send(event("fax.received"));
    await h.flush();
    const f = (await fax(h.pool))!;
    expect(f.status).toBe("unmatched");
    expect(f.telnyx_deleted_at).toBeNull();
    expect(f.telnyx_delete_error).toBe("no_api_key");
    expect(h.calls.filter((c) => c.url.startsWith("https://api.telnyx.com"))).toHaveLength(0);
    expect(h.alerts.map((a) => a.subject)).toEqual(["EIN fax received: awaiting your approval", "EIN fax: Telnyx copy not deleted"]);
  });

  it("a failed delete at Telnyx is logged with its status code and processing carries on", async () => {
    const h = await setup({ telnyx: { deleteStatus: 500 } });
    await h.send(event("fax.received"));
    await h.flush();
    const f = (await fax(h.pool))!;
    expect(f.status).toBe("unmatched");
    expect(f.telnyx_deleted_at).toBeNull();
    expect(f.telnyx_delete_error).toBe("http:500");
    expect(h.alerts).toHaveLength(1);
    expect(logs.some((l) => l.includes('"status":"delete at Telnyx failed (http:500)"'))).toBe(true);
  });

  it("events out of order: a late receiving.started never moves a stored fax back", async () => {
    const h = await setup();
    await h.send(event("fax.received"));
    await h.flush();
    await h.send(event("fax.receiving.started"));
    await h.send(event("fax.media.processing.started"));
    expect((await fax(h.pool))!.status).toBe("unmatched");
  });
});

// ── follow-ups that the process did not finish (alert, Telnyx delete) ────

describe("follow-ups survive a stop after the store, and a failed alert never skips the delete", () => {
  const minutes = (h: Harness, m: number) => {
    h.clock.now = new Date(h.clock.now.getTime() + m * 60_000);
  };
  const deletes = (h: Harness) => h.calls.filter((c) => c.method === "DELETE").length;

  it("a stop between the store and the alert: the sweeper sends the alert and deletes the Telnyx copy", async () => {
    const h = await setup();
    await addOrder(h.pool, O1, "awaiting_ein");
    await h.send(event("fax.received"));
    h.failOnce(/SET next_followup_at = \$2\s+WHERE fax_id = \$1 AND \(\$4::boolean/); // the process stops right after the COMMIT
    await h.flush();
    let f = (await fax(h.pool))!;
    expect(f).toMatchObject({ status: "unmatched", order_id: null, alerted_at: null, telnyx_deleted_at: null });
    expect(f.next_followup_at).not.toBeNull();
    expect(h.alerts).toHaveLength(0);
    expect(deletes(h)).toBe(0);

    expect((await runEinFaxSweepOnce(h.deps)).followedUp).toBe(0); // still in its grace period
    minutes(h, 3);
    expect((await runEinFaxSweepOnce(h.deps)).followedUp).toBe(1);
    f = (await fax(h.pool))!;
    expect(h.alerts.map((a) => a.subject)).toEqual(["EIN fax received: awaiting your approval"]);
    expect(f.alerted_at).not.toBeNull();
    expect(f.telnyx_deleted_at).not.toBeNull();
    expect(f.next_followup_at).toBeNull();
    expect(deletes(h)).toBe(1);

    minutes(h, 60);
    expect((await runEinFaxSweepOnce(h.deps)).followedUp).toBe(0);
    expect(h.alerts).toHaveLength(1);
  });

  it("an alert that was not delivered (ok:false, then a throw) is retried and alerted_at waits for delivery; the delete still runs", async () => {
    const h = await setup({ alertResult: (n) => (n === 0 ? { channel: "cliq", ok: false, error: "HTTP 500" } : n === 1 ? new Error("network") : { channel: "cliq", ok: true }) });
    await h.send(event("fax.received"));
    await h.flush();
    let f = (await fax(h.pool))!;
    expect(f.alerted_at).toBeNull();
    expect(f.alert_attempts).toBe(1);
    expect(f.telnyx_deleted_at).not.toBeNull(); // the failed alert did not skip the delete
    expect(h.alerts).toHaveLength(0);

    minutes(h, 1);
    await runEinFaxSweepOnce(h.deps); // the alert throws this time
    expect((await fax(h.pool))!).toMatchObject({ alerted_at: null, alert_attempts: 2 });
    minutes(h, 2);
    await runEinFaxSweepOnce(h.deps);
    f = (await fax(h.pool))!;
    expect(f.alerted_at).not.toBeNull();
    expect(f.alert_attempts).toBe(3);
    expect(f.next_followup_at).toBeNull();
    expect(h.alerts.map((a) => a.subject)).toEqual(["EIN fax received: awaiting your approval"]);
    expect(deletes(h)).toBe(1);
  });

  it("an error recording alerted_at does not skip the delete, and the alert is retried", async () => {
    const h = await setup();
    await h.send(event("fax.received"));
    h.failOnce(/SET alerted_at = \$2 WHERE fax_id = \$1/);
    await h.flush();
    const f = (await fax(h.pool))!;
    expect(f.alerted_at).toBeNull();
    expect(f.telnyx_deleted_at).not.toBeNull();
    expect(f.next_followup_at).not.toBeNull();
  });

  it("gives up on an alert channel that never works after MAX_ALERT_ATTEMPTS, and stops", async () => {
    const h = await setup({ alertResult: () => ({ channel: "cliq", ok: false }) });
    await h.send(event("fax.received"));
    await h.flush();
    for (let i = 0; i < 12; i++) {
      minutes(h, 60);
      await runEinFaxSweepOnce(h.deps);
    }
    const f = (await fax(h.pool))!;
    expect(f.alert_attempts).toBe(MAX_ALERT_ATTEMPTS);
    expect(f.alerted_at).toBeNull();
    expect(f.next_followup_at).toBeNull();
    expect(logs.some((l) => l.includes("alert not delivered, giving up"))).toBe(true);
  });

  it("a stop before the fax.failed alert: the sweeper sends it", async () => {
    const h = await setup();
    await h.send(event("fax.receiving.started"));
    await h.send(event("fax.failed"));
    h.failOnce(/SET next_followup_at = \$2\s+WHERE fax_id = \$1 AND \(\$4::boolean/);
    await h.flush();
    expect(h.alerts).toHaveLength(0);
    minutes(h, 3);
    await runEinFaxSweepOnce(h.deps);
    expect(h.alerts.map((a) => a.subject)).toEqual(["EIN fax failed (sender_call_dropped)"]);
    minutes(h, 60);
    await runEinFaxSweepOnce(h.deps);
    expect(h.alerts).toHaveLength(1);
  });

  it("a failing Telnyx delete is retried with growing waits, then given up with one alert", async () => {
    const h = await setup({ telnyx: { deleteStatus: 500 } });
    await h.send(event("fax.received"));
    await h.flush();
    for (let i = 0; i < 12; i++) {
      minutes(h, 60);
      await runEinFaxSweepOnce(h.deps);
    }
    const f = (await fax(h.pool))!;
    expect(deletes(h)).toBe(MAX_DELETE_ATTEMPTS);
    expect(f.delete_attempts).toBe(MAX_DELETE_ATTEMPTS);
    expect(f.telnyx_deleted_at).toBeNull();
    expect(f.telnyx_delete_error).toBe("http:500");
    expect(f.next_followup_at).toBeNull();
    expect(h.alerts.map((a) => a.subject)).toEqual(["EIN fax received: awaiting your approval", "EIN fax: Telnyx copy not deleted"]);
    expect(h.alerts[1].body).toContain("http:500");
  });

  it("a 404 on delete means the Telnyx copy is already gone", async () => {
    const h = await setup({ telnyx: { deleteStatus: 404 } });
    await h.send(event("fax.received"));
    await h.flush();
    const f = (await fax(h.pool))!;
    expect(f.telnyx_deleted_at).not.toBeNull();
    expect(f.next_followup_at).toBeNull();
  });

  it("copies kept for want of TELNYX_API_KEY are deleted by the sweeper once the key is set", async () => {
    const h = await setup({ env: env({ TELNYX_API_KEY: undefined }), noApi: true });
    await h.send(event("fax.received"));
    await h.flush();
    expect((await fax(h.pool))!.telnyx_delete_error).toBe("no_api_key");
    expect((await runEinFaxSweepOnce(h.deps)).followedUp).toBe(0);
    const withKey: EinFaxDeps = { ...h.deps, api: createTelnyxFaxApi({ apiKey: API_KEY, fetch: h.telnyxFetch }) };
    expect((await runEinFaxSweepOnce(withKey)).followedUp).toBe(1);
    const f = (await fax(h.pool))!;
    expect(f.telnyx_deleted_at).not.toBeNull();
    expect(f.telnyx_delete_error).toBeNull();
    expect(deletes(h)).toBe(1);
    expect((await runEinFaxSweepOnce(withKey)).followedUp).toBe(0);
  });
});

describe("fax.failed for a fax whose PDF is being downloaded", () => {
  it("keeps the download: the PDF is stored as partial with the reason, never dropped and never matched", async () => {
    const h = await setup();
    await addOrder(h.pool, O1, "awaiting_ein");
    await h.send(event("fax.received"));
    // fax.failed commits while the after-the-200 download is still in flight.
    expect((await h.send(event("fax.failed"))).status).toBe(200);
    expect((await fax(h.pool))!).toMatchObject({ status: "pending_download", failure_reason: "sender_call_dropped" });
    await h.flush();
    const f = (await fax(h.pool))!;
    expect(f.status).toBe("partial");
    expect(f.match_result).toBe("failed_not_matched");
    expect(Buffer.compare(f.pdf_bytes, PDF)).toBe(0);
    expect(f.order_id).toBeNull();
    expect(f.telnyx_deleted_at).not.toBeNull();
    expect((await order(h.pool, O1)).ss4_status).toBe("awaiting_ein");
    expect(h.alerts.map((a) => a.subject)).toEqual(["EIN fax received: partial, check manually"]);
    expect(h.alerts[0].body).toContain("also reported it failed (sender_call_dropped)");
  });

  it("out of order (failed, then received): the failure is alerted, then the stored PDF as partial", async () => {
    const h = await setup();
    await h.send(event("fax.failed"));
    await h.flush();
    await h.send(event("fax.received"));
    await h.flush();
    expect((await fax(h.pool))!).toMatchObject({ status: "partial", match_result: "failed_not_matched" });
    expect(h.alerts.map((a) => a.subject)).toEqual(["EIN fax failed (sender_call_dropped)", "EIN fax received: partial, check manually"]);
  });
});

describe("a fax that is never recorded or never finishes arriving is alerted", () => {
  it("an event that cannot be recorded (0044 not applied) answers 500 and alerts at most once per 15 minutes", async () => {
    const h = await setup({ pool: await newPool({ without0044: true }) });
    expect((await h.send(event("fax.received"))).status).toBe(500);
    expect((await h.send(event("fax.received"))).status).toBe(500);
    await new Promise((r) => setImmediate(r));
    expect(h.alerts.map((a) => a.subject)).toEqual(["EIN fax webhook: event not recorded"]);
    expect(h.alerts[0].body).toContain("Migration 0044 is not applied");
    expect(h.alerts[0].body).toContain(FAX_1);
    h.clock.now = new Date(NOW.getTime() + 16 * 60_000);
    expect((await h.send(event("fax.received"))).status).toBe(500);
    await new Promise((r) => setImmediate(r));
    expect(h.alerts).toHaveLength(2);
  });

  it("a fax left in receiving or media_processing is alerted once after 15 minutes", async () => {
    const h = await setup();
    await h.send(event("fax.receiving.started"));
    await h.send(event("fax.media.processing.started"));
    h.clock.now = new Date(NOW.getTime() + STALLED_AFTER_MS - 60_000);
    await runEinFaxSweepOnce(h.deps);
    expect(h.alerts).toHaveLength(0);
    h.clock.now = new Date(NOW.getTime() + STALLED_AFTER_MS + 60_000);
    await runEinFaxSweepOnce(h.deps);
    expect(h.alerts.map((a) => a.subject)).toEqual(["EIN fax never finished arriving"]);
    expect(h.alerts[0].body).toContain(FAX_1);
    h.clock.now = new Date(NOW.getTime() + 5 * STALLED_AFTER_MS);
    await runEinFaxSweepOnce(h.deps);
    expect(h.alerts).toHaveLength(1);
  });

  it("a fax that did arrive is not alerted as stalled", async () => {
    const h = await setup();
    await h.send(event("fax.receiving.started"));
    await h.send(event("fax.received"));
    await h.flush();
    h.clock.now = new Date(NOW.getTime() + 2 * STALLED_AFTER_MS);
    await runEinFaxSweepOnce(h.deps);
    expect(h.alerts.map((a) => a.subject)).toEqual(["EIN fax received: awaiting your approval"]);
  });
});

describe("production wiring (index.ts)", () => {
  const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");

  it("mounts the webhook at /webhooks/telnyx-fax after CORS and before the global express.json()", () => {
    expect(TELNYX_FAX_WEBHOOK_PATH).toBe("/webhooks/telnyx-fax");
    const cors = source.indexOf("app.use(corsMiddleware);");
    const mount = source.indexOf("mountTelnyxFaxWebhook(app, ");
    const json = source.indexOf("app.use(express.json());");
    expect(cors).toBeGreaterThan(0);
    expect(mount).toBeGreaterThan(cors);
    expect(json).toBeGreaterThan(mount);
    expect(source.match(/mountTelnyxFaxWebhook\(app, /g)).toHaveLength(1);
    expect(source.match(/app\.use\(express\.json\(\)\)/g)).toHaveLength(1);
    expect(source).not.toMatch(/app\.use\(["']\/api["'][^)]*mountTelnyx/);
    expect(source).toMatch(/const faxSweepIntervalMs = telnyxFaxSweepIntervalMs\(\);/);
    expect(source).toMatch(/if \(faxSweepIntervalMs > 0\)/);
  });

  it("the mount only works ahead of express.json(): behind it, a valid signed request is refused", async () => {
    const config = telnyxFaxConfig(env());
    const pool = await newPool();
    const deps: EinFaxDeps = { db: pool, api: null, download: async () => PDF, alert: async () => ({ ok: true }), now: () => NOW };
    const wrong = express();
    wrong.use(express.json());
    mountTelnyxFaxWebhook(wrong, { config, fax: deps, schedule: () => undefined, nowMs: () => NOW.getTime() });
    const server = wrong.listen(0);
    servers.push(server);
    await new Promise((r) => server.once("listening", r));
    const body = JSON.stringify(event("fax.received"));
    const ts = String(NOW_S);
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks/telnyx-fax`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "telnyx-signature-ed25519": signBody(body, ts), "telnyx-timestamp": ts },
      body,
    });
    expect(res.status).toBe(401);
  });

  it("TELNYX_FAX_SWEEP_INTERVAL_MS: default 60000, 0 disables, unreadable falls back to the default", () => {
    expect(telnyxFaxSweepIntervalMs({})).toBe(60_000);
    expect(telnyxFaxSweepIntervalMs({ TELNYX_FAX_SWEEP_INTERVAL_MS: "0" })).toBe(0);
    expect(telnyxFaxSweepIntervalMs({ TELNYX_FAX_SWEEP_INTERVAL_MS: "15000" })).toBe(15_000);
    expect(telnyxFaxSweepIntervalMs({ TELNYX_FAX_SWEEP_INTERVAL_MS: "sixty" })).toBe(60_000);
    expect(telnyxFaxSweepIntervalMs({ TELNYX_FAX_SWEEP_INTERVAL_MS: "-5" })).toBe(60_000);
  });
});

// ── operator routes ──────────────────────────────────────────────────────

describe("operator routes: list, link by hand, read the PDF", () => {
  it("need the operator key", async () => {
    const h = await setup();
    expect((await op(h, "/api/ein-faxes", {}, null)).status).toBe(401);
    expect((await op(h, "/api/ein-faxes", {}, "wrong-key-of-same-length!!")).status).toBe(401);
    expect((await op(h, `/api/ein-faxes/${FAX_1}/pdf`, {}, null)).status).toBe(401);
    expect((await op(h, `/api/ein-faxes/${FAX_1}/link`, { method: "POST", body: JSON.stringify({ order_id: O1 }) }, null)).status).toBe(401);
  });

  it("list unmatched faxes (metadata only), link one to the order awaiting an EIN, and download the PDF", async () => {
    const h = await setup();
    await addOrder(h.pool, O1, "awaiting_ein");
    await addOrder(h.pool, O2, "awaiting_ein");
    await addOrder(h.pool, O3, "signed");
    await h.send(event("fax.received"));
    await h.flush();

    const list = (await (await op(h, "/api/ein-faxes")).json()) as { faxes: Array<Record<string, unknown>> };
    expect(list.faxes).toHaveLength(1);
    expect(list.faxes[0]).toMatchObject({ fax_id: FAX_1, status: "unmatched", stored: true, match_result: "awaiting_approval", match_candidates: 2, page_count: 1 });
    const listed = JSON.stringify(list);
    expect(listed).not.toContain(SENDER);
    expect(listed).not.toContain(OUR_FAX);
    expect(listed).not.toContain("pdf_bytes");
    expect(listed).not.toContain(FAKE_EIN);
    expect((await op(h, "/api/ein-faxes?status=bogus")).status).toBe(400);
    expect(((await (await op(h, "/api/ein-faxes?status=matched")).json()) as { faxes: unknown[] }).faxes).toHaveLength(0);

    const link = (orderId: string, faxId = FAX_1) =>
      op(h, `/api/ein-faxes/${faxId}/link`, { method: "POST", body: JSON.stringify({ order_id: orderId, linked_by: "Test Operator" }) });
    expect((await link(O3)).status).toBe(409); // signed, not awaiting an EIN
    expect((await link("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")).status).toBe(404);
    expect((await link(O1, FAX_2)).status).toBe(404);
    expect((await link("not-a-uuid")).status).toBe(400);

    const ok = await link(O1);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ fax_id: FAX_1, order_id: O1, status: "matched" });
    expect((await fax(h.pool))!).toMatchObject({ status: "matched", order_id: O1, match_result: "manual", linked_by: "Test Operator" });
    expect((await order(h.pool, O1)).ss4_status).toBe("ein_fax_received");
    expect((await order(h.pool, O2)).ss4_status).toBe("awaiting_ein");
    expect((await link(O2)).status).toBe(409); // already matched

    const pdf = await op(h, `/api/ein-faxes/${FAX_1}/pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(pdf.headers.get("cache-control")).toBe("no-store");
    expect(pdf.headers.get("content-disposition")).toContain("attachment");
    expect(Buffer.compare(Buffer.from(await pdf.arrayBuffer()), PDF)).toBe(0);
    expect((await op(h, `/api/ein-faxes/${FAX_2}/pdf`)).status).toBe(404);
  });

  it("a wrong approved link is undone with unlink, and the real EIN fax is then linked", async () => {
    const h = await setup();
    await addOrder(h.pool, O1, "awaiting_ein");
    const link = (faxId: string) => op(h, `/api/ein-faxes/${faxId}/link`, { method: "POST", body: JSON.stringify({ order_id: O1, linked_by: "Test Operator" }) });
    // A junk fax reaches the line first; it is stored unmatched and then linked by hand, wrongly.
    await h.send(event("fax.received"));
    await h.flush();
    expect((await fax(h.pool, FAX_1))!).toMatchObject({ status: "unmatched", order_id: null });
    expect((await link(FAX_1)).status).toBe(200);
    expect((await fax(h.pool, FAX_1))!).toMatchObject({ status: "matched", order_id: O1, match_result: "manual" });
    // The real IRS fax arrives later, and is stored unmatched too.
    await h.send(event("fax.received", { fax_id: FAX_2 }));
    await h.flush();
    expect((await fax(h.pool, FAX_2))!).toMatchObject({ status: "unmatched", match_result: "awaiting_approval" });

    const unlink = (faxId: string, key: string | null = OPERATOR_KEY) =>
      op(h, `/api/ein-faxes/${faxId}/unlink`, { method: "POST", body: JSON.stringify({ unlinked_by: "Test Operator" }) }, key);
    const refused = await link(FAX_2);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: "order_not_awaiting_ein", detail: expect.stringContaining("unlink that fax first") });
    const notLinkable = await op(h, `/api/ein-faxes/${FAX_1}/link`, { method: "POST", body: JSON.stringify({ order_id: O2 }) });
    expect(await notLinkable.json()).toMatchObject({ error: "fax_not_linkable", detail: expect.stringContaining("unlink it first") });

    expect((await unlink(FAX_1, null)).status).toBe(401);
    expect((await unlink(FAX_2)).status).toBe(409); // not matched
    expect((await unlink("2b3c4d5e-6f70-4182-93a4-b5c6d7e8f901")).status).toBe(404);
    const undone = await unlink(FAX_1);
    expect(undone.status).toBe(200);
    expect(await undone.json()).toEqual({ fax_id: FAX_1, order_id: O1, status: "unmatched", order_ss4_status: "awaiting_ein" });
    const junk = (await fax(h.pool, FAX_1))!;
    expect(junk).toMatchObject({ status: "unmatched", order_id: null, match_result: "unlinked", unlinked_from_order_id: O1, linked_by: "Test Operator" });
    expect(Buffer.compare(junk.pdf_bytes, PDF)).toBe(0); // the PDF is kept
    expect((await order(h.pool, O1)).ss4_status).toBe("awaiting_ein");
    expect((await unlink(FAX_1)).status).toBe(409); // already unlinked

    expect((await link(FAX_2)).status).toBe(200);
    expect((await fax(h.pool, FAX_2))!).toMatchObject({ status: "matched", order_id: O1, match_result: "manual" });
    const o = await order(h.pool, O1);
    expect(o.ss4_status).toBe("ein_fax_received");
    expect(o.history.map((e: { status: string }) => e.status)).toEqual(["signed", "awaiting_ein", "ein_fax_received", "awaiting_ein", "ein_fax_received"]);

    const listed = (await (await op(h, "/api/ein-faxes")).json()) as { faxes: Array<Record<string, unknown>> };
    expect(listed.faxes).toEqual([expect.objectContaining({ fax_id: FAX_1, match_result: "unlinked", unlinked_from_order_id: O1 })]);
  });

  it("unlink refuses, untouched, when the order is no longer in ein_fax_received", async () => {
    const h = await setup();
    await addOrder(h.pool, O1, "awaiting_ein");
    await h.send(event("fax.received"));
    await h.flush();
    const linked = await op(h, `/api/ein-faxes/${FAX_1}/link`, { method: "POST", body: JSON.stringify({ order_id: O1 }) });
    expect(linked.status).toBe(200);
    await h.pool.query(`UPDATE orders SET ss4_status = 'signed' WHERE order_id = $1`, [O1]);
    const res = await op(h, `/api/ein-faxes/${FAX_1}/unlink`, { method: "POST", body: "{}" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "order_not_ein_fax_received" });
    expect((await fax(h.pool))!).toMatchObject({ status: "matched", order_id: O1 });
    expect((await order(h.pool, O1)).ss4_status).toBe("signed");
  });
});

// ── SS-4 statuses after signing (migration 0044) ─────────────────────────

describe("awaiting_ein and ein_fax_received are as final as signed", () => {
  const FILING = {
    llc_name: "Harbor Test Widgets LLC",
    principal_address: "100 S Biscayne Blvd, Suite 300, Miami, FL, 33131",
    mailing_address: "100 S Biscayne Blvd, Suite 300, Miami, FL, 33131",
    registered_agent_path: "house",
    authorized_persons: [{ article_iv_title: "AR", name: "Jordan Test Rivera", address: "100 S Biscayne Blvd, Miami, FL, 33131" }],
    effective_date_option: "Immediate",
    management_structure: "Member-Managed",
    member_count: "Single",
    founder_location: "international",
    principal_county: "Miami-Dade",
    business_activity: "Business consulting",
    products_or_services: "Consulting services for small firms",
  };

  async function withSections() {
    const pool = await newPool();
    await pool.query(`INSERT INTO filing_sessions (filing_session_id, filing_data) VALUES ($1, $2)`, [S1, JSON.stringify(FILING)]);
    for (const [id, status] of [
      [O1, "awaiting_ein"],
      [O2, "ein_fax_received"],
    ] as const) {
      await pool.query(
        `INSERT INTO orders (order_id, filing_session_id, line_items, payment_status, ss4_status, ss4_answers, ss4_blockers, ss4_status_history)
         VALUES ($1, $2, '[{"offer_code":"FASTTRACK"}]', 'paid', $3, '[{"key":"marker","value":"kept"}]', '[]', $4)`,
        [id, S1, status, JSON.stringify([{ status: "signed", at: "2026-11-28T15:00:00.000Z" }, { status, at: "2026-11-29T15:00:00.000Z" }])],
      );
    }
    return pool;
  }

  async function snapshot(pool: TestPool) {
    const { rows } = await pool.query(`SELECT order_id, ss4_status, ss4_answers, ss4_blockers, ss4_status_history, ss4_assembled_at FROM orders ORDER BY order_id`);
    return JSON.stringify(rows);
  }

  it("the migration's CHECK accepts both new statuses and still refuses anything else", async () => {
    const pool = await withSections();
    await expect(pool.query(`UPDATE orders SET ss4_status = 'bogus' WHERE order_id = $1`, [O1])).rejects.toThrow();
    await pool.query(`UPDATE orders SET ss4_status = 'ein_fax_received' WHERE order_id = $1`, [O1]);
    await pool.query(`UPDATE orders SET ss4_status = 'collecting' WHERE order_id = $1`, [O1]);
  });

  it("the assembly poller never re-assembles, downgrades or withdraws them, even after the payment changes", async () => {
    const pool = await withSections();
    const before = await snapshot(pool);
    const std = ss4StandardAnswers();
    expect(await runSs4AssemblyOnce(pool, { now: NOW, env: { SS4_ASSEMBLY_ENABLED: "true" }, standard: std })).toMatchObject({ checked: 0, statusChanges: 0 });
    for (const id of [O1, O2]) expect(await assembleSs4Section(pool, id, { now: NOW, standard: std })).toEqual({ outcome: "signed_unchanged" });
    expect(await snapshot(pool)).toBe(before);

    await pool.query(`UPDATE orders SET payment_status = 'released'`);
    const released = await snapshot(pool);
    await runSs4AssemblyOnce(pool, { now: NOW, env: { SS4_ASSEMBLY_ENABLED: "true" }, standard: std });
    for (const id of [O1, O2]) await assembleSs4Section(pool, id, { now: NOW, standard: std });
    expect(await snapshot(pool)).toBe(released);
    expect((await order(pool, O1)).ss4_status).toBe("awaiting_ein");
    expect((await order(pool, O2)).ss4_status).toBe("ein_fax_received");
  });

  it("an ID check cannot be recorded on them", async () => {
    const pool = await withSections();
    const before = await snapshot(pool);
    for (const id of [O1, O2]) {
      const r = await recordIdCheck(pool, id, { result: "failed", failure: "expired_id", checkedBy: "Test Reviewer" }, { now: NOW });
      expect(r.ok).toBe(false);
    }
    expect(await snapshot(pool)).toBe(before);
  });
});

// ── F9: no key, EIN, SSN or ITIN in code, logs or output ─────────────────

describe("F9: no key value, EIN, SSN or ITIN in the code, the logs or the output", () => {
  const EIN_SHAPE = /(?<!\d)\d{2}-\d{7}(?!\d)/;
  const files = [
    "../src/telnyx/signature.ts",
    "../src/telnyx/faxApi.ts",
    "../src/telnyx/config.ts",
    "../src/ein/einFaxInbound.ts",
    "../src/routes/webhooksTelnyxFax.ts",
    "../src/routes/einFaxes.ts",
    "../migrations/0044_ein_faxes.sql",
    "../migrations-rollback/0044_ein_faxes.rollback.sql",
    "./einFaxInbound.pgmem.test.ts",
    "../.env.example",
    // Files this feature changed, not only the ones it added.
    "../src/index.ts",
    "../src/ein/ss4Section.ts",
    "../src/ein/ss4Answers.ts",
    "../API.md",
    "../../DECISIONS.md",
  ];

  it("finds none in the files", () => {
    for (const f of files) {
      const text = readFileSync(new URL(f, import.meta.url), "utf8");
      expect(looksLikeTaxNumber(text), f).toBe(false);
      expect(EIN_SHAPE.test(text), f).toBe(false);
      expect(/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text), f).toBe(false);
      expect(/\bKEY[0-9A-F]{20,}/.test(text), f).toBe(false); // a Telnyx v2 API key shape
    }
    // The Telnyx variables in .env.example carry no value.
    const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
    for (const name of ["TELNYX_PUBLIC_KEY", "TELNYX_API_KEY"]) expect(example).toMatch(new RegExp(`^${name}=$`, "m"));
  });

  it("finds none in the logs, alerts or responses of a full run", async () => {
    const h = await setup({
      telnyx: { media: (url) => (url.includes("original.pdf") ? new Response("expired", { status: 403 }) : new Response(PDF, { status: 200 })) },
    });
    await addOrder(h.pool, O1, "awaiting_ein");
    const responses: unknown[] = [];
    responses.push((await h.send(event("fax.receiving.started"))).json);
    responses.push((await h.send(event("fax.received"))).json);
    responses.push((await h.send(event("fax.received", {}, "e0000000-0000-4000-8000-000000000009"))).json);
    responses.push((await h.send(event("fax.received", { to: "+15555550199" }))).json);
    responses.push((await h.send(event("fax.received"), { sig: null })).json);
    await h.flush();
    await h.send(event("fax.failed", { fax_id: FAX_2 }));
    await h.flush();
    responses.push(await (await op(h, "/api/ein-faxes?status=matched,failed")).json());

    expect(logs.length).toBeGreaterThan(0);
    const everything = [...logs, ...h.alerts.map((a) => `${a.subject}\n${a.body}`), ...responses.map((r) => JSON.stringify(r))].join("\n");
    const secrets = [
      PRIVATE_PEM.split("\n")[1],
      RAW_PUBLIC_B64,
      DER_PUBLIC_B64,
      API_KEY,
      "X-Amz-Signature",
      "media.example.test",
      SENDER,
      OUR_FAX,
      FAKE_EIN,
      "fictional IRS CP 575",
      "%PDF",
    ];
    for (const s of secrets) expect(everything, s).not.toContain(s);
    expect(looksLikeTaxNumber(everything)).toBe(false);
    expect(EIN_SHAPE.test(everything)).toBe(false);
    // Every fax log line carries only the allowed fields.
    for (const line of logs.filter((l) => l.startsWith("[telnyx fax] {"))) {
      const fields = Object.keys(JSON.parse(line.slice("[telnyx fax] ".length)));
      for (const k of fields) expect(["event_type", "fax_id", "status", "page_count", "match"]).toContain(k);
    }
  });
});

describe("logFax: only the five allowed fields", () => {
  it("folds an error code into the status text instead of a sixth field", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      logFax({ fax_id: "fax-fictional-1", status: "download failed", error: "http:403" }, "error");
      logFax({ fax_id: "fax-fictional-1", error: "no_api_key" }, "error");
      const lines = spy.mock.calls.map((c) => JSON.parse(String(c[1])));
      expect(lines[0]).toEqual({ fax_id: "fax-fictional-1", status: "download failed (http:403)" });
      expect(lines[1]).toEqual({ fax_id: "fax-fictional-1", status: "error (no_api_key)" });
    } finally {
      spy.mockRestore();
    }
  });
});
