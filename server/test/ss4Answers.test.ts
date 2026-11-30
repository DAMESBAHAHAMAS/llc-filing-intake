import { describe, expect, it } from "vitest";
import {
  LINE9A_DOMESTIC_DE,
  SS4_CLIENT_FIELDS,
  buildSs4Answers,
  evaluateSs4Gates,
  clientAnswersConflictWith9a,
  looksLikeTaxNumber,
  ownerResidency,
  zipMatchesState,
  validateClientAnswers,
  type Ss4Sources,
} from "../src/ein/ss4Answers.js";
import { LINE9A_FOREIGN_OWNED_DE } from "../src/ein/ss4.js";
import { SS4_DESIGNEE_STATEMENT_INTRO } from "../src/ein/designee.js";
import { ss4StandardAnswers } from "../src/ein/ss4StandardAnswers.js";
import { HOUSE_REGISTERED_AGENT } from "../src/pdf/types.js";

/** A fictional single-member Florida LLC. No real person, address or number. */
function sources(over: Partial<Ss4Sources["filingData"]> = {}, rest: Partial<Ss4Sources> = {}): Ss4Sources {
  return {
    filingData: {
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
      ...over,
    },
    sessionPhone: "(305) 555-0142",
    sessionCountry: null,
    sunbizFilingDate: "2026-11-30",
    ...rest,
  };
}

const STD = ss4StandardAnswers();
const value = (answers: { key: string; value: string | null }[], key: string) => answers.find((a) => a.key === key)?.value;

describe("buildSs4Answers: the 33 answers", () => {
  it("produces 16 intake, 12 standard and 5 client answers, nothing missing", () => {
    const { answers, missing } = buildSs4Answers(sources(), STD);
    expect(missing).toEqual([]);
    expect(answers).toHaveLength(33);
    expect(answers.filter((a) => a.category === "intake")).toHaveLength(16);
    expect(answers.filter((a) => a.category === "standard")).toHaveLength(12);
    expect(answers.filter((a) => a.category === "client")).toHaveLength(5);
    expect(new Set(answers.map((a) => a.key)).size).toBe(33);
  });

  it("every answer names its source; every intake answer names the order field", () => {
    const { answers } = buildSs4Answers(sources(), STD);
    for (const a of answers) expect(a.source.length).toBeGreaterThan(5);
    for (const a of answers.filter((x) => x.category === "intake")) {
      expect(a.source).toMatch(/filing_sessions\.|orders\.|line 7a/);
    }
  });

  it("maps each intake answer from the filing", () => {
    const { answers } = buildSs4Answers(sources(), STD);
    expect(value(answers, "line_1_legal_name")).toBe("HARBOR TEST WIDGETS LLC");
    expect(value(answers, "line_2_trade_name")).toBe("");
    expect(value(answers, "line_4a_mailing_street")).toBe("200 E Las Olas Blvd, Floor 2");
    expect(value(answers, "line_4b_mailing_city_state_zip")).toBe("Fort Lauderdale, FL 33301");
    expect(value(answers, "line_5a_street")).toBe("100 S Biscayne Blvd, Suite 300");
    expect(value(answers, "line_5b_city_state_zip")).toBe("Miami, FL 33131");
    expect(value(answers, "line_6_county_state")).toBe("Miami-Dade County, Florida");
    expect(value(answers, "line_7a_responsible_party")).toBe("Jordan Test Rivera");
    expect(value(answers, "line_8a_is_llc")).toBe("Yes");
    expect(value(answers, "line_8b_member_count")).toBe("1");
    expect(value(answers, "line_9a_entity_type")).toBe(`Other: ${LINE9A_FOREIGN_OWNED_DE}`);
    expect(value(answers, "line_11_date_started")).toBe("11/30/2026");
    expect(value(answers, "line_16_principal_activity")).toBe("Business consulting");
    expect(value(answers, "line_17_products_services")).toBe("Consulting services for small firms");
    expect(value(answers, "signer_name_title")).toBe("Jordan Test Rivera, Member");
    expect(value(answers, "signer_phone")).toBe("(305) 555-0142");
  });

  it("uses the IRS wording for a U.S.-owned single-member LLC", () => {
    const { answers } = buildSs4Answers(sources({ founder_location: "florida" }), STD);
    expect(value(answers, "line_9a_entity_type")).toBe(`Other: ${LINE9A_DOMESTIC_DE}`);
    expect(LINE9A_DOMESTIC_DE).toBe("Disregarded entity");
    expect(LINE9A_FOREIGN_OWNED_DE).toBe("Foreign-owned U.S. disregarded entity-Form 5472");
  });

  it("falls back to the session country for residency", () => {
    expect(ownerResidency(sources({ founder_location: "" }, { sessionCountry: "United States" }))?.residency).toBe("us");
    expect(ownerResidency(sources({ founder_location: "" }, { sessionCountry: "Canada" }))?.residency).toBe("foreign");
    expect(ownerResidency(sources({ founder_location: "" }))).toBeNull();
  });

  it("leaves lines 5a-5b blank when the street address is the mailing address", () => {
    const same = "100 S Biscayne Blvd, Suite 300, Miami, FL, 33131";
    const { answers, missing } = buildSs4Answers(sources({ mailing_address: same, principal_address: same }), STD);
    expect(missing).toEqual([]);
    expect(value(answers, "line_5a_street")).toBe("");
    expect(value(answers, "line_5b_city_state_zip")).toBe("");
  });

  it("takes a chosen future effective date for line 11, but only once Sunbiz has filed", () => {
    const filed = buildSs4Answers(sources({ effective_date_option: "Future", effective_date: "2027-01-01" }), STD);
    expect(value(filed.answers, "line_11_date_started")).toBe("01/01/2027");
    expect(filed.missing).toEqual([]);
    for (const option of ["Future", "Backdated", "Immediate"] as const) {
      const unfiled = buildSs4Answers(sources({ effective_date_option: option, effective_date: "2027-01-01" }, { sunbizFilingDate: null }), STD);
      expect(value(unfiled.answers, "line_11_date_started")).toBeNull();
      expect(unfiled.missing).toEqual([expect.stringContaining("Articles have not been filed")]);
    }
  });

  it("fills the twelve standard answers from the config", () => {
    const { answers } = buildSs4Answers(sources(), STD);
    expect(value(answers, "line_3_care_of")).toBe("N/A");
    expect(value(answers, "line_8c_organized_in_us")).toBe("Yes");
    expect(value(answers, "line_9b_state_of_incorporation")).toBe("N/A");
    expect(value(answers, "line_10_reason")).toBe("Started new business");
    expect(value(answers, "line_12_closing_month")).toBe("December");
    expect(value(answers, "line_14_form_944")).toBe("");
    expect(value(answers, "line_18_applied_before")).toBe("No");
    expect(value(answers, "designee_name")).toBe("Damian Knowles");
    expect(value(answers, "designee_phone")).toBe("954-667-8447");
    expect(value(answers, "designee_address")).toBe(HOUSE_REGISTERED_AGENT.florida_address);
    expect(value(answers, "designee_fax")).toBe("954-250-6689");
    expect(value(answers, "signer_fax")).toBe("N/A");
  });

  it("changing a standard answer in config changes the answer", () => {
    const { answers } = buildSs4Answers(sources(), { ...STD, line12ClosingMonth: "June", designeePhone: "954-555-0199" });
    expect(value(answers, "line_12_closing_month")).toBe("June");
    expect(value(answers, "designee_phone")).toBe("954-555-0199");
  });

  it("uses the Telnyx fax line as the designee fax, from config not the environment", () => {
    const before = process.env.SUNBIZ_FAX_NUMBER;
    process.env.SUNBIZ_FAX_NUMBER = "(954) 555-0100";
    try {
      expect(ss4StandardAnswers().designeeFax).toBe("954-250-6689");
    } finally {
      if (before === undefined) delete process.env.SUNBIZ_FAX_NUMBER; else process.env.SUNBIZ_FAX_NUMBER = before;
    }
  });

  it("reports an empty designee fax", () => {
    const { missing } = buildSs4Answers(sources(), { ...STD, designeeFax: " " });
    expect(missing).toEqual(["Third Party Designee: the designee fax is empty."]);
  });

  it("reports an empty designee phone", () => {
    const { missing } = buildSs4Answers(sources(), { ...STD, designeePhone: " " });
    expect(missing).toEqual(["Third Party Designee: the designee phone is empty."]);
  });

  it("keeps the designee the same person the client authorizes in the signed statement", () => {
    expect(SS4_DESIGNEE_STATEMENT_INTRO).toContain(`I authorize ${ss4StandardAnswers().designeeName} (Designee)`);
  });

  it("names every missing intake answer by line", () => {
    const { answers, missing } = buildSs4Answers(
      { filingData: { authorized_persons: [] }, sessionPhone: null, sessionCountry: null, sunbizFilingDate: null },
      STD,
    );
    expect(answers).toHaveLength(33);
    const text = missing.join("\n");
    for (const line of ["Line 1", "Lines 4a-4b", "Lines 5a-5b", "Line 6", "Lines 7a, 8b and 9a", "Line 11", "Line 16", "Line 17", "Signer block"]) {
      expect(text).toContain(line);
    }
  });

  it("refuses a multi-member LLC and never takes the designee or agent as the owner", () => {
    expect(buildSs4Answers(sources({ member_count: "Multiple" }), STD).missing.join()).toContain("single-member LLCs only");
    const agent = buildSs4Answers(sources({ authorized_persons: [{ article_iv_title: "AR", name: HOUSE_REGISTERED_AGENT.name, address: "x" }] }), STD);
    expect(value(agent.answers, "line_7a_responsible_party")).toBeNull();
    expect(agent.missing.join()).toContain("designee or registered agent");
  });

  it("does not split a foreign mailing address by guesswork", () => {
    const { answers, missing } = buildSs4Answers(sources({ mailing_address: "12 King St, Toronto, ON, M5H 1A1, Canada" }), STD);
    expect(value(answers, "line_4a_mailing_street")).toBeNull();
    expect(missing.join()).toContain("foreign mailing address");
  });

  it("never reads a foreign province code as a U.S. state (Milano, MI 20121 is not Michigan)", () => {
    const { answers, missing } = buildSs4Answers(sources({ mailing_address: "Via Roma 1, Milano, MI, 20121" }), STD);
    expect(value(answers, "line_4a_mailing_street")).toBeNull();
    expect(value(answers, "line_4b_mailing_city_state_zip")).toBeNull();
    expect(missing.join()).toContain("ZIP belongs to the state");
    expect(zipMatchesState("Detroit, MI 48201")).toBe(true);
    expect(zipMatchesState("Milano, MI 20121")).toBe(false);
    expect(zipMatchesState("Miami, FL 33131")).toBe(true);
  });

  it("refuses a U.S.-looking mailing address when the order records a foreign mailing country", () => {
    const { answers } = buildSs4Answers(sources({ mailing_address: "200 E Las Olas Blvd, Fort Lauderdale, FL, 33301", mailing_country: "Italy" }), STD);
    expect(value(answers, "line_4a_mailing_street")).toBeNull();
  });

  it("never stores a phone or address that looks like a tax number", () => {
    const fake = ["9", "00", "70", "0000"].join("");
    const phone = buildSs4Answers(sources({}, { sessionPhone: fake }), STD);
    expect(value(phone.answers, "signer_phone")).toBeNull();
    const addr = buildSs4Answers(sources({ mailing_address: `Unit ${fake}, 200 E Las Olas Blvd, Fort Lauderdale, FL, 33301` }), STD);
    expect(value(addr.answers, "line_4a_mailing_street")).toBeNull();
    expect(JSON.stringify([phone, addr])).not.toContain(fake);
  });

  it("never stores a free-text answer that looks like a tax number", () => {
    const fake = ["9", "00", "70", "0000"].join(""); // an ITIN-shaped string, built so no fixture holds one
    const { answers, missing } = buildSs4Answers(sources({ business_activity: `Consulting ${fake}` }), STD);
    expect(value(answers, "line_16_principal_activity")).toBeNull();
    expect(JSON.stringify(answers)).not.toContain(fake);
    expect(missing.join()).not.toContain(fake);
  });

  it("leaves the five client slots empty until signing", () => {
    const { answers } = buildSs4Answers(sources(), STD);
    const client = answers.filter((a) => a.category === "client");
    expect(client.map((a) => a.key)).toEqual(SS4_CLIENT_FIELDS.map((f) => f.key));
    expect(client.every((a) => a.value === null)).toBe(true);
  });
});

describe("looksLikeTaxNumber", () => {
  it("catches SSN/ITIN layouts and leaves phones, ZIP+4 and long ids alone", () => {
    expect(looksLikeTaxNumber(["123", "45", "6789"].join("-"))).toBe(true);
    expect(looksLikeTaxNumber(["123", "45", "6789"].join(" "))).toBe(true);
    expect(looksLikeTaxNumber(["123", "45", "6789"].join(""))).toBe(true);
    // Layouts a client might type or paste, built at run time so no file holds one.
    const g = ["123", "45", "6789"];
    for (const t of [`SSN-${g.join("-")}`, `${g.join("-")}-`, g.join("."), g.join("/"), g.join(" - "), g.join("\u2013"), g.join("\u2014"), g.join("\u00a0"), g.join("-").replace(/\d/g, (d) => String.fromCharCode(0xff10 + Number(d)))]) {
      expect(looksLikeTaxNumber(t), JSON.stringify(t)).toBe(true);
    }
    expect(looksLikeTaxNumber("2026-11-30")).toBe(false);
    expect(looksLikeTaxNumber("305.555.0142")).toBe(false);
    expect(looksLikeTaxNumber("954-667-8447")).toBe(false);
    expect(looksLikeTaxNumber("(305) 555-0142")).toBe(false);
    expect(looksLikeTaxNumber("Miami, FL 33131-1234")).toBe(false);
    expect(looksLikeTaxNumber("11111111-1111-4111-8111-111111111111")).toBe(false);
  });
});

describe("evaluateSs4Gates: before ready to sign", () => {
  const passed = { status: "passed" as const, failure: null, checkedName: "Jordan Test Rivera" };
  const ok = { missing: [], responsibleParty: "Jordan Test Rivera", serviceAgreementAcceptedAt: "2026-11-28T15:00:00Z", idCheck: passed };

  it("is ready to sign only when every gate passes", () => {
    expect(evaluateSs4Gates(ok)).toEqual({ status: "ready_to_sign", blockers: [] });
  });

  it("a missing answer keeps it collecting, with the reason", () => {
    const r = evaluateSs4Gates({ ...ok, missing: ["Line 6: the county of the principal business is not recorded."] });
    expect(r.status).toBe("collecting");
    expect(r.blockers[0]).toContain("Line 6");
  });

  it("no Client Service Agreement acceptance keeps it collecting", () => {
    const r = evaluateSs4Gates({ ...ok, serviceAgreementAcceptedAt: null });
    expect(r.status).toBe("collecting");
    expect(r.blockers).toEqual(["The client has not accepted the Client Service Agreement at checkout."]);
  });

  it("no ID check, or a failed one, waits on the ID check", () => {
    const none = evaluateSs4Gates({ ...ok, idCheck: { status: null, failure: null, checkedName: null } });
    expect(none.status).toBe("waiting_on_id_check");
    expect(none.blockers[0]).toContain("ID check not done yet");
    const failed = evaluateSs4Gates({ ...ok, idCheck: { status: "failed", failure: "expired_id", checkedName: "Jordan Test Rivera" } });
    expect(failed).toEqual({ status: "waiting_on_id_check", blockers: ["ID check failed: an ID was expired."] });
  });

  it("an ID check for another name does not count", () => {
    const r = evaluateSs4Gates({ ...ok, idCheck: { ...passed, checkedName: "Someone Else" } });
    expect(r.status).toBe("waiting_on_id_check");
    expect(r.blockers[0]).toContain("different name");
  });

  it("never describes the ID check as an IRS requirement", () => {
    const r = evaluateSs4Gates({ ...ok, idCheck: { status: null, failure: null, checkedName: null } });
    expect(r.blockers.join()).not.toMatch(/IRS/);
  });
});

describe("validateClientAnswers: the five fields at signing", () => {
  const now = new Date("2026-12-02T15:00:00Z");
  const good = { responsible_party_id_type: "Foreign", employees_expected: 0, first_wages_date: "N/A", signature_method: "drawn", signed_date: "2026-12-02" };

  it("accepts the kind of number, never the number", () => {
    expect(validateClientAnswers(good, now)).toEqual({ ok: true, values: { ...good } });
    const fake = ["123", "45", "6789"].join("-");
    const r = validateClientAnswers({ ...good, responsible_party_id_type: fake }, now);
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain(fake);
  });

  it("accepts only a drawn signature", () => {
    for (const m of ["typed", "font", "uploaded", undefined]) {
      expect(validateClientAnswers({ ...good, signature_method: m }, now).ok).toBe(false);
    }
  });

  it("checks employees and the first wages date together", () => {
    expect(validateClientAnswers({ ...good, employees_expected: 0, first_wages_date: "2027-01-15" }, now).ok).toBe(false);
    expect(validateClientAnswers({ ...good, employees_expected: 2, first_wages_date: "N/A" }, now).ok).toBe(false);
    expect(validateClientAnswers({ ...good, employees_expected: 2, first_wages_date: "2027-01-15" }, now).ok).toBe(true);
    expect(validateClientAnswers({ ...good, employees_expected: -1 }, now).ok).toBe(false);
    expect(validateClientAnswers({ ...good, employees_expected: 1.5 }, now).ok).toBe(false);
  });

  it("refuses 7b Foreign when line 9a was filled as U.S.-owned", () => {
    expect(clientAnswersConflictWith9a("Foreign", `Other: ${LINE9A_DOMESTIC_DE}`)).toContain("Line 7b says Foreign");
    expect(clientAnswersConflictWith9a("Foreign", `Other: ${LINE9A_FOREIGN_OWNED_DE}`)).toBeNull();
    expect(clientAnswersConflictWith9a("SSN", `Other: ${LINE9A_FOREIGN_OWNED_DE}`)).toBeNull();
    expect(clientAnswersConflictWith9a("ITIN", `Other: ${LINE9A_DOMESTIC_DE}`)).toBeNull();
  });

  it("refuses a signing date in the future", () => {
    expect(validateClientAnswers({ ...good, signed_date: "2026-12-09" }, now).ok).toBe(false);
  });
});
