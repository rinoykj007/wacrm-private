import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const h = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock('@/lib/whatsapp/send-message', () => ({
  sendMessageToConversation: h.send,
}));

import {
  applyPosEvent,
  parsePosEvent,
  planOrderUpdate,
  type OrderRow,
  type PosEvent,
} from './events';

const NOW = '2026-12-17T12:00:00.000Z';

function order(over: Partial<OrderRow> = {}): OrderRow {
  return {
    id: 'ord-1',
    account_id: 'acc-1',
    conversation_id: 'conv-1',
    status: 'awaiting_payment',
    order_type: 'collection',
    pos_status: null,
    ...over,
  };
}

function ev(event: string, data: Record<string, unknown> = {}): PosEvent {
  return {
    id: `evt-${event}`,
    event,
    outlet_id: 'out-1',
    occurred_at: NOW,
    data: { crm_order_id: 'ord-1', ...data },
  };
}

describe('parsePosEvent', () => {
  it('accepts a well-formed event', () => {
    expect(
      parsePosEvent({
        id: 'e1',
        event: 'checkout.paid',
        outlet_id: 'o1',
        occurred_at: NOW,
        data: { crm_order_id: 'x' },
      })
    ).toMatchObject({ id: 'e1', event: 'checkout.paid', outlet_id: 'o1' });
  });

  it.each([
    null,
    'x',
    [],
    {},
    { id: 'e', event: 'x' },
    { id: 1, event: 'x', outlet_id: 'o' },
  ])('rejects %j', (bad) => {
    expect(parsePosEvent(bad)).toBeNull();
  });

  it('defaults missing data to an empty object', () => {
    expect(
      parsePosEvent({ id: 'e', event: 'x', outlet_id: 'o' })?.data
    ).toEqual({});
  });
});

describe('planOrderUpdate', () => {
  it('checkout.paid marks the order sent to the POS and thanks the customer', () => {
    const plan = planOrderUpdate(
      ev('checkout.paid', { order_id: 'pos-9', order_number: 1042 }),
      order(),
      NOW
    );
    expect(plan?.update).toMatchObject({
      status: 'sent_to_pos',
      paid_at: NOW,
      pos_order_id: 'pos-9',
      pos_order_number: '1042',
      pos_error: null,
    });
    expect(plan?.message).toContain('#1042');
  });

  it('checkout.paid still applies after the link expired (money was taken)', () => {
    expect(
      planOrderUpdate(ev('checkout.paid'), order({ status: 'payment_expired' }))
        ?.update.status
    ).toBe('sent_to_pos');
  });

  it('checkout.paid is a no-op once already sent to the POS', () => {
    expect(
      planOrderUpdate(ev('checkout.paid'), order({ status: 'sent_to_pos' }))
    ).toBeNull();
  });

  it('checkout.expired only expires an unpaid order', () => {
    expect(planOrderUpdate(ev('checkout.expired'), order())?.update).toEqual({
      status: 'payment_expired',
    });
    expect(
      planOrderUpdate(ev('checkout.expired'), order({ status: 'sent_to_pos' }))
    ).toBeNull();
  });

  it('checkout.failed records the reason and warns the customer', () => {
    const plan = planOrderUpdate(
      ev('checkout.failed', { message: 'Out of stock' }),
      order(),
      NOW
    );
    expect(plan?.update).toMatchObject({
      status: 'failed',
      pos_error: 'Out of stock',
    });
    expect(plan?.message).toMatch(/received your payment/i);
  });

  it('order.status moves forward and words the message by order type', () => {
    expect(
      planOrderUpdate(ev('order.status', { status: 'ready' }), order())?.message
    ).toMatch(/collection/);
    expect(
      planOrderUpdate(
        ev('order.status', { status: 'ready' }),
        order({ order_type: 'delivery' })
      )?.message
    ).toMatch(/on its way shortly/);
    expect(
      planOrderUpdate(ev('order.status', { status: 'preparing' }), order())
        ?.update.pos_status
    ).toBe('preparing');
  });

  it('order.status ignores stale, repeated and unknown statuses', () => {
    const o = order({ status: 'sent_to_pos', pos_status: 'ready' });
    expect(
      planOrderUpdate(ev('order.status', { status: 'preparing' }), o)
    ).toBeNull();
    expect(
      planOrderUpdate(ev('order.status', { status: 'ready' }), o)
    ).toBeNull();
    expect(
      planOrderUpdate(ev('order.status', { status: 'teleported' }), o)
    ).toBeNull();
  });

  it('a completed order cannot be cancelled afterwards', () => {
    expect(
      planOrderUpdate(
        ev('order.status', { status: 'cancelled' }),
        order({ pos_status: 'completed' })
      )
    ).toBeNull();
  });

  it('ignores event types it does not know', () => {
    expect(planOrderUpdate(ev('something.else'), order())).toBeNull();
  });
});

// Minimal chainable fake of the two whatsapp_orders queries.
function fakeDb(row: OrderRow | null) {
  const updates: Record<string, unknown>[] = [];
  const db = {
    from: () => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: row, error: null }),
          }),
        }),
      }),
      update: (u: Record<string, unknown>) => {
        updates.push(u);
        return { eq: () => ({ eq: async () => ({ error: null }) }) };
      },
    }),
  } as unknown as SupabaseClient;
  return { db, updates };
}

describe('applyPosEvent', () => {
  beforeEach(() => {
    h.send.mockReset();
  });

  it('updates the order and notifies the customer', async () => {
    h.send.mockResolvedValue({ messageId: 'm', whatsappMessageId: 'w' });
    const { db, updates } = fakeDb(order());
    const res = await applyPosEvent(
      db,
      'acc-1',
      ev('checkout.paid', { order_id: 'p1', order_number: 7 })
    );
    expect(res).toEqual({ result: 'applied', notified: true });
    expect(updates[0]).toMatchObject({ status: 'sent_to_pos' });
    expect(h.send).toHaveBeenCalledWith(
      db,
      'acc-1',
      expect.objectContaining({
        conversationId: 'conv-1',
        messageType: 'text',
      })
    );
  });

  it('keeps the order update when the WhatsApp message cannot be sent', async () => {
    h.send.mockImplementation(() => {
      throw new Error('outside the 24h window');
    });
    const { db, updates } = fakeDb(order());
    const res = await applyPosEvent(db, 'acc-1', ev('checkout.paid'));
    expect(res).toEqual({ result: 'applied', notified: false });
    expect(updates).toHaveLength(1);
  });

  it('reports an unknown order without touching anything', async () => {
    const { db, updates } = fakeDb(null);
    expect(await applyPosEvent(db, 'acc-1', ev('checkout.paid'))).toEqual({
      result: 'unknown_order',
    });
    expect(updates).toHaveLength(0);
    expect(h.send).not.toHaveBeenCalled();
  });

  it('reports an event with no crm_order_id as unknown_order', async () => {
    const { db } = fakeDb(order());
    const bare = { ...ev('checkout.paid'), data: {} };
    expect(await applyPosEvent(db, 'acc-1', bare)).toEqual({
      result: 'unknown_order',
    });
  });

  it('ignores an event that changes nothing', async () => {
    const { db, updates } = fakeDb(order({ status: 'sent_to_pos' }));
    expect(await applyPosEvent(db, 'acc-1', ev('checkout.paid'))).toEqual({
      result: 'ignored',
    });
    expect(updates).toHaveLength(0);
    expect(h.send).not.toHaveBeenCalled();
  });
});
