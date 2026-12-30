/**
 * Cleaning for everything the browser sends about a visit. The browser is not
 * trusted: a value that doesn't fit its rule is dropped, never stored or refused
 * loudly, because a tracking value must not be able to stop a filing.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const DESTINATIONS = ["cold", "warm", "unclassified"] as const;
export type Destination = (typeof DESTINATIONS)[number];

export function uuidOrNull(v: unknown): string | null {
  return typeof v === "string" && UUID.test(v) ? v.toLowerCase() : null;
}

/** An email address or a phone number has no place in a campaign tag: such a value is dropped whole. */
export function looksPersonal(v: string): boolean {
  return /@|%40/i.test(v) || /^\+[\d\s().-]{7,}$/.test(v);
}

/** A campaign tag: lower case, 100 characters, plain characters only. */
export function tagOrNull(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim().toLowerCase().slice(0, 100);
  return t && !looksPersonal(t) && !/[<>"\u0000-\u001f]/.test(t) ? t : null;
}

/** A page path, without its query or fragment. Long ids and emails in a path are dropped. */
export function pathOrNull(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const p = v.split(/[?#]/)[0].slice(0, 200);
  return /^\/[A-Za-z0-9/_.~-]*$/.test(p) ? p : null;
}

/** A referring site's name only, never the page. */
export function domainOrNull(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const d = v.trim().toLowerCase().slice(0, 100);
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) ? d : null;
}

export function destinationOrNull(v: unknown): Destination | null {
  return DESTINATIONS.includes(v as Destination) ? (v as Destination) : null;
}

/** Google's click references are URL-safe text. */
export function clickIdOrNull(v: unknown): string | null {
  return typeof v === "string" && /^[A-Za-z0-9_-]{10,250}$/.test(v) ? v : null;
}
