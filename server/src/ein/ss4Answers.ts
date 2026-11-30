/**
 * A6Y2-T195 step one: the 33 answers IRS Form SS-4 needs for a paid
 * single-member Florida LLC order that includes the EIN service, and the gates
 * an order must pass before it is "ready to sign". Pure functions: the database
 * side is ein/ss4Section.ts.
 *
 *   16 intake answers   - mapped from the order and the filing interview, each
 *                         naming the field it came from
 *   12 standard answers - ein/ss4StandardAnswers.ts, the same for every client
 *    5 client slots     - filled inside the Zoho Sign envelope at signing (a
 *                         later step); defined here, empty until then
 *
 * Nothing here sends, faxes or contacts anyone. Nothing here ever holds an SSN
 * or ITIN: line 7b stores only which kind the client has, a free-text answer
 * that looks like a tax number is refused rather than stored, and no message
 * built here repeats a value the client typed.
 *
 * Line wording checked against the Instructions for Form SS-4 (Rev. 12/2025),
 * irs.gov/instructions/iss4, on 28 Nov 2026:
 * - Line 9a, single-member LLC that is a disregarded entity: check "Other" and
 *   write "Disregarded entity"; when it is wholly owned by a foreign person and
 *   needs the EIN for Form 5472, write "Foreign-owned U.S. disregarded
 *   entity-Form 5472".
 * - Line 7b: "foreign" when the responsible party has and can get no SSN or ITIN.
 * - Line 15: "N/A" when the business does not plan to have employees.
 */
import type { FilingSessionRecord } from "../pdf/types.js";
import { HOUSE_REGISTERED_AGENT } from "../pdf/types.js";
import { LINE9A_FOREIGN_OWNED_DE, US_STATES, splitUsAddress, ss4Date } from "./ss4.js";
import type { Ss4StandardAnswers } from "./ss4StandardAnswers.js";

/** Line 9a write-in for a U.S.-owned single-member LLC (SS-4 instructions, Disregarded entities). */
export const LINE9A_DOMESTIC_DE = "Disregarded entity";

export type Ss4Category = "intake" | "standard" | "client";

export type Ss4Status =
  | "collecting"
  | "waiting_on_id_check"
  | "ready_to_sign"
  | "signed"
  // Migration 0044 (Telnyx inbound fax): after signing.
  | "awaiting_ein" // faxed to the IRS, no EIN yet (set by the outbound fax step, not built yet)
  | "ein_fax_received"; // an IRS fax was linked to the order; a person must read the EIN off it

/**
 * Statuses the SS-4 assembly never re-assembles, downgrades or withdraws: the
 * section is signed, and everything after signing builds on that signature.
 */
export const SS4_FINAL_STATUSES = ["signed", "awaiting_ein", "ein_fax_received"] as const;
export type Ss4FinalStatus = (typeof SS4_FINAL_STATUSES)[number];

export function isFinalSs4Status(s: string | null | undefined): s is Ss4FinalStatus {
  return typeof s === "string" && (SS4_FINAL_STATUSES as readonly string[]).includes(s);
}

/** The status names in Damian's words, for screens and reports. */
export const SS4_STATUS_LABEL: Record<Ss4Status, string> = {
  collecting: "collecting",
  waiting_on_id_check: "waiting on ID check",
  ready_to_sign: "ready to sign",
  signed: "signed",
  awaiting_ein: "awaiting EIN",
  ein_fax_received: "EIN fax received, check",
};

export interface Ss4Answer {
  /** Stable key, e.g. "line_7a_responsible_party". */
  key: string;
  /** The SS-4 line or block, e.g. "7a" or "Signer block". */
  line: string;
  label: string;
  category: Ss4Category;
  /** Where the value came from: the order field, the config setting, or the Zoho Sign field. */
  source: string;
  /** The answer. "" is a deliberate blank (see blankAllowed). null is not known yet. */
  value: string | null;
  /** True when "" is a complete answer (line 2 with no trade name, line 14, line 5 when the same as line 4). */
  blankAllowed?: boolean;
}

/** What the order and the filing interview hold (loaded by ein/ss4Section.ts). */
export interface Ss4Sources {
  /** filing_sessions.filing_data. */
  filingData: (Partial<FilingSessionRecord> & Record<string, unknown>) | null;
  /** filing_sessions.phone. */
  sessionPhone: string | null;
  /** filing_sessions.country. */
  sessionCountry: string | null;
  /** The Sunbiz filing date recorded on the session's orders (orders.sunbiz_filing_date), YYYY-MM-DD. */
  sunbizFilingDate: string | null;
}

export interface Ss4Assembly {
  answers: Ss4Answer[];
  /** One plain-language reason per intake or standard answer that is missing. */
  missing: string[];
}

// ── helpers ───────────────────────────────────────────────────────────────

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function sameName(a: string, b: string): boolean {
  const n = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return n(a) !== "" && n(a) === n(b);
}

/**
 * True when text holds what looks like a U.S. taxpayer number: nine digits in a
 * row, or 3-2-4 digit groups split by dashes, dots, slashes or spaces (an SSN or
 * ITIN layout), whatever surrounds it (a leading "SSN-" included). Full-width
 * digits, Unicode dashes and non-breaking spaces are folded first. Phone numbers
 * (3-3-4), ZIP+4 codes (5-4) and dates do not match.
 */
export function looksLikeTaxNumber(text: string): boolean {
  const t = text.normalize("NFKC").replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, "-");
  return /(?<!\d)\d{9}(?!\d)/.test(t) || /(?<!\d)\d{3}[\s.\-/]{1,3}\d{2}[\s.\-/]{1,3}\d{4}(?!\d)/.test(t);
}

/**
 * First three ZIP digits each state uses (USPS). A "U.S." address whose ZIP does
 * not belong to its state is treated as not a U.S. address: a foreign province
 * code that happens to match a state code (Milano, MI 20121) is never read as one.
 */
const ZIP3: Record<string, Array<[number, number]>> = {
  AL: [[350, 369]], AK: [[995, 999]], AZ: [[850, 865]], AR: [[716, 729]], CA: [[900, 961]], CO: [[800, 816]],
  CT: [[60, 69]], DE: [[197, 199]], DC: [[200, 205], [569, 569]], FL: [[320, 349]], GA: [[300, 319], [398, 399]],
  HI: [[967, 968]], ID: [[832, 838]], IL: [[600, 629]], IN: [[460, 479]], IA: [[500, 528]], KS: [[660, 679]],
  KY: [[400, 427]], LA: [[700, 714]], ME: [[39, 49]], MD: [[206, 219]], MA: [[10, 27], [55, 55]], MI: [[480, 499]],
  MN: [[550, 567]], MS: [[386, 397]], MO: [[630, 658]], MT: [[590, 599]], NE: [[680, 693]], NV: [[889, 898]],
  NH: [[30, 38]], NJ: [[70, 89]], NM: [[870, 884]], NY: [[5, 5], [63, 63], [100, 149]], NC: [[270, 289]],
  ND: [[580, 588]], OH: [[430, 459]], OK: [[730, 749]], OR: [[970, 979]], PA: [[150, 196]], RI: [[28, 29]],
  SC: [[290, 299]], SD: [[570, 577]], TN: [[370, 385]], TX: [[750, 799], [885, 885]], UT: [[840, 847]],
  VT: [[50, 59]], VA: [[201, 201], [220, 246]], WA: [[980, 994]], WV: [[247, 268]], WI: [[530, 549]], WY: [[820, 831]],
};

/** True when the "City, ST 12345" line's ZIP belongs to its state. */
export function zipMatchesState(cityStateZip: string): boolean {
  const m = /,\s*([A-Z]{2})\s+(\d{5})(?:-\d{4})?$/.exec(cityStateZip);
  if (!m) return false;
  const zip3 = Number(m[2].slice(0, 3));
  return (ZIP3[m[1]] ?? []).some(([lo, hi]) => zip3 >= lo && zip3 <= hi);
}

/**
 * A U.S. address split into the form's two lines, or null when it is not one:
 * a recorded non-U.S. country, an address splitUsAddress cannot read, or a ZIP
 * that does not belong to the state.
 */
function usAddress(address: string, country: string): { street: string; cityStateZip: string } | null {
  if (country && !US_COUNTRY.test(country)) return null;
  const split = splitUsAddress(address);
  return split && zipMatchesState(split.cityStateZip) ? split : null;
}

const US_COUNTRY = /^(us|usa|u\.s\.|u\.s\.a\.|united states( of america)?)$/i;

/**
 * Owner residency for line 9a. The pre-survey's "Where are you based?" answer
 * (filing_data.founder_location: florida, us_other_state, international) comes
 * first; filing_sessions.country is the fallback. Null when neither says.
 */
export function ownerResidency(src: Ss4Sources): { residency: "us" | "foreign"; source: string } | null {
  const loc = str(src.filingData?.founder_location);
  if (loc === "florida" || loc === "us_other_state") return { residency: "us", source: "filing_sessions.filing_data.founder_location" };
  if (loc === "international") return { residency: "foreign", source: "filing_sessions.filing_data.founder_location" };
  const country = str(src.sessionCountry);
  if (country) return { residency: US_COUNTRY.test(country) ? "us" : "foreign", source: "filing_sessions.country" };
  return null;
}

// ── the 33 answers ────────────────────────────────────────────────────────

/** The five fields the client fills inside the Zoho Sign envelope (definitions for the later envelope step). */
export const SS4_CLIENT_FIELDS = [
  {
    key: "line_7b_responsible_party_id_type",
    line: "7b",
    label: "Responsible party SSN, ITIN, or \"Foreign\"",
    zohoSignField: "client-filled text field inside the envelope; the number goes on the form only",
    stored: "the kind only: SSN, ITIN or Foreign. The number itself is never stored, logged or copied.",
    allowed: ["SSN", "ITIN", "Foreign"] as const,
  },
  {
    key: "line_13_employees_expected",
    line: "13",
    label: "Highest number of employees expected in the next 12 months",
    zohoSignField: "client-filled number field; 0 if none",
    stored: "a whole number of 0 or more",
  },
  {
    key: "line_15_first_wages_date",
    line: "15",
    label: "First date wages or annuities were or will be paid",
    zohoSignField: "client-filled date field, or N/A",
    stored: "YYYY-MM-DD, or N/A (required when no employees are expected)",
  },
  {
    key: "signature",
    line: "Signer block",
    label: "Signature",
    zohoSignField: "signature field, drawn by hand only (no typed, font or uploaded signature)",
    stored: "the method, which must be drawn",
  },
  {
    key: "signature_date",
    line: "Signer block",
    label: "Date signed",
    zohoSignField: "date-signed field",
    stored: "YYYY-MM-DD",
  },
] as const;

const FD = "filing_sessions.filing_data";

/**
 * Builds all 33 answers from the order's data and the standard answers. Every
 * intake and standard answer that cannot be filled is reported in `missing`,
 * by line, with the reason. Nothing is guessed.
 */
export function buildSs4Answers(src: Ss4Sources, standard: Ss4StandardAnswers): Ss4Assembly {
  const fd = src.filingData ?? {};
  const answers: Ss4Answer[] = [];
  const missing: string[] = [];

  const intake = (key: string, line: string, label: string, source: string, value: string | null, opts: { blankAllowed?: boolean } = {}) => {
    answers.push({ key, line, label, category: "intake", source, value, ...(opts.blankAllowed ? { blankAllowed: true } : {}) });
  };
  // A free-text intake answer that looks like a tax number is never stored.
  const freeText = (raw: unknown, line: string): string | null => {
    const v = str(raw);
    if (v && looksLikeTaxNumber(v)) {
      missing.push(`Line ${line}: the intake answer looks like a tax number, so it was not stored. Ask the client to re-enter it.`);
      return null;
    }
    return v;
  };

  // 1. Line 1: the exact name on the filed Articles (Sunbiz records it in capitals).
  const legalName = freeText(fd.llc_name, "1");
  intake("line_1_legal_name", "1", "Legal name of the LLC", `${FD}.llc_name`, legalName ? legalName.toUpperCase() : null);
  if (legalName === "") missing.push("Line 1: the LLC name is missing from the filing.");

  // 2. Line 2: trade name (DBA). The interview does not ask for one yet; blank means none.
  const tradeName = freeText(fd.trade_name, "2");
  intake("line_2_trade_name", "2", "Trade name of business (DBA)", `${FD}.trade_name (not asked by the interview yet; blank = none)`, tradeName, { blankAllowed: true });

  // 3-4. Lines 4a/4b: mailing address. The IRS mails the EIN notice here.
  const mailingRaw = str(fd.mailing_address);
  const mailingTaxLike = looksLikeTaxNumber(mailingRaw);
  const mailing = mailingTaxLike ? null : usAddress(mailingRaw, str(fd.mailing_country));
  intake("line_4a_mailing_street", "4a", "Mailing address (street)", `${FD}.mailing_address`, mailing?.street ?? null);
  intake("line_4b_mailing_city_state_zip", "4b", "Mailing city, state, ZIP (or country)", `${FD}.mailing_address`, mailing?.cityStateZip ?? null);
  if (mailingTaxLike) {
    missing.push("Lines 4a-4b: the mailing address looks like it holds a tax number, so it was not stored. Ask the client to re-enter it.");
  } else if (!mailing) {
    missing.push(
      mailingRaw
        ? "Lines 4a-4b: the mailing address is not a U.S. street, city, state and ZIP whose ZIP belongs to the state. A foreign mailing address (city, province, postal code and full country name) is not supported by this step yet: the website does not send the mailing country."
        : "Lines 4a-4b: the mailing address is missing from the filing.",
    );
  }

  // 5-6. Lines 5a/5b: principal address on the filed Articles, only when different from 4a/4b.
  const principalRaw = str(fd.principal_address);
  const principalTaxLike = looksLikeTaxNumber(principalRaw);
  const principal = principalTaxLike ? null : usAddress(principalRaw, "");
  const same = !!mailing && !!principal && mailing.street === principal.street && mailing.cityStateZip === principal.cityStateZip;
  intake("line_5a_street", "5a", "Street address, if different from mailing", `${FD}.principal_address`, principal ? (same ? "" : principal.street) : null, { blankAllowed: true });
  intake("line_5b_city_state_zip", "5b", "Street address city, state, ZIP", `${FD}.principal_address`, principal ? (same ? "" : principal.cityStateZip) : null, { blankAllowed: true });
  if (principalTaxLike) missing.push("Lines 5a-5b: the principal address looks like it holds a tax number, so it was not stored. Ask the client to re-enter it.");
  else if (!principal) missing.push("Lines 5a-5b: the principal address is missing or is not a U.S. street, city, state and ZIP whose ZIP belongs to the state.");

  // 7. Line 6: county and state of the principal business.
  const county = freeText(fd.principal_county, "6");
  const stateCode = principal ? principal.cityStateZip.split(",").pop()!.trim().split(/\s+/)[0] : "";
  const stateName = US_STATES[stateCode] ?? "";
  const countyLine = county && stateName ? `${county.replace(/\s+county$/i, "")} County, ${stateName}` : null;
  intake("line_6_county_state", "6", "County and state of principal business", `${FD}.principal_county (not asked by the interview yet) + state from ${FD}.principal_address`, countyLine);
  if (!countyLine) missing.push("Line 6: the county of the principal business is not recorded. The interview does not ask for it yet.");

  // 8. Line 7a: the real owner on the filing. Never the designee or the registered agent.
  const persons = Array.isArray(fd.authorized_persons) ? fd.authorized_persons : [];
  const memberManagedSingle = str(fd.management_structure) === "Member-Managed" && str(fd.member_count) === "Single";
  let responsible: string | null = null;
  if (!memberManagedSingle) {
    missing.push(
      str(fd.member_count) === "Multiple"
        ? "Lines 7a, 8b and 9a: the filing says the LLC has more than one member. This SS-4 intake covers single-member LLCs only."
        : "Lines 7a, 8b and 9a: the filing does not say the LLC is member-managed with a single member, so the owner and member count cannot be read from it.",
    );
  } else if (persons.length !== 1) {
    missing.push("Line 7a: a single-member LLC should list exactly one person on the filing; it lists " + persons.length + ".");
  } else {
    const name = freeText(persons[0]?.name, "7a");
    if (name && (sameName(name, standard.designeeName) || sameName(name, HOUSE_REGISTERED_AGENT.name))) {
      missing.push("Line 7a: the person on the filing is the designee or registered agent, not the owner. A person must confirm the owner's name.");
    } else if (name) {
      responsible = name;
    } else if (name === "") {
      missing.push("Line 7a: the person on the filing has no name.");
    }
  }
  intake("line_7a_responsible_party", "7a", "Name of responsible party (the owner)", `${FD}.authorized_persons[0].name (member-managed, single member)`, responsible);

  // 9. Line 8a: an LLC. Every order this section exists for is a Florida LLC filing.
  intake("line_8a_is_llc", "8a", "Is this application for a limited liability company (LLC)?", "fixed for this intake: the filing session is a Florida LLC filing (filing_sessions.filing_data)", "Yes");

  // 10. Line 8b: number of members.
  intake("line_8b_member_count", "8b", "Number of LLC members", `${FD}.member_count`, memberManagedSingle ? "1" : null);

  // 11. Line 9a: type of entity, from the member count and the owner's residency.
  const residency = ownerResidency(src);
  let entityType: string | null = null;
  if (memberManagedSingle && residency) {
    entityType = `Other: ${residency.residency === "foreign" ? LINE9A_FOREIGN_OWNED_DE : LINE9A_DOMESTIC_DE}`;
  } else if (memberManagedSingle) {
    missing.push("Line 9a: the owner's residency is not recorded (pre-survey \"Where are you based?\" skipped and no country on the session), so U.S.-owned or foreign-owned cannot be told apart.");
  }
  intake("line_9a_entity_type", "9a", "Type of entity", `${FD}.member_count + ${residency?.source ?? `${FD}.founder_location or filing_sessions.country`}`, entityType);

  // 12. Line 11: date business started = the filing effective date.
  const option = str(fd.effective_date_option);
  const custom = option === "Future" || option === "Backdated";
  // Every option waits for Sunbiz: lines 1, 5 and 11 describe the filed Articles,
  // so nothing counts as filled before the filing date is recorded.
  const filedOn = str(src.sunbizFilingDate);
  const startIso = !filedOn ? "" : custom ? str(fd.effective_date) : filedOn;
  const started = startIso ? ss4Date(startIso) : null;
  intake(
    "line_11_date_started",
    "11",
    "Date business started",
    custom ? `${FD}.effective_date (${option} effective date)` : "orders.sunbiz_filing_date (Immediate: effective on filing)",
    started,
  );
  if (!started) {
    missing.push(
      !filedOn
        ? "Line 11: the Sunbiz filing date is not recorded yet (the Articles have not been filed)."
        : "Line 11: the chosen effective date is missing or not a valid date.",
    );
  }

  // 13-14. Lines 16 and 17: what the business does.
  const activity = freeText(fd.business_activity, "16");
  intake("line_16_principal_activity", "16", "Principal activity of the business", `${FD}.business_activity`, activity || null);
  if (activity === "") missing.push("Line 16: the principal activity is not recorded. The interview does not ask \"what does the business do\" yet.");
  const products = freeText(fd.products_or_services, "17");
  intake("line_17_products_services", "17", "Principal products or services", `${FD}.products_or_services`, products || null);
  if (products === "") missing.push("Line 17: the products or services are not recorded. The interview does not ask for them yet.");

  // 15. Signer name and title.
  intake("signer_name_title", "Signer block", "Name and title of signer", "line 7a + title \"Member\"", responsible ? `${responsible}, Member` : null);

  // 16. Signer phone.
  const phoneRaw = str(src.sessionPhone);
  const phone = looksLikeTaxNumber(phoneRaw) ? null : phoneRaw;
  intake("signer_phone", "Signer block", "Applicant's telephone number", "filing_sessions.phone", phone || null);
  if (phone === null) missing.push("Signer block: the phone number looks like a tax number, so it was not stored. Ask the client to re-enter it.");
  else if (!phone) missing.push("Signer block: the client's phone number is missing from the session.");

  // ── 12 standard answers ──
  const std = (key: string, line: string, label: string, setting: string, value: string, opts: { blankAllowed?: boolean; required?: string } = {}) => {
    answers.push({ key, line, label, category: "standard", source: `ein/ss4StandardAnswers.ts ${setting}`, value, ...(opts.blankAllowed ? { blankAllowed: true } : {}) });
    if (!opts.blankAllowed && !value.trim()) missing.push(opts.required ?? `${line}: the standard answer "${label}" is empty in ein/ss4StandardAnswers.ts.`);
  };
  std("line_3_care_of", "3", "Executor, administrator, trustee, \"care of\" name", "line3CareOf", standard.line3CareOf);
  std("line_8c_organized_in_us", "8c", "LLC organized in the United States?", "line8cOrganizedInUs", standard.line8cOrganizedInUs);
  std("line_9b_state_of_incorporation", "9b", "State or foreign country of incorporation (corporations only)", "line9bStateOfIncorporation", standard.line9bStateOfIncorporation);
  std("line_10_reason", "10", "Reason for applying", "line10Reason", standard.line10Reason);
  std("line_12_closing_month", "12", "Closing month of accounting year", "line12ClosingMonth", standard.line12ClosingMonth);
  std("line_14_form_944", "14", "Employment tax liability of $1,000 or less (Form 944)", "line14Form944", standard.line14Form944, { blankAllowed: true });
  std("line_18_applied_before", "18", "Has the applicant entity applied for an EIN before?", "line18AppliedBefore", standard.line18AppliedBefore);
  std("designee_name", "Third Party Designee", "Designee's name", "designeeName", standard.designeeName);
  std("designee_phone", "Third Party Designee", "Designee's telephone number", "designeePhone", standard.designeePhone, {
    required: "Third Party Designee: the designee phone is empty.",
  });
  std("designee_address", "Third Party Designee", "Designee's address and ZIP code", "designeeAddress", standard.designeeAddress);
  std("designee_fax", "Third Party Designee", "Designee's fax number (where the IRS faxes the EIN)", "designeeFax", standard.designeeFax, {
    required: "Third Party Designee: the designee fax is empty.",
  });
  std("signer_fax", "Signer block", "Applicant's fax number", "signerFax", standard.signerFax);

  // ── 5 client slots, empty until signing ──
  for (const f of SS4_CLIENT_FIELDS) {
    answers.push({ key: f.key, line: f.line, label: f.label, category: "client", source: `Zoho Sign envelope: ${f.zohoSignField}`, value: null });
  }

  return { answers, missing };
}

// ── gates ─────────────────────────────────────────────────────────────────

export type IdCheckFailure = "fewer_than_two_ids" | "expired_id" | "name_mismatch";

export const ID_CHECK_FAILURE_TEXT: Record<IdCheckFailure, string> = {
  fewer_than_two_ids: "fewer than two government IDs were provided",
  expired_id: "an ID was expired",
  name_mismatch: "the name on the IDs does not match line 7a",
};

export interface Ss4GateInputs {
  /** From buildSs4Answers. */
  missing: string[];
  /** The line 7a name as assembled now (null when missing). */
  responsibleParty: string | null;
  /** orders.client_service_agreement_accepted_at. */
  serviceAgreementAcceptedAt: string | Date | null;
  /** The recorded ID check, if any. */
  idCheck: { status: "passed" | "failed" | null; failure: IdCheckFailure | null; checkedName: string | null };
}

/**
 * Where an unsigned order stands, and every reason it is not ready to sign.
 *
 * collecting:          an intake or standard answer is missing, or the Client
 *                      Service Agreement was not accepted at checkout
 * waiting_on_id_check: everything is in except a passed ID check for the
 *                      current line 7a name
 * ready_to_sign:       all gates pass
 */
export function evaluateSs4Gates(g: Ss4GateInputs): { status: Exclude<Ss4Status, Ss4FinalStatus>; blockers: string[] } {
  const blockers = [...g.missing];
  if (!g.serviceAgreementAcceptedAt) blockers.push("The client has not accepted the Client Service Agreement at checkout.");
  const collecting = blockers.length > 0;

  // The ID check is Damian's condition of service, not an IRS requirement.
  let idReason: string | null = null;
  if (g.idCheck.status === "failed") {
    idReason = `ID check failed: ${g.idCheck.failure ? ID_CHECK_FAILURE_TEXT[g.idCheck.failure] : "no reason recorded"}.`;
  } else if (g.idCheck.status !== "passed") {
    idReason = "ID check not done yet: two unexpired government IDs whose name matches line 7a.";
  } else if (!g.responsibleParty || !sameName(g.idCheck.checkedName ?? "", g.responsibleParty)) {
    idReason = "ID check was passed for a different name than the current line 7a. Check the IDs again.";
  }
  if (idReason) blockers.push(idReason);

  if (collecting) return { status: "collecting", blockers };
  if (idReason) return { status: "waiting_on_id_check", blockers };
  return { status: "ready_to_sign", blockers: [] };
}

// ── client answers at signing ─────────────────────────────────────────────

/**
 * Line 7b "Foreign" means the owner has and can get no SSN or ITIN, so the owner
 * is a foreign person and line 9a must carry the foreign-owned wording. Returns
 * the reason the two disagree, or null.
 */
export function clientAnswersConflictWith9a(idType: Ss4ClientValues["responsible_party_id_type"], line9a: string | null): string | null {
  if (idType === "Foreign" && line9a !== `Other: ${LINE9A_FOREIGN_OWNED_DE}`) {
    return "Line 7b says Foreign (no SSN or ITIN), but line 9a was filled as a U.S.-owned LLC. Correct the owner's residency answer and assemble again before signing.";
  }
  return null;
}

export interface Ss4ClientValues {
  responsible_party_id_type: "SSN" | "ITIN" | "Foreign";
  employees_expected: number;
  first_wages_date: string;
  signature_method: "drawn";
  signed_date: string;
}

/**
 * Checks the five client answers from the signed envelope. Error messages never
 * repeat what was sent: a wrong line 7b value could be the number itself.
 */
export function validateClientAnswers(input: Record<string, unknown>, now: Date): { ok: true; values: Ss4ClientValues } | { ok: false; errors: string[] } {
  const errors: string[] = [];

  const idType = input.responsible_party_id_type;
  if (idType !== "SSN" && idType !== "ITIN" && idType !== "Foreign") {
    errors.push("Line 7b: only the kind is stored, one of SSN, ITIN or Foreign. The value sent was refused and not stored.");
  }

  const employees = input.employees_expected;
  const employeesOk = typeof employees === "number" && Number.isInteger(employees) && employees >= 0 && employees <= 100000;
  if (!employeesOk) errors.push("Line 13: the highest number of employees expected must be a whole number, 0 if none.");

  const wages = typeof input.first_wages_date === "string" ? input.first_wages_date.trim() : "";
  const wagesIsNa = /^n\/a$/i.test(wages);
  if (!wagesIsNa && !ss4Date(wages)) {
    errors.push("Line 15: the first date wages are paid must be a date (YYYY-MM-DD) or N/A.");
  } else if (employeesOk && employees === 0 && !wagesIsNa) {
    errors.push("Line 15: with no employees expected, the IRS asks for N/A.");
  } else if (employeesOk && (employees as number) > 0 && wagesIsNa) {
    errors.push("Line 15: employees are expected, so the first date wages are paid is needed.");
  }

  if (input.signature_method !== "drawn") {
    errors.push("Signature: only a signature drawn by hand is accepted (no typed, font or uploaded signature).");
  }

  const signed = typeof input.signed_date === "string" ? input.signed_date.trim() : "";
  if (!ss4Date(signed)) {
    errors.push("Date signed: must be a date (YYYY-MM-DD).");
  } else if (Date.parse(`${signed}T00:00:00Z`) > now.getTime() + 24 * 3600_000) {
    errors.push("Date signed: cannot be in the future.");
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    values: {
      responsible_party_id_type: idType as Ss4ClientValues["responsible_party_id_type"],
      employees_expected: employees as number,
      first_wages_date: wagesIsNa ? "N/A" : wages,
      signature_method: "drawn",
      signed_date: signed,
    },
  };
}
