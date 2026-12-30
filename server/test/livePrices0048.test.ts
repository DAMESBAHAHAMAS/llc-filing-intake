import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("migration 0048", () => {
  const sql = readFileSync(new URL("../migrations/0048_offer_master_live_stripe_prices_rest.sql", import.meta.url), "utf8");
  const lines = [...sql.matchAll(/\('([A-Z0-9_]+)',\s+'(v\d+)', '(v\d+)',\s+(\d+), '([^']+)',\s+'([^']+)'\)/g)].map((m) => ({
    code: m[1], from: Number(m[2].slice(1)), to: Number(m[3].slice(1)), cents: Number(m[4]), price: m[6],
  }));

  it("keeps every amount the owner decided and moves each offer up exactly one version", () => {
    const cents = Object.fromEntries(lines.map((l) => [l.code, l.cents]));
    expect(cents).toEqual({
      DIY_STATE_FEE: 12500, DIY_SERVICE_FEE: 900, DIY_CERT_OF_STATUS: 500, DIY_CERTIFIED_COPY_ADDON: 3000, EIN_FILING: 29900,
    });
    expect(cents.DIY_STATE_FEE + cents.DIY_SERVICE_FEE + cents.DIY_CERT_OF_STATUS).toBe(13900);
    for (const l of lines) expect(l.to).toBe(l.from + 1);
    expect(new Set(lines.map((l) => l.price)).size).toBe(lines.length);
  });
});
