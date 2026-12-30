import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { findCheckoutProblems, resetPreflightMemory, runCheckoutPreflightOnce } from "../src/ops/checkoutPreflight.js";

const rows = [
  { offer_code: "FASTTRACK", stripe_price_id: "price_ok", unit_amount_cents: 49900 },
  { offer_code: "DIY_STATE_FEE", stripe_price_id: "price_wrong_mode", unit_amount_cents: 12500 },
  { offer_code: "EIN_FILING", stripe_price_id: "price_off", unit_amount_cents: 29900 },
  { offer_code: "CREDENTIALS_KIT", stripe_price_id: "price_other_amount", unit_amount_cents: 8900 },
  { offer_code: "PREMIUM", stripe_price_id: "price_wrong_mode", unit_amount_cents: 99700 },
];
const pool = { query: vi.fn(async () => ({ rows })) } as never;
const getPrice = async (id: string) => {
  if (id === "price_wrong_mode") throw new Error("No such price; a similar object exists in test mode");
  return { id, active: id !== "price_off", unit_amount: { price_ok: 49900, price_off: 29900, price_other_amount: 9900 }[id] ?? null, currency: "usd", product: "p" };
};

describe("checkout preflight", () => {
  beforeEach(() => resetPreflightMemory());

  it("names each offer Stripe would refuse or charge differently, and skips offers closed to checkout", async () => {
    const problems = await findCheckoutProblems(pool, { getPrice, env: {} });
    expect(problems.map((p) => p.offer_code)).toEqual(["DIY_STATE_FEE", "EIN_FILING", "CREDENTIALS_KIT"]);
    expect(problems[0].problem).toContain("test mode");
    expect(problems[1].problem).toContain("switched off");
    expect(problems[2].problem).toContain("9900");
  });

  it("alerts once for a standing problem, and again after it clears and returns", async () => {
    const alert = vi.fn(async () => undefined);
    await runCheckoutPreflightOnce(pool, { getPrice, alert, env: {} });
    await runCheckoutPreflightOnce(pool, { getPrice, alert, env: {} });
    expect(alert).toHaveBeenCalledTimes(1);
    const healthy = { query: async () => ({ rows: [rows[0]] }) } as never;
    expect(await runCheckoutPreflightOnce(healthy, { getPrice, alert, env: {} })).toEqual([]);
    await runCheckoutPreflightOnce(pool, { getPrice, alert, env: {} });
    expect(alert).toHaveBeenCalledTimes(2);
  });
});

describe("migration 0045", () => {
  const sql = readFileSync(new URL("../migrations/0045_offer_master_live_stripe_prices.sql", import.meta.url), "utf8");
  const lines = [...sql.matchAll(/\('([A-Z0-9_]+)',\s+'(v\d+)', '(v\d+)',\s+(\d+), '([^']+)',\s+'([^']+)'\)/g)].map((m) => ({
    code: m[1], from: Number(m[2].slice(1)), to: Number(m[3].slice(1)), cents: Number(m[4]), product: m[5], price: m[6],
  }));

  it("keeps every amount the owner decided and moves each offer up exactly one version", () => {
    const cents = Object.fromEntries(lines.map((l) => [l.code, l.cents]));
    expect(cents).toEqual({
      DIY_STATE_FEE: 12500, DIY_SERVICE_FEE: 900, DIY_CERT_OF_STATUS: 500, DIY_CERTIFIED_COPY_ADDON: 3000,
      EIN_FILING: 29900, EIN_FILING_EXPRESS: 29900, FASTTRACK: 49900, REGISTERED_AGENT_3YR: 9800, CREDENTIALS_KIT: 8900,
    });
    expect(cents.DIY_STATE_FEE + cents.DIY_SERVICE_FEE + cents.DIY_CERT_OF_STATUS).toBe(13900);
    for (const l of lines) expect(l.to).toBe(l.from + 1);
  });

  it("uses each live Price once and never changes PREMIUM", () => {
    expect(new Set(lines.map((l) => l.price)).size).toBe(lines.length);
    expect(lines.some((l) => l.code === "PREMIUM")).toBe(false);
  });
});
