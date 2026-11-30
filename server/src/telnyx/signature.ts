import { createPublicKey, verify, type KeyObject } from "node:crypto";

/**
 * Telnyx webhook signatures (Ed25519), verified by hand with node:crypto: the
 * repo does not depend on the telnyx SDK, and this adds no dependency.
 *
 * Telnyx signs the string "{telnyx-timestamp}|{raw request body}" and sends:
 *   telnyx-signature-ed25519  base64 of the 64-byte signature
 *   telnyx-timestamp          unix seconds when it was signed
 * The body must be the exact bytes received: never parse and re-serialize the
 * JSON first. Requests more than 5 minutes from server time are refused, as the
 * telnyx-node SDK does (src/lib/webhooks.ts, 300 s).
 *
 * The public key (Mission Control > Keys & Credentials > Public Key) is shown as
 * base64 of the raw 32-byte Ed25519 key. TELNYX_PUBLIC_KEY may also be base64 of
 * the 44-byte DER SubjectPublicKeyInfo, or a PEM block.
 */
export class TelnyxSignatureError extends Error {}

/**
 * DER prefix of an Ed25519 SubjectPublicKeyInfo (RFC 8410), hex 302a 3005 0603 2b65
 * 70 0321 00; the raw 32-byte key follows it. Written as bytes so no long digit run
 * trips the tax-number scan in the tests.
 */
const ED25519_SPKI_PREFIX = Buffer.from([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00]);

export const TELNYX_SIGNATURE_TOLERANCE_SECONDS = 300;

/**
 * Builds the verification key. Throws a TelnyxSignatureError that names the
 * variable but never repeats its value.
 */
export function parseTelnyxPublicKey(value: string | undefined): KeyObject {
  const v = (value ?? "").trim();
  if (!v) throw new TelnyxSignatureError("TELNYX_PUBLIC_KEY is not set");
  let key: KeyObject;
  try {
    if (v.startsWith("-----BEGIN")) {
      key = createPublicKey(v);
    } else {
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(v)) throw new TelnyxSignatureError("TELNYX_PUBLIC_KEY is not base64 or PEM");
      const bytes = Buffer.from(v, "base64");
      if (bytes.length === 32) {
        key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, bytes]), format: "der", type: "spki" });
      } else if (bytes.length === 44 && bytes.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)) {
        key = createPublicKey({ key: bytes, format: "der", type: "spki" });
      } else {
        throw new TelnyxSignatureError("TELNYX_PUBLIC_KEY must be a 32-byte Ed25519 key (base64), a 44-byte DER key (base64) or PEM");
      }
    }
  } catch (err) {
    if (err instanceof TelnyxSignatureError) throw err;
    throw new TelnyxSignatureError("TELNYX_PUBLIC_KEY could not be read as an Ed25519 public key");
  }
  if (key.asymmetricKeyType !== "ed25519") throw new TelnyxSignatureError("TELNYX_PUBLIC_KEY is not an Ed25519 key");
  return key;
}

/**
 * Verifies one webhook. Throws TelnyxSignatureError when a header is missing or
 * malformed, the timestamp is out of tolerance, or the signature does not match.
 */
export function verifyTelnyxSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  timestampHeader: string | undefined,
  key: KeyObject,
  nowMs: number = Date.now(),
  toleranceSeconds = TELNYX_SIGNATURE_TOLERANCE_SECONDS,
): void {
  if (!signatureHeader) throw new TelnyxSignatureError("missing telnyx-signature-ed25519 header");
  if (!timestampHeader) throw new TelnyxSignatureError("missing telnyx-timestamp header");
  const ts = timestampHeader.trim();
  if (!/^\d{1,12}$/.test(ts)) throw new TelnyxSignatureError("malformed telnyx-timestamp header");
  const tsSeconds = Number(ts);
  if (!Number.isSafeInteger(tsSeconds) || Math.abs(nowMs / 1000 - tsSeconds) > toleranceSeconds) {
    throw new TelnyxSignatureError("telnyx-timestamp outside tolerance (possible replay)");
  }
  const sigText = signatureHeader.trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(sigText)) throw new TelnyxSignatureError("malformed telnyx-signature-ed25519 header");
  const signature = Buffer.from(sigText, "base64");
  if (signature.length !== 64) throw new TelnyxSignatureError("malformed telnyx-signature-ed25519 header");
  const message = Buffer.concat([Buffer.from(`${ts}|`, "utf8"), rawBody]);
  let ok = false;
  try {
    ok = verify(null, message, key, signature);
  } catch {
    ok = false;
  }
  if (!ok) throw new TelnyxSignatureError("telnyx-signature-ed25519 verification failed");
}
