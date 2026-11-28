/**
 * A6Y2-T195: the twelve IRS Form SS-4 answers that are the same for every
 * single-member Florida LLC client. This file is the one place they live.
 * Change an answer here and every SS-4 section assembled from then on carries
 * the new value (a signed section is never re-assembled).
 *
 * Settled by Damian on 28 Nov 2026: designee phone 954-667-8447 (the business
 * voice number), designee fax = the fax number our Sunbiz filings are sent from.
 */
import { HOUSE_REGISTERED_AGENT } from "../pdf/types.js";

/**
 * The fax number our Sunbiz filing data is sent from. The SS-4 designee fax is
 * this same setting (the IRS faxes the EIN back to it), never a second copy of
 * the number.
 *
 * No such setting existed before A6Y2-T195 (searched 28 Nov 2026: code,
 * .env.example, render.yaml, DEPLOY.md). Damian chose to add it empty: until
 * SUNBIZ_FAX_NUMBER is set, no order can reach "ready to sign".
 */
export const SUNBIZ_FAX_SETTING = "SUNBIZ_FAX_NUMBER";

export interface Ss4StandardAnswers {
  /** Line 3: executor, administrator, trustee, "care of" name. */
  line3CareOf: string;
  /** Line 8c: organized in the United States. */
  line8cOrganizedInUs: string;
  /** Line 9b: state or foreign country of incorporation (corporations only). */
  line9bStateOfIncorporation: string;
  /** Line 10: reason for applying. */
  line10Reason: string;
  /** Line 12: closing month of the accounting year. */
  line12ClosingMonth: string;
  /** Line 14: Form 944 election. Left blank: the IRS says to skip it when no employees are expected. */
  line14Form944: string;
  /** Line 18: has the applicant entity applied for an EIN before. */
  line18AppliedBefore: string;
  /** Third Party Designee: a named person, not only the firm name. */
  designeeName: string;
  designeePhone: string;
  /** Street, city, state and ZIP on one line. */
  designeeAddress: string;
  /** Read from SUNBIZ_FAX_NUMBER. Empty blocks "ready to sign". */
  designeeFax: string;
  /** Signer block fax. */
  signerFax: string;
}

/**
 * The standard answers, with the designee fax read from the environment at the
 * moment of assembly (so setting SUNBIZ_FAX_NUMBER takes effect without a deploy
 * of this file).
 */
export function ss4StandardAnswers(env: NodeJS.ProcessEnv = process.env): Ss4StandardAnswers {
  return {
    line3CareOf: "N/A",
    line8cOrganizedInUs: "Yes",
    line9bStateOfIncorporation: "N/A",
    line10Reason: "Started new business",
    line12ClosingMonth: "December",
    line14Form944: "",
    line18AppliedBefore: "No",
    // Must stay the person the client authorizes in the signed designee statement
    // (ein/designee.ts, wording approved 26 Nov 2026). A test holds the two together.
    designeeName: "Damian Knowles",
    designeePhone: "954-667-8447",
    // Our office: the Davie address the house registered agent uses. Pointed at,
    // not copied, so the two cannot drift apart.
    designeeAddress: HOUSE_REGISTERED_AGENT.florida_address,
    designeeFax: (env[SUNBIZ_FAX_SETTING] ?? "").trim(),
    signerFax: "N/A",
  };
}
