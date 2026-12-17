import crypto from 'node:crypto';

/**
 * Request signing shared by both directions of the POS integration
 * (CRM -> POS API calls and POS -> CRM events).
 *
 * Header:  X-Wacrm-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>
 * Signed:  HMAC-SHA256(secret, "<t>.<rawBody>")
 *
 * - GET requests are signed over an empty body.
 * - A request older (or newer) than 300 seconds is rejected, which
 *   limits how long a captured request can be replayed.
 * - There is one secret per outlet.
 */

export const POS_SIGNATURE_HEADER = 'x-wacrm-signature';
export const POS_SIGNATURE_TOLERANCE_SECONDS = 300;

function hmacHex(secret: string, timestamp: number, rawBody: string): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
}

/** Build the `X-Wacrm-Signature` header value for an outgoing request. */
export function signPosRequest(
  secret: string,
  rawBody: string,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): string {
  return `t=${nowSeconds},v1=${hmacHex(secret, nowSeconds, rawBody)}`;
}

/**
 * Check the signature on an incoming request. Fails closed: a missing
 * secret, a malformed header, a stale timestamp or a wrong digest all
 * return false. `rawBody` must be the exact bytes received, not a
 * re-serialised JSON object.
 */
export function verifyPosSignature(
  secret: string | null | undefined,
  rawBody: string,
  header: string | null,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): boolean {
  if (!secret || !header) return false;

  let timestamp: number | null = null;
  let signature: string | null = null;
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 't') timestamp = /^\d+$/.test(value) ? Number(value) : null;
    else if (key === 'v1') signature = value;
  }
  if (timestamp === null || !signature) return false;
  if (Math.abs(nowSeconds - timestamp) > POS_SIGNATURE_TOLERANCE_SECONDS) {
    return false;
  }

  const expected = Buffer.from(hmacHex(secret, timestamp, rawBody));
  const received = Buffer.from(signature);
  // timingSafeEqual throws on a length mismatch.
  if (expected.length !== received.length) return false;
  return crypto.timingSafeEqual(expected, received);
}
