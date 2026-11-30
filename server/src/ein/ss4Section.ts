/**
 * A6Y2-T195 step one: the SS-4 section on the order (migration 0043).
 *
 * - assembleSs4Section: for a held or paid order that carries the EIN service,
 *   builds the 33 answers (ein/ss4Answers.ts), checks the gates and stores the
 *   result on the order, adding a timestamped history entry whenever the status
 *   changes. An order without the EIN service gets no section. A signed section
 *   is never touched again, and neither is one past signing (awaiting_ein,
 *   ein_fax_received: SS4_FINAL_STATUSES, migration 0044).
 * - recordIdCheck: stores the result of the ID check (passed, or failed with a
 *   reason), who recorded it, when, and the line 7a name it was checked against.
 *   Never an ID number.
 * - recordClientAnswers: stores the five client answers from the signed
 *   envelope and moves a "ready to sign" order to "signed".
 * - runSs4AssemblyOnce: the poller pass. Off unless SS4_ASSEMBLY_ENABLED=true.
 * - markEinFaxReceived: moves an order from awaiting_ein to ein_fax_received when
 *   an IRS fax is linked to it (ein/einFaxInbound.ts). returnToAwaitingEin undoes
 *   that when the operator unlinks a wrong fax. Apart from that undo, nothing in
 *   this file moves an order INTO awaiting_ein: the outbound fax step will.
 *
 * Nothing here sends, faxes, contacts the client, or writes to Zoho or Stripe.
 * Nothing here logs an answer: log lines carry counts and order ids only.
 */
import { EIN_CARRYING_CODES } from "./onboarding.js";
import {
  SS4_FINAL_STATUSES,
  buildSs4Answers,
  clientAnswersConflictWith9a,
  evaluateSs4Gates,
  isFinalSs4Status,
  validateClientAnswers,
  type IdCheckFailure,
  type Ss4Answer,
  type Ss4FinalStatus,
  type Ss4Sources,
  type Ss4Status,
} from "./ss4Answers.js";
import { ss4StandardAnswers, type Ss4StandardAnswers } from "./ss4StandardAnswers.js";
import type { Queryable } from "../offers/einUpsell.js";

const MONEY_TAKEN = ["authorized", "paid"];

/**
 * SQL list of the statuses no assembly, withdrawal or ID check may overwrite:
 * ('signed', 'awaiting_ein', 'ein_fax_received'). Every guard below that used to
 * protect only 'signed' uses this list.
 */
const FINAL_SQL = `(${SS4_FINAL_STATUSES.map((s) => `'${s}'`).join(", ")})`;

export interface Ss4HistoryEntry {
  status: Ss4Status;
  at: string;
}

interface OrderRow {
  order_id: string;
  filing_session_id: string;
  line_items: Array<{ offer_code?: unknown }> | null;
  payment_status: string;
  ss4_status: Ss4Status | null;
  ss4_status_history: Ss4HistoryEntry[] | null;
  ss4_answers: Ss4Answer[] | null;
  ss4_id_check_status: "passed" | "failed" | null;
  ss4_id_check_failure: IdCheckFailure | null;
  ss4_id_check_name: string | null;
  client_service_agreement_accepted_at: string | Date | null;
}

/** True when this order's own line items carry the EIN service (bought alone or in Bank-Ready / Premium). */
export function orderCarriesEin(lineItems: Array<{ offer_code?: unknown }> | null): boolean {
  return (lineItems ?? []).some((li) => typeof li.offer_code === "string" && EIN_CARRYING_CODES.includes(li.offer_code));
}

/**
 * A date column as YYYY-MM-DD. node-pg turns a date into local midnight on the
 * server's clock; pg-mem turns it into UTC midnight. A Date at UTC midnight is
 * read in UTC, anything else in local time, which gives the stored calendar day
 * in both cases and on a server in any time zone.
 */
function isoDate(v: unknown): string | null {
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    const p = (n: number) => String(n).padStart(2, "0");
    const utc = v.getUTCHours() === 0 && v.getUTCMinutes() === 0 && v.getUTCSeconds() === 0;
    return utc
      ? `${v.getUTCFullYear()}-${p(v.getUTCMonth() + 1)}-${p(v.getUTCDate())}`
      : `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
  }
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  return null;
}

function parseJson<T>(v: unknown): T | null {
  if (v == null) return null;
  if (typeof v === "string") {
    try {
      return JSON.parse(v) as T;
    } catch {
      return null;
    }
  }
  return v as T;
}

async function loadOrder(db: Queryable, orderId: string): Promise<OrderRow | null> {
  const { rows } = await db.query(
    `SELECT order_id, filing_session_id, line_items, payment_status, ss4_status, ss4_status_history, ss4_answers,
            ss4_id_check_status, ss4_id_check_failure, ss4_id_check_name, client_service_agreement_accepted_at
       FROM orders WHERE order_id = $1`,
    [orderId],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    ...r,
    line_items: parseJson(r.line_items),
    ss4_status_history: parseJson(r.ss4_status_history),
    ss4_answers: parseJson(r.ss4_answers),
  } as OrderRow;
}

async function loadSources(db: Queryable, filingSessionId: string): Promise<Ss4Sources> {
  const session = await db.query(`SELECT filing_data, phone, country FROM filing_sessions WHERE filing_session_id = $1`, [filingSessionId]);
  const s = session.rows[0] ?? {};
  // The filing date is recorded on the order that carried the Sunbiz filing,
  // which is not always the order that carries the EIN (the EIN add-on can be a
  // second order on the same session).
  const filed = await db.query(
    `SELECT sunbiz_filing_date FROM orders WHERE filing_session_id = $1 AND sunbiz_filing_date IS NOT NULL ORDER BY sunbiz_filing_date DESC LIMIT 1`,
    [filingSessionId],
  );
  return {
    filingData: parseJson(s.filing_data),
    sessionPhone: typeof s.phone === "string" ? s.phone : null,
    sessionCountry: typeof s.country === "string" ? s.country : null,
    sunbizFilingDate: isoDate(filed.rows[0]?.sunbiz_filing_date),
  };
}

function appendHistory(history: Ss4HistoryEntry[] | null, prev: Ss4Status | null, next: Ss4Status, now: Date): Ss4HistoryEntry[] {
  const h = Array.isArray(history) ? [...history] : [];
  if (prev !== next) h.push({ status: next, at: now.toISOString() });
  return h;
}

export type AssembleResult =
  | { outcome: "no_section"; reason: "order_not_found" | "no_ein_service" | "not_held_or_paid" }
  | { outcome: "withdrawn"; reason: "no_ein_service" | "not_held_or_paid"; changed: boolean }
  | { outcome: "signed_unchanged" }
  | { outcome: "assembled"; status: Exclude<Ss4Status, Ss4FinalStatus>; changed: boolean; blockers: string[]; answers: Ss4Answer[] }
  | { outcome: "conflict" };

/**
 * Assembles (or re-assembles) the SS-4 section of one order and stores it.
 * `standard` defaults to the config file; tests pass their own.
 */
export async function assembleSs4Section(
  db: Queryable,
  orderId: string,
  opts: { now?: Date; standard?: Ss4StandardAnswers } = {},
): Promise<AssembleResult> {
  const now = opts.now ?? new Date();
  const order = await loadOrder(db, orderId);
  if (!order) return { outcome: "no_section", reason: "order_not_found" };
  // Signed, or past signing (awaiting_ein, ein_fax_received): never re-assembled.
  if (isFinalSs4Status(order.ss4_status)) return { outcome: "signed_unchanged" };
  const lost = !orderCarriesEin(order.line_items) ? "no_ein_service" : !MONEY_TAKEN.includes(order.payment_status) ? "not_held_or_paid" : null;
  if (lost && !order.ss4_status) return { outcome: "no_section", reason: lost };
  if (lost) {
    // The section exists but the money no longer does (hold released, refund,
    // failure): it can never be signed in this state, so it goes back to
    // collecting with the reason, and the history records when.
    const blocker =
      lost === "not_held_or_paid"
        ? `The order's payment is no longer held or collected (it is ${order.payment_status}).`
        : "The order no longer carries the EIN service.";
    const history = appendHistory(order.ss4_status_history, order.ss4_status, "collecting", now);
    const res = await db.query(
      `UPDATE orders SET ss4_status = 'collecting', ss4_blockers = $2::jsonb, ss4_status_history = $3::jsonb, ss4_assembled_at = $4
        WHERE order_id = $1 AND COALESCE(ss4_status, '') = $5 AND COALESCE(ss4_status, '') NOT IN ${FINAL_SQL}`,
      [orderId, JSON.stringify([blocker]), JSON.stringify(history), now.toISOString(), order.ss4_status],
    );
    if ((res.rowCount ?? 0) === 0) return { outcome: "conflict" };
    return { outcome: "withdrawn", reason: lost, changed: order.ss4_status !== "collecting" };
  }

  const sources = await loadSources(db, order.filing_session_id);
  const { answers, missing } = buildSs4Answers(sources, opts.standard ?? ss4StandardAnswers());
  const responsibleParty = answers.find((a) => a.key === "line_7a_responsible_party")?.value ?? null;
  const { status, blockers } = evaluateSs4Gates({
    missing,
    responsibleParty,
    serviceAgreementAcceptedAt: order.client_service_agreement_accepted_at,
    idCheck: { status: order.ss4_id_check_status, failure: order.ss4_id_check_failure, checkedName: order.ss4_id_check_name },
  });
  const history = appendHistory(order.ss4_status_history, order.ss4_status, status, now);

  // Only write over what was read: a concurrent signing or assembly wins, and
  // this pass reports a conflict instead of overwriting it.
  const result = await db.query(
    `UPDATE orders
        SET ss4_answers = $2::jsonb, ss4_status = $3, ss4_blockers = $4::jsonb,
            ss4_status_history = $5::jsonb, ss4_assembled_at = $6
      WHERE order_id = $1 AND COALESCE(ss4_status, '') = $7 AND COALESCE(ss4_status, '') NOT IN ${FINAL_SQL}`,
    [orderId, JSON.stringify(answers), status, JSON.stringify(blockers), JSON.stringify(history), now.toISOString(), order.ss4_status ?? ""],
  );
  if ((result.rowCount ?? 0) === 0) return { outcome: "conflict" };
  return { outcome: "assembled", status, changed: order.ss4_status !== status, blockers, answers };
}

export interface IdCheckInput {
  result: "passed" | "failed";
  /** Required when result is "failed". */
  failure?: IdCheckFailure;
  /** Who checked the IDs (a team member's name or email). */
  checkedBy: string;
}

/**
 * Records the ID check for an order that has an SS-4 section, then re-assembles
 * it so the status follows. The check is tied to the line 7a name as it stands
 * now: if line 7a later changes, the check no longer counts.
 */
export async function recordIdCheck(
  db: Queryable,
  orderId: string,
  input: IdCheckInput,
  opts: { now?: Date; standard?: Ss4StandardAnswers } = {},
): Promise<{ ok: true; assembled: AssembleResult } | { ok: false; error: string }> {
  const now = opts.now ?? new Date();
  if (input.result !== "passed" && input.result !== "failed") return { ok: false, error: "result must be passed or failed" };
  const failures: IdCheckFailure[] = ["fewer_than_two_ids", "expired_id", "name_mismatch"];
  if (input.result === "failed" && (!input.failure || !failures.includes(input.failure))) {
    return { ok: false, error: "a failed ID check needs a reason: fewer_than_two_ids, expired_id or name_mismatch" };
  }
  const checkedBy = typeof input.checkedBy === "string" ? input.checkedBy.trim() : "";
  if (!checkedBy) return { ok: false, error: "checkedBy is required" };

  const order = await loadOrder(db, orderId);
  if (!order || !order.ss4_status) return { ok: false, error: "this order has no SS-4 section" };
  if (isFinalSs4Status(order.ss4_status)) return { ok: false, error: "the SS-4 is already signed" };
  const line7a = order.ss4_answers?.find((a) => a.key === "line_7a_responsible_party")?.value ?? null;
  if (input.result === "passed" && !line7a) return { ok: false, error: "line 7a is not filled yet, so there is no name to check the IDs against" };

  const written = await db.query(
    `UPDATE orders SET ss4_id_check_status = $2, ss4_id_check_failure = $3, ss4_id_check_name = $4, ss4_id_check_by = $5, ss4_id_check_at = $6
      WHERE order_id = $1 AND COALESCE(ss4_status, '') <> '' AND COALESCE(ss4_status, '') NOT IN ${FINAL_SQL}`,
    [orderId, input.result, input.result === "failed" ? input.failure : null, line7a, checkedBy, now.toISOString()],
  );
  if ((written.rowCount ?? 0) === 0) return { ok: false, error: "the SS-4 was signed or removed while recording the ID check; nothing was changed" };
  return { ok: true, assembled: await assembleSs4Section(db, orderId, opts) };
}

/**
 * Stores the five client answers from the signed envelope and marks the SS-4
 * signed. Only a "ready to sign" order can be signed. Line 7b is stored as the
 * kind only; error messages never repeat what was sent.
 */
export async function recordClientAnswers(
  db: Queryable,
  orderId: string,
  input: Record<string, unknown>,
  opts: { now?: Date } = {},
): Promise<{ ok: true } | { ok: false; errors: string[] }> {
  const now = opts.now ?? new Date();
  const checked = validateClientAnswers(input, now);
  if (!checked.ok) return { ok: false, errors: checked.errors };

  const order = await loadOrder(db, orderId);
  if (!order || !order.ss4_status) return { ok: false, errors: ["this order has no SS-4 section"] };
  if (order.ss4_status !== "ready_to_sign") return { ok: false, errors: [`the SS-4 is not ready to sign (it is ${order.ss4_status})`] };
  if (!MONEY_TAKEN.includes(order.payment_status)) return { ok: false, errors: [`the order's payment is no longer held or collected (it is ${order.payment_status})`] };
  const conflict = clientAnswersConflictWith9a(
    checked.values.responsible_party_id_type,
    order.ss4_answers?.find((a) => a.key === "line_9a_entity_type")?.value ?? null,
  );
  if (conflict) return { ok: false, errors: [conflict] };

  const v = checked.values;
  const values: Record<string, string> = {
    line_7b_responsible_party_id_type: v.responsible_party_id_type,
    line_13_employees_expected: String(v.employees_expected),
    line_15_first_wages_date: v.first_wages_date,
    signature: "drawn",
    signature_date: v.signed_date,
  };
  const answers = (order.ss4_answers ?? []).map((a) => (a.category === "client" && a.key in values ? { ...a, value: values[a.key] } : a));
  const history = appendHistory(order.ss4_status_history, order.ss4_status, "signed", now);

  const result = await db.query(
    `UPDATE orders SET ss4_answers = $2::jsonb, ss4_status = 'signed', ss4_blockers = '[]'::jsonb, ss4_status_history = $3::jsonb
      WHERE order_id = $1 AND ss4_status = 'ready_to_sign' AND payment_status IN ('authorized', 'paid')`,
    [orderId, JSON.stringify(answers), JSON.stringify(history)],
  );
  if ((result.rowCount ?? 0) === 0) return { ok: false, errors: ["the SS-4 changed while signing; try again"] };
  return { ok: true };
}

/** Off unless SS4_ASSEMBLY_ENABLED=true. */
export function ss4AssemblyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SS4_ASSEMBLY_ENABLED === "true";
}

/**
 * One poller pass: assembles every held or paid order that carries the EIN
 * service and is not signed yet (nor past signing: SS4_FINAL_STATUSES). Idempotent: an unchanged order is rewritten
 * with the same status and no new history entry.
 */
export async function runSs4AssemblyOnce(
  db: Queryable,
  opts: { now?: Date; env?: NodeJS.ProcessEnv; standard?: Ss4StandardAnswers } = {},
): Promise<{ checked: number; assembled: number; statusChanges: number; conflicts: number; skipped: "disabled" | null }> {
  const env = opts.env ?? process.env;
  if (!ss4AssemblyEnabled(env)) return { checked: 0, assembled: 0, statusChanges: 0, conflicts: 0, skipped: "disabled" };
  const { rows } = await db.query(
    `SELECT order_id, line_items, payment_status, ss4_status FROM orders
      WHERE COALESCE(ss4_status, '') NOT IN ${FINAL_SQL}
        AND (payment_status IN ('authorized', 'paid') OR ss4_status IS NOT NULL)`,
  );
  // New sections: held or paid orders that carry the EIN. Existing unsigned
  // sections are always revisited, so a released or refunded order is withdrawn.
  const candidates = rows.filter(
    (r: { line_items: unknown; ss4_status: string | null }) => r.ss4_status !== null || orderCarriesEin(parseJson(r.line_items)),
  );
  let assembled = 0;
  let statusChanges = 0;
  let conflicts = 0;
  for (const r of candidates) {
    const res = await assembleSs4Section(db, r.order_id, { now: opts.now, standard: opts.standard ?? ss4StandardAnswers() });
    if (res.outcome === "assembled" || res.outcome === "withdrawn") {
      assembled += 1;
      if (res.changed) statusChanges += 1;
    } else if (res.outcome === "conflict") {
      conflicts += 1;
    }
  }
  return { checked: candidates.length, assembled, statusChanges, conflicts, skipped: null };
}

/**
 * Migration 0044: an IRS fax was linked to this order (automatically, when it was
 * the only order awaiting an EIN, or by hand). Moves awaiting_ein to
 * ein_fax_received with a history entry of the usual shape. Only an order in
 * awaiting_ein moves; the UPDATE re-checks that, so a concurrent link cannot move
 * it twice. Call it inside the transaction that links the fax, after locking the
 * order row. Returns false when the order was not awaiting an EIN.
 */
export async function markEinFaxReceived(db: Queryable, orderId: string, opts: { now?: Date } = {}): Promise<boolean> {
  const now = opts.now ?? new Date();
  const { rows } = await db.query(`SELECT ss4_status, ss4_status_history FROM orders WHERE order_id = $1`, [orderId]);
  const r = rows[0];
  if (!r || r.ss4_status !== "awaiting_ein") return false;
  const history = appendHistory(parseJson<Ss4HistoryEntry[]>(r.ss4_status_history), "awaiting_ein", "ein_fax_received", now);
  const res = await db.query(
    `UPDATE orders SET ss4_status = 'ein_fax_received', ss4_status_history = $2::jsonb
      WHERE order_id = $1 AND ss4_status = 'awaiting_ein'`,
    [orderId, JSON.stringify(history)],
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * Migration 0044: the fax linked to this order was the wrong one and was
 * unlinked by hand (POST /api/ein-faxes/:faxId/unlink). Moves ein_fax_received
 * back to awaiting_ein with a history entry, so the right fax can be linked.
 * Only an order in ein_fax_received moves; call it inside the unlinking
 * transaction, after locking the order row. Returns false otherwise.
 */
export async function returnToAwaitingEin(db: Queryable, orderId: string, opts: { now?: Date } = {}): Promise<boolean> {
  const now = opts.now ?? new Date();
  const { rows } = await db.query(`SELECT ss4_status, ss4_status_history FROM orders WHERE order_id = $1`, [orderId]);
  const r = rows[0];
  if (!r || r.ss4_status !== "ein_fax_received") return false;
  const history = appendHistory(parseJson<Ss4HistoryEntry[]>(r.ss4_status_history), "ein_fax_received", "awaiting_ein", now);
  const res = await db.query(
    `UPDATE orders SET ss4_status = 'awaiting_ein', ss4_status_history = $2::jsonb
      WHERE order_id = $1 AND ss4_status = 'ein_fax_received'`,
    [orderId, JSON.stringify(history)],
  );
  return (res.rowCount ?? 0) > 0;
}
