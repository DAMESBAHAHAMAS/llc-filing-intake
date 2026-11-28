import { readFileSync, readdirSync } from "node:fs";
import { newDb } from "pg-mem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assembleSs4Section, recordClientAnswers, recordIdCheck, runSs4AssemblyOnce } from "../src/ein/ss4Section.js";
import { looksLikeTaxNumber } from "../src/ein/ss4Answers.js";
import { ss4StandardAnswers } from "../src/ein/ss4StandardAnswers.js";

/**
 * A6Y2-T195 step one, against the real SQL of migration 0043 in pg-mem (minus
 * RLS, which pg-mem cannot run). Fictional orders only: no real database, no
 * Stripe, no Zoho.
 */

const BASE = `
  CREATE TABLE filing_sessions (filing_session_id uuid PRIMARY KEY, filing_data jsonb, phone text, country text);
  CREATE TABLE orders (
    order_id uuid PRIMARY KEY, filing_session_id uuid NOT NULL, product text NOT NULL DEFAULT 'florida_llc',
    line_items jsonb NOT NULL, payment_status text NOT NULL, sunbiz_filing_date date
  );
`;

function migration(file: string): string {
  return readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8")
    .replace(/^--.*$/gm, "")
    .replace(/ALTER TABLE \w+ ENABLE ROW LEVEL SECURITY;/g, "")
    .replace(/COMMENT ON COLUMN[\s\S]*?';/g, "");
}

const FILING = {
  llc_name: "Harbor Test Widgets LLC",
  principal_address: "100 S Biscayne Blvd, Suite 300, Miami, FL, 33131",
  mailing_address: "200 E Las Olas Blvd, Floor 2, Fort Lauderdale, FL, 33301",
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

const S_BANK = "11111111-1111-4111-8111-111111111111"; // Bank-Ready, card held, filed
const S_DIY = "22222222-2222-4222-8222-222222222222"; // File It, paid, no EIN
const S_ADDON = "33333333-3333-4333-8333-333333333333"; // File It + EIN add-on on a second order
const S_PENDING = "44444444-4444-4444-8444-444444444444"; // EIN, checkout never completed
const O_BANK = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const O_DIY = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
const O_ADDON_BASE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";
const O_ADDON_EIN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4";
const O_PENDING = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5";

const T0 = new Date("2026-12-01T14:00:00Z");
const T1 = new Date("2026-12-01T15:00:00Z");
const T2 = new Date("2026-12-01T16:00:00Z");
const T3 = new Date("2026-12-02T15:00:00Z");

const STD = ss4StandardAnswers({ SUNBIZ_FAX_NUMBER: "(954) 555-0100" });
const SIGNED = { responsible_party_id_type: "Foreign", employees_expected: 0, first_wages_date: "N/A", signature_method: "drawn", signed_date: "2026-12-02" };

afterEach(() => vi.restoreAllMocks());

async function setup() {
  const db = newDb();
  const { Pool } = db.adapters.createPg();
  const pool = new Pool();
  await pool.query(BASE);
  await pool.query(migration("0043_orders_ss4_section.sql"));
  const fd = JSON.stringify(FILING);
  await pool.query(
    `INSERT INTO filing_sessions VALUES ($1, $5, '(305) 555-0142', NULL), ($2, $5, '(305) 555-0143', NULL),
       ($3, $5, '(305) 555-0144', NULL), ($4, $5, '(305) 555-0145', NULL)`,
    [S_BANK, S_DIY, S_ADDON, S_PENDING, fd],
  );
  await pool.query(
    `INSERT INTO orders (order_id, filing_session_id, line_items, payment_status, sunbiz_filing_date) VALUES
       ($1, $6, '[{"offer_code":"FASTTRACK"}]', 'authorized', '2026-11-30'),
       ($2, $7, '[{"offer_code":"DIY_STATE_FEE"}]', 'paid', '2026-11-30'),
       ($3, $8, '[{"offer_code":"DIY_STATE_FEE"}]', 'paid', '2026-11-30'),
       ($4, $8, '[{"offer_code":"EIN_FILING"}]', 'paid', NULL),
       ($5, $9, '[{"offer_code":"EIN_FILING"}]', 'pending', NULL)`,
    [O_BANK, O_DIY, O_ADDON_BASE, O_ADDON_EIN, O_PENDING, S_BANK, S_DIY, S_ADDON, S_PENDING],
  );
  return pool;
}

async function row(pool: Awaited<ReturnType<typeof setup>>, orderId: string) {
  const { rows } = await pool.query(`SELECT * FROM orders WHERE order_id = $1`, [orderId]);
  const r = rows[0];
  const j = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);
  return { ...r, ss4_answers: j(r.ss4_answers), ss4_blockers: j(r.ss4_blockers), ss4_status_history: j(r.ss4_status_history) };
}

async function acceptAgreement(pool: Awaited<ReturnType<typeof setup>>, orderId: string) {
  await pool.query(
    `UPDATE orders SET client_service_agreement_version = 'csa-test', client_service_agreement_accepted_at = $2 WHERE order_id = $1`,
    [orderId, T0.toISOString()],
  );
}

describe("SS-4 section on the order (migration 0043)", () => {
  it("a fictional paid order with EIN gets 33 answers: 16 intake, 12 standard, 5 client slots", async () => {
    const pool = await setup();
    const r = await assembleSs4Section(pool, O_BANK, { now: T1, standard: STD });
    expect(r.outcome).toBe("assembled");
    const o = await row(pool, O_BANK);
    expect(o.ss4_answers).toHaveLength(33);
    const count = (c: string) => o.ss4_answers.filter((a: { category: string }) => a.category === c).length;
    expect([count("intake"), count("standard"), count("client")]).toEqual([16, 12, 5]);
    for (const a of o.ss4_answers.filter((x: { category: string }) => x.category === "intake")) expect(a.source).toBeTruthy();
    expect(o.ss4_status).toBe("collecting");
    expect(o.ss4_blockers).toEqual(["The client has not accepted the Client Service Agreement at checkout.", expect.stringContaining("ID check not done yet")]);
    expect(o.ss4_status_history).toEqual([{ status: "collecting", at: T1.toISOString() }]);
  });

  it("an order without EIN gets no SS-4 section, and neither does an unpaid one", async () => {
    const pool = await setup();
    expect(await assembleSs4Section(pool, O_DIY, { now: T1, standard: STD })).toEqual({ outcome: "no_section", reason: "no_ein_service" });
    expect(await assembleSs4Section(pool, O_PENDING, { now: T1, standard: STD })).toEqual({ outcome: "no_section", reason: "not_held_or_paid" });
    for (const id of [O_DIY, O_PENDING]) {
      const o = await row(pool, id);
      expect(o.ss4_status).toBeNull();
      expect(o.ss4_answers).toBeNull();
    }
  });

  it("an EIN add-on bought as a second order reads the filing date from the filing order", async () => {
    const pool = await setup();
    await assembleSs4Section(pool, O_ADDON_EIN, { now: T1, standard: STD });
    const o = await row(pool, O_ADDON_EIN);
    expect(o.ss4_answers.find((a: { key: string }) => a.key === "line_11_date_started").value).toBe("11/30/2026");
    expect((await row(pool, O_ADDON_BASE)).ss4_status).toBeNull();
  });

  it("walks collecting -> waiting on ID check -> ready to sign -> signed, timestamping each change", async () => {
    const pool = await setup();
    await assembleSs4Section(pool, O_BANK, { now: T0, standard: STD });
    await acceptAgreement(pool, O_BANK);
    await assembleSs4Section(pool, O_BANK, { now: T1, standard: STD });
    expect((await row(pool, O_BANK)).ss4_status).toBe("waiting_on_id_check");

    const id = await recordIdCheck(pool, O_BANK, { result: "passed", checkedBy: "Test Reviewer" }, { now: T2, standard: STD });
    expect(id.ok).toBe(true);
    let o = await row(pool, O_BANK);
    expect(o.ss4_status).toBe("ready_to_sign");
    expect(o.ss4_blockers).toEqual([]);
    expect(o.ss4_id_check_name).toBe("Jordan Test Rivera");

    expect(await recordClientAnswers(pool, O_BANK, SIGNED, { now: T3 })).toEqual({ ok: true });
    o = await row(pool, O_BANK);
    expect(o.ss4_status).toBe("signed");
    expect(o.ss4_status_history).toEqual([
      { status: "collecting", at: T0.toISOString() },
      { status: "waiting_on_id_check", at: T1.toISOString() },
      { status: "ready_to_sign", at: T2.toISOString() },
      { status: "signed", at: T3.toISOString() },
    ]);
    const client = Object.fromEntries(o.ss4_answers.filter((a: { category: string }) => a.category === "client").map((a: { key: string; value: string }) => [a.key, a.value]));
    expect(client).toEqual({
      line_7b_responsible_party_id_type: "Foreign",
      line_13_employees_expected: "0",
      line_15_first_wages_date: "N/A",
      signature: "drawn",
      signature_date: "2026-12-02",
    });

    // A signed section is never re-assembled, even when the config changes.
    expect(await assembleSs4Section(pool, O_BANK, { now: T3, standard: { ...STD, line12ClosingMonth: "June" } })).toEqual({ outcome: "signed_unchanged" });
    expect((await row(pool, O_BANK)).ss4_answers.find((a: { key: string }) => a.key === "line_12_closing_month").value).toBe("December");
  });

  it("re-assembling with no change adds no history entry", async () => {
    const pool = await setup();
    await assembleSs4Section(pool, O_BANK, { now: T0, standard: STD });
    const again = await assembleSs4Section(pool, O_BANK, { now: T1, standard: STD });
    expect(again).toMatchObject({ outcome: "assembled", changed: false });
    expect((await row(pool, O_BANK)).ss4_status_history).toHaveLength(1);
  });

  it("changing a standard answer in config changes it on new orders", async () => {
    const pool = await setup();
    await assembleSs4Section(pool, O_BANK, { now: T1, standard: { ...STD, line12ClosingMonth: "June" } });
    expect((await row(pool, O_BANK)).ss4_answers.find((a: { key: string }) => a.key === "line_12_closing_month").value).toBe("June");
  });

  describe("each gate blocks ready to sign with a clear reason", () => {
    async function readyExcept(change: (pool: Awaited<ReturnType<typeof setup>>) => Promise<unknown>, standard = STD) {
      const pool = await setup();
      await assembleSs4Section(pool, O_BANK, { now: T0, standard: STD });
      await acceptAgreement(pool, O_BANK);
      await recordIdCheck(pool, O_BANK, { result: "passed", checkedBy: "Test Reviewer" }, { now: T1, standard: STD });
      expect((await row(pool, O_BANK)).ss4_status).toBe("ready_to_sign");
      await change(pool);
      await assembleSs4Section(pool, O_BANK, { now: T2, standard });
      return row(pool, O_BANK);
    }

    it("a missing intake answer", async () => {
      const o = await readyExcept((pool) =>
        pool.query(`UPDATE filing_sessions SET filing_data = $2 WHERE filing_session_id = $1`, [S_BANK, JSON.stringify({ ...FILING, principal_county: "" })]),
      );
      expect(o.ss4_status).toBe("collecting");
      expect(o.ss4_blockers).toEqual([expect.stringContaining("Line 6")]);
      expect(o.ss4_status_history.at(-1)).toEqual({ status: "collecting", at: T2.toISOString() });
    });

    it("an empty designee fax", async () => {
      const o = await readyExcept(async () => undefined, ss4StandardAnswers({}));
      expect(o.ss4_status).toBe("collecting");
      expect(o.ss4_blockers).toEqual([expect.stringContaining("SUNBIZ_FAX_NUMBER")]);
    });

    it("an empty designee phone", async () => {
      const o = await readyExcept(async () => undefined, { ...STD, designeePhone: "" });
      expect(o.ss4_status).toBe("collecting");
      expect(o.ss4_blockers).toEqual(["Third Party Designee: the designee phone is empty."]);
    });

    it("no Client Service Agreement acceptance", async () => {
      const o = await readyExcept((pool) => pool.query(`UPDATE orders SET client_service_agreement_accepted_at = NULL WHERE order_id = $1`, [O_BANK]));
      expect(o.ss4_status).toBe("collecting");
      expect(o.ss4_blockers).toEqual(["The client has not accepted the Client Service Agreement at checkout."]);
    });

    it("a failed ID check", async () => {
      const o = await readyExcept((pool) => recordIdCheck(pool, O_BANK, { result: "failed", failure: "name_mismatch", checkedBy: "Test Reviewer" }, { now: T2, standard: STD }));
      expect(o.ss4_status).toBe("waiting_on_id_check");
      expect(o.ss4_blockers).toEqual(["ID check failed: the name on the IDs does not match line 7a."]);
    });

    it("an owner name changed after the ID check", async () => {
      const changed = { ...FILING, authorized_persons: [{ ...FILING.authorized_persons[0], name: "Jordan Q Rivera" }] };
      const o = await readyExcept((pool) =>
        pool.query(`UPDATE filing_sessions SET filing_data = $2 WHERE filing_session_id = $1`, [S_BANK, JSON.stringify(changed)]),
      );
      expect(o.ss4_status).toBe("waiting_on_id_check");
      expect(o.ss4_blockers[0]).toContain("different name");
    });
  });

  it("a released hold sends a ready-to-sign section back to collecting, and it cannot be signed", async () => {
    const pool = await setup();
    await assembleSs4Section(pool, O_BANK, { now: T0, standard: STD });
    await acceptAgreement(pool, O_BANK);
    await recordIdCheck(pool, O_BANK, { result: "passed", checkedBy: "Test Reviewer" }, { now: T1, standard: STD });
    expect((await row(pool, O_BANK)).ss4_status).toBe("ready_to_sign");

    await pool.query(`UPDATE orders SET payment_status = 'released' WHERE order_id = $1`, [O_BANK]);
    expect(await recordClientAnswers(pool, O_BANK, SIGNED, { now: T3 })).toEqual({ ok: false, errors: ["the order's payment is no longer held or collected (it is released)"] });

    const r = await runSs4AssemblyOnce(pool, { now: T2, env: { SS4_ASSEMBLY_ENABLED: "true", SUNBIZ_FAX_NUMBER: "(954) 555-0100" } });
    expect(r.statusChanges).toBeGreaterThanOrEqual(1);
    const o = await row(pool, O_BANK);
    expect(o.ss4_status).toBe("collecting");
    expect(o.ss4_blockers).toEqual(["The order's payment is no longer held or collected (it is released)."]);
    expect(o.ss4_status_history.at(-1)).toEqual({ status: "collecting", at: T2.toISOString() });
  });

  it("refuses to sign when 7b says Foreign but 9a was filled as U.S.-owned", async () => {
    const pool = await setup();
    await pool.query(`UPDATE filing_sessions SET filing_data = $2 WHERE filing_session_id = $1`, [S_BANK, JSON.stringify({ ...FILING, founder_location: "florida" })]);
    await assembleSs4Section(pool, O_BANK, { now: T0, standard: STD });
    await acceptAgreement(pool, O_BANK);
    await recordIdCheck(pool, O_BANK, { result: "passed", checkedBy: "Test Reviewer" }, { now: T1, standard: STD });
    const r = await recordClientAnswers(pool, O_BANK, SIGNED, { now: T3 });
    expect(r.ok).toBe(false);
    expect((await row(pool, O_BANK)).ss4_status).toBe("ready_to_sign");
    expect((await recordClientAnswers(pool, O_BANK, { ...SIGNED, responsible_party_id_type: "SSN" }, { now: T3 })).ok).toBe(true);
  });

  it("an ID check cannot be recorded on a signed SS-4", async () => {
    const pool = await setup();
    await assembleSs4Section(pool, O_BANK, { now: T0, standard: STD });
    await acceptAgreement(pool, O_BANK);
    await recordIdCheck(pool, O_BANK, { result: "passed", checkedBy: "Test Reviewer" }, { now: T1, standard: STD });
    await recordClientAnswers(pool, O_BANK, SIGNED, { now: T3 });
    const r = await recordIdCheck(pool, O_BANK, { result: "failed", failure: "expired_id", checkedBy: "Test Reviewer" }, { now: T3 });
    expect(r.ok).toBe(false);
    expect((await row(pool, O_BANK)).ss4_id_check_status).toBe("passed");
  });

  it("only a ready-to-sign order can be signed", async () => {
    const pool = await setup();
    await assembleSs4Section(pool, O_BANK, { now: T0, standard: STD });
    const r = await recordClientAnswers(pool, O_BANK, SIGNED, { now: T3 });
    expect(r).toEqual({ ok: false, errors: ["the SS-4 is not ready to sign (it is collecting)"] });
  });

  it("refuses an ID check without a reason or reviewer, and on an order with no section", async () => {
    const pool = await setup();
    await assembleSs4Section(pool, O_BANK, { now: T0, standard: STD });
    expect((await recordIdCheck(pool, O_BANK, { result: "failed", checkedBy: "Test Reviewer" }, { now: T1 })).ok).toBe(false);
    expect((await recordIdCheck(pool, O_BANK, { result: "passed", checkedBy: " " }, { now: T1 })).ok).toBe(false);
    expect((await recordIdCheck(pool, O_DIY, { result: "passed", checkedBy: "Test Reviewer" }, { now: T1 })).ok).toBe(false);
  });

  it("the poller is off by default and assembles only held or paid EIN orders when on", async () => {
    const pool = await setup();
    expect((await runSs4AssemblyOnce(pool, { now: T1, env: {} })).skipped).toBe("disabled");
    expect((await row(pool, O_BANK)).ss4_status).toBeNull();

    const r = await runSs4AssemblyOnce(pool, { now: T1, env: { SS4_ASSEMBLY_ENABLED: "true", SUNBIZ_FAX_NUMBER: "(954) 555-0100" } });
    expect(r).toEqual({ checked: 2, assembled: 2, statusChanges: 2, conflicts: 0, skipped: null });
    expect((await row(pool, O_BANK)).ss4_status).toBe("collecting");
    expect((await row(pool, O_ADDON_EIN)).ss4_status).toBe("collecting");
    for (const id of [O_DIY, O_ADDON_BASE, O_PENDING]) expect((await row(pool, id)).ss4_status).toBeNull();
  });

  it("logs nothing while assembling, checking IDs and signing", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const pool = await setup();
    await runSs4AssemblyOnce(pool, { now: T0, env: { SS4_ASSEMBLY_ENABLED: "true", SUNBIZ_FAX_NUMBER: "(954) 555-0100" } });
    await acceptAgreement(pool, O_BANK);
    await recordIdCheck(pool, O_BANK, { result: "passed", checkedBy: "Test Reviewer" }, { now: T1, standard: STD });
    await recordClientAnswers(pool, O_BANK, SIGNED, { now: T3 });
    for (const s of spies) expect(s).not.toHaveBeenCalled();
  });
});

describe("no SSN or ITIN value in the SS-4 code, migration, fixtures or stored rows", () => {
  const files = [
    "../src/ein/ss4Answers.ts",
    "../src/ein/ss4Section.ts",
    "../src/ein/ss4StandardAnswers.ts",
    "../migrations/0043_orders_ss4_section.sql",
    "../migrations-rollback/0043_orders_ss4_section.rollback.sql",
    "./ss4Answers.test.ts",
    "./ss4Section.pgmem.test.ts",
  ];

  it("finds none in the files", () => {
    for (const f of files) {
      const text = readFileSync(new URL(f, import.meta.url), "utf8");
      expect(looksLikeTaxNumber(text), f).toBe(false);
    }
    // Sanity: the list covers every SS-4 source file.
    const ss4Src = readdirSync(new URL("../src/ein/", import.meta.url)).filter((f) => /^ss4(Answers|Section|StandardAnswers)\.ts$/.test(f));
    expect(ss4Src).toHaveLength(3);
  });

  it("finds none in a signed order's stored row", async () => {
    const pool = await setup();
    await assembleSs4Section(pool, O_BANK, { now: T0, standard: STD });
    await acceptAgreement(pool, O_BANK);
    await recordIdCheck(pool, O_BANK, { result: "passed", checkedBy: "Test Reviewer" }, { now: T1, standard: STD });
    await recordClientAnswers(pool, O_BANK, { ...SIGNED, responsible_party_id_type: "SSN" }, { now: T3 });
    const o = await row(pool, O_BANK);
    expect(o.ss4_status).toBe("signed");
    expect(looksLikeTaxNumber(JSON.stringify(o))).toBe(false);
  });
});
