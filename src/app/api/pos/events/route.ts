import { NextResponse } from 'next/server';

import { decrypt } from '@/lib/whatsapp/encryption';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { applyPosEvent, parsePosEvent } from '@/lib/pos/events';
import { POS_SIGNATURE_HEADER, verifyPosSignature } from '@/lib/pos/signature';

export const maxDuration = 30;

const INVALID = () =>
  NextResponse.json({ error: 'Invalid signature' }, { status: 401 });

/**
 * POST /api/pos/events
 *
 * The BellPepper POS reports payment and kitchen progress here. Every
 * request is signed with the outlet's shared secret:
 *   X-Wacrm-Signature: t=<unix>,v1=<HMAC-SHA256(secret, "<t>.<rawBody>")>
 *
 * Order of checks (nothing is trusted before the signature passes):
 *   1. read the raw body, find the outlet it names,
 *   2. verify the signature with that outlet's secret (300 s tolerance),
 *   3. claim the event id so a redelivery is ignored,
 *   4. apply it and notify the customer.
 *
 * An unknown outlet gets the same 401 as a bad signature so the
 * endpoint cannot be used to discover outlet ids.
 */
export async function POST(request: Request) {
  const rawBody = await request.text();

  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  const event = parsePosEvent(json);
  if (!event) {
    return NextResponse.json({ error: 'Invalid event' }, { status: 400 });
  }

  const db = supabaseAdmin();

  const { data: outlet, error: outletError } = await db
    .from('pos_outlets')
    .select('account_id, webhook_secret_encrypted, enabled')
    .eq('outlet_id', event.outlet_id)
    .maybeSingle();
  if (outletError) {
    console.error('[pos] outlet lookup failed:', outletError.message);
    return NextResponse.json({ error: 'Server error' }, { status: 500 });
  }
  // A CRM-menu outlet has no secret and never receives POS events.
  if (!outlet || !outlet.enabled || !outlet.webhook_secret_encrypted) {
    return INVALID();
  }

  let secret: string;
  try {
    secret = decrypt(outlet.webhook_secret_encrypted as string);
  } catch {
    console.error('[pos] could not decrypt the secret for an outlet');
    return NextResponse.json({ error: 'Server error' }, { status: 500 });
  }

  if (
    !verifyPosSignature(
      secret,
      rawBody,
      request.headers.get(POS_SIGNATURE_HEADER)
    )
  ) {
    return INVALID();
  }

  const accountId = outlet.account_id as string;

  // Claim the event id. A unique violation means we already handled it.
  const { error: claimError } = await db.from('pos_events').insert({
    id: event.id,
    account_id: accountId,
    outlet_id: event.outlet_id,
    event: event.event,
  });
  if (claimError) {
    if (claimError.code === '23505') {
      return NextResponse.json({ status: 'duplicate' });
    }
    console.error('[pos] could not record event:', claimError.message);
    return NextResponse.json({ error: 'Server error' }, { status: 500 });
  }

  try {
    const result = await applyPosEvent(db, accountId, event);
    return NextResponse.json({ status: result.result });
  } catch (err) {
    // Release the claim so the POS's retry is processed, not dropped.
    await db.from('pos_events').delete().eq('id', event.id);
    console.error(
      '[pos] could not apply event:',
      err instanceof Error ? err.message : err
    );
    return NextResponse.json({ error: 'Server error' }, { status: 500 });
  }
}
