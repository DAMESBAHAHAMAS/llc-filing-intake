import type { Request } from "express";
import { operatorAuthorized } from "../routes/orders.js";

/**
 * Who may read the reports: the operator key, or the owner signed in to the
 * executive dashboard. The dashboard's sign-in token is checked with its own
 * Supabase project, which answers whose token it is. With any setting missing,
 * every dashboard request is refused.
 */
export interface DashboardAccess { url: string; anonKey: string; ownerEmail: string }

export function dashboardAccess(env: NodeJS.ProcessEnv = process.env): DashboardAccess | null {
  const url = env.DASHBOARD_SUPABASE_URL?.replace(/\/+$/, "");
  const anonKey = env.DASHBOARD_SUPABASE_ANON_KEY;
  const ownerEmail = env.DASHBOARD_OWNER_EMAIL?.trim().toLowerCase();
  return url?.startsWith("https://") && anonKey && ownerEmail ? { url, anonKey, ownerEmail } : null;
}

export async function reportAuthorized(req: Request, access = dashboardAccess(), fetcher: typeof fetch = fetch): Promise<boolean> {
  if (operatorAuthorized(req)) return true;
  const token = /^Bearer ([A-Za-z0-9._-]{20,4000})$/.exec(req.header("authorization") ?? "")?.[1];
  if (!token || !access) return false;
  try {
    const res = await fetcher(`${access.url}/auth/v1/user`, {
      headers: { apikey: access.anonKey, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return false;
    const user = (await res.json()) as { email?: string; email_confirmed_at?: string | null };
    return Boolean(user.email_confirmed_at) && user.email?.toLowerCase() === access.ownerEmail;
  } catch {
    return false;
  }
}
