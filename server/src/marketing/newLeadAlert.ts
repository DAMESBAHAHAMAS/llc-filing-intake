import { sendOpsAlert } from "../ops/alerts.js";

/**
 * Tells a person about a new lead as soon as someone leaves an email address in
 * the filing interview. The CRM sync is a separate queue; this doesn't wait for
 * it, so a lead is seen even while the CRM can't be reached.
 *
 * Contact details go only to a private channel. When none is set up, alerts fall
 * back to the server log, so the details are left out there.
 * NEW_LEAD_ALERTS=off switches it off.
 */
export interface NewLead {
  filingSessionId: string;
  fullName?: string | null;
  email: string;
  companyName?: string | null;
  source?: string | null;
  campaign?: string | null;
  destination?: string | null;
  isTest?: boolean;
}

export function hasPrivateAlertChannel(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.CLIQ_WEBHOOK_URL || (env.RESEND_API_KEY && env.RESEND_FROM_EMAIL && env.OPS_ALERT_EMAIL));
}

export function newLeadMessage(lead: NewLead, privateChannel: boolean): { subject: string; body: string } {
  const test = lead.isTest || /\+test|test@|launch-test|\.invalid$/i.test(lead.email);
  const from = [lead.source, lead.campaign].filter(Boolean).join(" / ") || "no campaign tag";
  return {
    subject: `${test ? "[TEST] " : ""}New lead from the filing interview`,
    body: [
      ...(privateChannel
        ? [`Name: ${lead.fullName || "(not given)"}`, `Email: ${lead.email}`, `Company name: ${lead.companyName || "(not given)"}`]
        : ["Contact details are in the filing database."]),
      `Came from: ${from}`,
      `Audience: ${lead.destination || "unclassified"}`,
      `Filing: ${lead.filingSessionId}`,
    ].join("\n"),
  };
}

export async function alertNewLead(
  lead: NewLead,
  deps: { alert?: (subject: string, body: string) => Promise<unknown>; env?: NodeJS.ProcessEnv } = {}
): Promise<void> {
  const env = deps.env ?? process.env;
  if ((env.NEW_LEAD_ALERTS ?? "on").trim().toLowerCase() === "off") return;
  const { subject, body } = newLeadMessage(lead, hasPrivateAlertChannel(env));
  await (deps.alert ?? sendOpsAlert)(subject, body);
}
