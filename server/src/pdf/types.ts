/**
 * The authoritative shape of filing_sessions.filing_data (migration
 * 0004). This is the ONE source PDF generation, checkout, CRM, Sunbiz
 * submission, and the Corporate Kit all read from — see that column's
 * comment. Every field the Jinja2 template
 * (templates/articles_of_organization.html.j2) references is enumerated
 * here; buildPdfContext() in context.ts is the only place that maps this
 * shape onto the template's exact variable names.
 */
export interface AuthorizedPerson {
  article_iv_title: string; // "MGR" or "AR" (website ST07, 25 Nov 2026); older sessions may hold "AMBR"
  name: string;
  address: string;
}

export type EffectiveDateOption = "Immediate" | "Future" | "Backdated";

export type RegisteredAgentPath = "house" | "customer";

export interface FilingSessionRecord {
  llc_name: string;
  principal_address: string;
  mailing_address: string;

  /**
   * Path A (house RA): the server ALWAYS stamps
   * DAMIAN_KNOWLES_HOUSE_RA below regardless of what (if anything) the
   * client sent — frozen rule, non-negotiable, non-editable client-side.
   * Path B (customer RA): name/address come from filing_data, but are
   * only usable in the PDF once registered_agent_status = 'accepted'
   * (see registered_agent_acceptances) — a typed name is not acceptance.
   */
  registered_agent_path: RegisteredAgentPath;
  registered_agent_name?: string;
  registered_agent_florida_address?: string;

  authorized_persons: AuthorizedPerson[];

  effective_date_option: EffectiveDateOption;
  effective_date?: string; // required if Future/Backdated
  annual_report_due_date?: string; // required if Future/Backdated

  other_provisions?: string;

  /** T144 D9: e-signature audit record (src/filing/esignature.ts). Optional: older sessions have none. */
  esignature?: ESignatureRecord;

  // ── Read by the SS-4 section (A6Y2-T195, ein/ss4Answers.ts). All optional. ──
  /** T144 D10: "Member-Managed" or "Manager-Managed" (the website already sends it). */
  management_structure?: string;
  /** T144 D10: "Single" or "Multiple" for a member-managed LLC, else "" (the website already sends it). */
  member_count?: string;
  /** Pre-survey "Where are you based?": florida, us_other_state or international (SS-4 line 9a). Not sent by the website yet. */
  founder_location?: string;
  /** SS-4 lines 4a-4b: the mailing address's country. Not sent by the website yet (it drops mailingCountry). */
  mailing_country?: string;
  /** SS-4 line 2, trade name (DBA). Not asked by the interview yet; blank means none. */
  trade_name?: string;
  /** SS-4 line 6, county of the principal business, e.g. "Miami-Dade". Not asked by the interview yet. */
  principal_county?: string;
  /** SS-4 line 16, what the business does. Not asked by the interview yet. */
  business_activity?: string;
  /** SS-4 line 17, principal products or services. Not asked by the interview yet. */
  products_or_services?: string;
}

export interface ESignatureRecord {
  signer_name: string;
  signer_title?: string;
  over_18_confirmed?: boolean;
  consent_text?: string;
  consent_version?: string;
  method?: string;
  /** When the signed interview was submitted, by the browser's clock. */
  signed_at: string;
  /** Stamped by POST /api/session/stage: the authoritative signing time. */
  server_received_at?: string;
  ip?: string | null;
  user_agent?: string;
}

/**
 * Server-authoritative Path A registered agent identity. Frozen rule:
 * customer cannot alter these client-side under any circumstance when
 * "house RA" is selected — the server stamps these into the PDF context
 * regardless of what the browser sends for RA fields in that case.
 */
export const HOUSE_REGISTERED_AGENT = {
  name: "Damian Knowles",
  florida_address: "3850 South University Drive, Unit #291921, Davie, Florida 33329",
} as const;
