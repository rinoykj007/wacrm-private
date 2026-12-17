import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { signPosRequest, verifyPosSignature } from './signature';

const SECRET = 'outlet-secret';
const NOW = 1_800_000_000;

describe('signPosRequest', () => {
  it('signs "<t>.<body>" with HMAC-SHA256 in the t=,v1= format', () => {
    const body = '{"a":1}';
    const expected = crypto
      .createHmac('sha256', SECRET)
      .update(`${NOW}.${body}`)
      .digest('hex');
    expect(signPosRequest(SECRET, body, NOW)).toBe(`t=${NOW},v1=${expected}`);
  });

  it('signs GET requests over an empty body', () => {
    const expected = crypto
      .createHmac('sha256', SECRET)
      .update(`${NOW}.`)
      .digest('hex');
    expect(signPosRequest(SECRET, '', NOW)).toBe(`t=${NOW},v1=${expected}`);
  });
});

describe('verifyPosSignature', () => {
  const body = '{"id":"evt_1","event":"checkout.paid"}';
  const header = signPosRequest(SECRET, body, NOW);

  it('accepts a valid signature', () => {
    expect(verifyPosSignature(SECRET, body, header, NOW)).toBe(true);
  });

  it('accepts the edge of the 300 s tolerance, rejects beyond it', () => {
    expect(verifyPosSignature(SECRET, body, header, NOW + 300)).toBe(true);
    expect(verifyPosSignature(SECRET, body, header, NOW - 300)).toBe(true);
    expect(verifyPosSignature(SECRET, body, header, NOW + 301)).toBe(false);
    expect(verifyPosSignature(SECRET, body, header, NOW - 301)).toBe(false);
  });

  it('rejects a changed body, a wrong secret and a tampered digest', () => {
    expect(verifyPosSignature(SECRET, body + ' ', header, NOW)).toBe(false);
    expect(verifyPosSignature('other', body, header, NOW)).toBe(false);
    const tampered = header.slice(0, -1) + (header.endsWith('0') ? '1' : '0');
    expect(verifyPosSignature(SECRET, body, tampered, NOW)).toBe(false);
  });

  it('rejects a timestamp that was edited after signing', () => {
    const edited = header.replace(`t=${NOW}`, `t=${NOW + 10}`);
    expect(verifyPosSignature(SECRET, body, edited, NOW + 10)).toBe(false);
  });

  it('fails closed on missing or malformed input', () => {
    expect(verifyPosSignature(SECRET, body, null, NOW)).toBe(false);
    expect(verifyPosSignature(SECRET, body, '', NOW)).toBe(false);
    expect(verifyPosSignature(null, body, header, NOW)).toBe(false);
    expect(verifyPosSignature('', body, header, NOW)).toBe(false);
    expect(verifyPosSignature(SECRET, body, 'v1=abc', NOW)).toBe(false);
    expect(verifyPosSignature(SECRET, body, `t=${NOW}`, NOW)).toBe(false);
    expect(verifyPosSignature(SECRET, body, `t=abc,v1=00`, NOW)).toBe(false);
    expect(verifyPosSignature(SECRET, body, `t=${NOW},v1=short`, NOW)).toBe(
      false
    );
  });
});
