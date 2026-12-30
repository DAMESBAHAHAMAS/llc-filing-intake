import type { Pool } from "pg";
import { describeError } from "../db/describeError.js";
import { closedOfferCodes } from "../offers/closedOffers.js";
import { retrievePrice, type StripePrice } from "../stripe/restClient.js";
import { sendOpsAlert } from "./alerts.js";

/**
 * Asks Stripe, with the key this service is running on, whether every Price that
 * checkout can send still exists, is active and costs what the catalog shows.
 *
 * It exists because a catalog holding Prices from one Stripe mode and a key from
 * the other fails only when a customer presses "Continue to Checkout": nothing
 * else in the service notices. Read-only; it never creates a checkout or a charge.
 *
 * Offers closed to checkout are skipped, since their Price is never sent.
 */
export interface PreflightProblem {
  offer_code: string;
  problem: string;
}

export interface PreflightDeps {
  getPrice?: (id: string) => Promise<StripePrice>;
  alert?: (subject: string, body: string) => Promise<unknown>;
  env?: NodeJS.ProcessEnv;
}

export async function findCheckoutProblems(pool: Pick<Pool, "query">, deps: PreflightDeps = {}): Promise<PreflightProblem[]> {
  const getPrice = deps.getPrice ?? retrievePrice;
  const closed = closedOfferCodes(deps.env);
  const { rows } = await pool.query<{ offer_code: string; stripe_price_id: string; unit_amount_cents: number }>(
    "SELECT offer_code, stripe_price_id, unit_amount_cents FROM offers WHERE status = 'active' ORDER BY offer_code"
  );
  const problems: PreflightProblem[] = [];
  for (const row of rows) {
    if (closed.has(row.offer_code.toUpperCase())) continue;
    try {
      const price = await getPrice(row.stripe_price_id);
      if (!price.active) problems.push({ offer_code: row.offer_code, problem: "its Stripe price is switched off" });
      else if (price.unit_amount !== row.unit_amount_cents) {
        problems.push({ offer_code: row.offer_code, problem: `the site shows ${row.unit_amount_cents} cents and Stripe would charge ${price.unit_amount ?? "no fixed amount"}` });
      }
    } catch (err) {
      problems.push({ offer_code: row.offer_code, problem: describeError(err) });
    }
  }
  return problems;
}

/** The last set of problems alerted, so a standing problem is reported once, not on every pass. */
let lastAlerted = "";

export async function runCheckoutPreflightOnce(pool: Pick<Pool, "query">, deps: PreflightDeps = {}): Promise<PreflightProblem[]> {
  const problems = await findCheckoutProblems(pool, deps);
  const signature = problems.map((p) => `${p.offer_code}:${p.problem}`).join("|");
  if (problems.length > 0 && signature !== lastAlerted) {
    await (deps.alert ?? sendOpsAlert)(
      `Checkout problem: ${problems.length} offer${problems.length === 1 ? "" : "s"} can't be bought`,
      problems.map((p) => `${p.offer_code}: ${p.problem}`).join("\n")
    );
  }
  lastAlerted = signature;
  return problems;
}

/** Tests only. */
export function resetPreflightMemory(): void {
  lastAlerted = "";
}
