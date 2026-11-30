/**
 * The only module that talks to Telnyx Programmable Fax (A6Y2-T195 inbound).
 *
 *   refreshMediaUrl(faxId)  POST /v2/faxes/{id}/actions/refresh, then
 *                           GET /v2/faxes/{id} and read data.media_url
 *   deleteFax(faxId)        DELETE /v2/faxes/{id}
 *   downloadFaxPdf(url)     plain GET of the pre-signed media_url (no auth header)
 *
 * Telnyx calls carry Authorization: Bearer TELNYX_API_KEY. The signed media_url
 * is a pre-signed S3 link, so it is fetched with NO Authorization header.
 *
 * Errors carry an HTTP status code or a short kind only: never a URL, a key or a
 * response body, so they are safe to log and store.
 *
 * UNCONFIRMED (Telnyx docs, checked 30 Nov 2026): the refresh call answers
 * {"data":{"result":"ok"}} without the new link, and whether the new link is
 * readable at once from GET /v2/faxes/{id} is not documented; if it is missing,
 * refreshMediaUrl throws and the sweeper tries again later.
 */

export const TELNYX_API_BASE = "https://api.telnyx.com/v2";
/** Largest fax PDF accepted. IRS EIN replies are one or two pages. */
export const MAX_FAX_PDF_BYTES = 25 * 1024 * 1024;
export const DOWNLOAD_TIMEOUT_MS = 30_000;
export const API_TIMEOUT_MS = 15_000;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** A failed Telnyx or media call. `kind` and `status` are safe to log. */
export class TelnyxFaxError extends Error {
  constructor(
    readonly kind: "expired" | "http" | "too_large" | "not_pdf" | "bad_url" | "network" | "no_media_url" | "no_api_key",
    readonly status: number | null = null,
  ) {
    super(status ? `${kind} (HTTP ${status})` : kind);
  }
  /** What is stored in last_download_error / telnyx_delete_error. */
  get code(): string {
    return this.status ? `${this.kind}:${this.status}` : this.kind;
  }
}

/** Status codes that mean the signed link no longer works (S3 answers 403 once it expires). */
const LINK_GONE = new Set([401, 403, 404, 410]);

function safeFetchError(err: unknown): TelnyxFaxError {
  return err instanceof TelnyxFaxError ? err : new TelnyxFaxError("network");
}

/**
 * Downloads the fax PDF from its signed media_url: https only, no auth header,
 * at most MAX_FAX_PDF_BYTES, must start with %PDF, times out.
 */
export async function downloadFaxPdf(
  mediaUrl: string,
  opts: { fetch?: FetchLike; maxBytes?: number; timeoutMs?: number } = {},
): Promise<Buffer> {
  const doFetch = opts.fetch ?? (globalThis.fetch as FetchLike);
  const maxBytes = opts.maxBytes ?? MAX_FAX_PDF_BYTES;
  let url: URL;
  try {
    url = new URL(mediaUrl);
  } catch {
    throw new TelnyxFaxError("bad_url");
  }
  if (url.protocol !== "https:") throw new TelnyxFaxError("bad_url");
  let res: Response;
  try {
    res = await doFetch(url.toString(), { method: "GET", redirect: "follow", signal: AbortSignal.timeout(opts.timeoutMs ?? DOWNLOAD_TIMEOUT_MS) });
  } catch (err) {
    throw safeFetchError(err);
  }
  if (!res.ok) throw new TelnyxFaxError(LINK_GONE.has(res.status) ? "expired" : "http", res.status);
  // A redirect must not take the download off https.
  if (res.url && !res.url.startsWith("https:")) throw new TelnyxFaxError("bad_url");
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) throw new TelnyxFaxError("too_large");

  const chunks: Buffer[] = [];
  let total = 0;
  try {
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new TelnyxFaxError("too_large");
        }
        chunks.push(Buffer.from(value));
      }
    }
  } catch (err) {
    throw safeFetchError(err);
  }
  const pdf = Buffer.concat(chunks, total);
  if (pdf.length < 5 || pdf.subarray(0, 4).toString("latin1") !== "%PDF") throw new TelnyxFaxError("not_pdf");
  return pdf;
}

export interface TelnyxFaxApi {
  /** Asks Telnyx for a fresh media_url, then reads it. */
  refreshMediaUrl(faxId: string): Promise<string>;
  /** Deletes the fax (and, it is assumed, its media) at Telnyx. */
  deleteFax(faxId: string): Promise<void>;
}

/** Returns null when TELNYX_API_KEY is not set: refresh and delete are then skipped. */
export function createTelnyxFaxApi(opts: { apiKey: string | undefined; fetch?: FetchLike; baseUrl?: string; timeoutMs?: number }): TelnyxFaxApi | null {
  const apiKey = (opts.apiKey ?? "").trim();
  if (!apiKey) return null;
  const doFetch = opts.fetch ?? (globalThis.fetch as FetchLike);
  const base = opts.baseUrl ?? TELNYX_API_BASE;
  const timeoutMs = opts.timeoutMs ?? API_TIMEOUT_MS;

  async function call(method: string, path: string): Promise<Response> {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw safeFetchError(err);
    }
    if (!res.ok) throw new TelnyxFaxError("http", res.status);
    return res;
  }

  return {
    async refreshMediaUrl(faxId: string): Promise<string> {
      const id = encodeURIComponent(faxId);
      await call("POST", `/faxes/${id}/actions/refresh`);
      const res = await call("GET", `/faxes/${id}`);
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        throw new TelnyxFaxError("no_media_url");
      }
      const mediaUrl = (body as { data?: { media_url?: unknown } })?.data?.media_url;
      if (typeof mediaUrl !== "string" || !mediaUrl) throw new TelnyxFaxError("no_media_url");
      return mediaUrl;
    },
    async deleteFax(faxId: string): Promise<void> {
      await call("DELETE", `/faxes/${encodeURIComponent(faxId)}`);
    },
  };
}
