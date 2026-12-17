import { describe, it, expect } from 'vitest';

import type { PosMenu, PosQuote } from '@/lib/pos/client';

import {
  buildPosOrderPayload,
  parseAiOrder,
  resolveAiOrder,
  type AiOrderRequest,
} from './ai-order';

const menu: PosMenu = {
  order_type: 'delivery',
  currency: 'EUR',
  categories: [
    {
      id: 'c1',
      label: 'Burgers',
      items: [
        {
          id: 'mi_chicken_burger',
          name: 'Chicken Burger',
          price: 11.5,
          has_choices: true,
          taxes: [{ name: 'VAT', rate: 13.5 }],
          choices: [
            {
              id: 'g_side',
              title: 'Choose Side',
              required: true,
              min: 1,
              max: 1,
              options: [
                { id: 'o_chips', name: 'Chips', price: 0 },
                { id: 'o_wedges', name: 'Wedges', price: 0.5 },
              ],
            },
            {
              id: 'g_extra',
              title: 'Extras',
              required: false,
              min: 0,
              max: 2,
              options: [{ id: 'o_cheese', name: 'Cheese', price: 1 }],
            },
          ],
        },
        {
          id: 'mi_veg_burger',
          name: 'Veg Burger',
          price: 9,
          has_choices: false,
          choices: [],
        },
      ],
    },
  ],
};

function request(over: Partial<AiOrderRequest> = {}): AiOrderRequest {
  return {
    order_type: 'delivery',
    customer_name: 'Aoife Murphy',
    delivery_address: '12 Main Street, Waterford',
    notes: 'No onions please',
    shop: null,
    items: [{ name: 'Chicken Burger', quantity: 2, options: ['Chips'] }],
    ...over,
  };
}

describe('parseAiOrder', () => {
  it('accepts a normal order and cleans it', () => {
    const r = parseAiOrder({
      order_type: 'delivery',
      customer_name: '  Aoife ',
      delivery_address: null,
      notes: null,
      items: [{ name: 'Chicken Burger', quantity: 2, options: ['Chips'] }],
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.order.customer_name).toBe('Aoife');
      expect(r.order.items[0]).toEqual({
        name: 'Chicken Burger',
        quantity: 2,
        options: ['Chips'],
      });
    }
  });

  it('rejects junk, a missing type and empty items', () => {
    expect(parseAiOrder({}).ok).toBe(false);
    expect(parseAiOrder(null).ok).toBe(false);
    expect(parseAiOrder({ order_type: 'delivery', items: [] }).ok).toBe(false);
    expect(
      parseAiOrder({ order_type: 'pickup', items: [{ name: 'x' }] }).ok
    ).toBe(false);
  });

  it('clamps quantity to 1-50', () => {
    const r = parseAiOrder({
      order_type: 'collection',
      items: [
        { name: 'a', quantity: 500 },
        { name: 'b', quantity: 0 },
        { name: 'c', quantity: 'x' },
      ],
    });
    expect(r.ok && r.order.items.map((i) => i.quantity)).toEqual([50, 1, 1]);
  });
});

describe('resolveAiOrder', () => {
  it('maps names to menu ids and choices', () => {
    const r = resolveAiOrder(menu, request());
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.lines).toEqual([
        {
          menu_item_id: 'mi_chicken_burger',
          name: 'Chicken Burger',
          quantity: 2,
          price: 11.5,
          choices: [{ group_id: 'g_side', option_ids: ['o_chips'] }],
          options: ['Chips'],
        },
      ]);
    }
  });

  it('is forgiving about case and extra words', () => {
    const r = resolveAiOrder(
      menu,
      request({
        items: [{ name: 'chicken burger!', quantity: 1, options: ['WEDGES'] }],
      })
    );
    expect(r.ok).toBe(true);
  });

  it('asks for a required option that is missing', () => {
    const r = resolveAiOrder(
      menu,
      request({ items: [{ name: 'Chicken Burger', quantity: 1, options: [] }] })
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.problems[0]).toContain('Chicken Burger needs choose side');
      expect(r.problems[0]).toContain('Chips, Wedges');
    }
  });

  it('reports a dish that is not on the menu instead of guessing', () => {
    const r = resolveAiOrder(
      menu,
      request({ items: [{ name: 'Pizza', quantity: 1, options: [] }] })
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems[0]).toContain('"Pizza"');
  });

  it('reports an option the dish does not have', () => {
    const r = resolveAiOrder(
      menu,
      request({
        items: [
          { name: 'Chicken Burger', quantity: 1, options: ['Chips', 'Gravy'] },
        ],
      })
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems[0]).toContain('"Gravy"');
  });

  it('refuses more options than the group allows', () => {
    const r = resolveAiOrder(menu, {
      ...request(),
      items: [
        {
          name: 'Chicken Burger',
          quantity: 1,
          options: ['Chips', 'Wedges'],
        },
      ],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems[0]).toContain('at most 1');
  });

  it('does not guess when a name fits two dishes', () => {
    const r = resolveAiOrder(
      menu,
      request({ items: [{ name: 'burger', quantity: 1, options: [] }] })
    );
    expect(r.ok).toBe(false);
  });
});

describe('buildPosOrderPayload', () => {
  const quote: PosQuote = {
    items: [],
    subtotal: 23,
    delivery_charge: 4.99,
    driving_distance: 3.2,
    driving_time: 9,
    points: null,
    redeemed_points: 0,
    points_discount: 0,
    total: 27.99,
    currency: 'EUR',
  };

  it('builds the POS order format with prices from the menu and quote', () => {
    const resolved = resolveAiOrder(menu, request());
    if (!resolved.ok) throw new Error('should resolve');
    const payload = buildPosOrderPayload({
      outletId: 'outlet-1',
      orderId: 'ord-1',
      orderType: 'delivery',
      menu,
      lines: resolved.lines,
      quote,
      customer: { phone: '353871234567', name: 'Aoife Murphy' },
      deliveryAddress: '12 Main Street, Waterford',
      notes: 'No onions please',
      payment: { status: 'pending', method: 'online' },
    });
    expect(payload).toMatchObject({
      outlet_id: 'outlet-1',
      order_type: 'delivery',
      status: 'pending',
      source: 'whatsapp',
      external_order_ref: 'wacrm:ord-1',
      total_amount: 27.99,
      payment_status: 'pending',
      customer: {
        phone: '353871234567',
        first_name: 'Aoife',
        last_name: 'Murphy',
      },
      delivery_charge: 4.99,
      delivery_address: '12 Main Street, Waterford',
      delivery_recipient_name: 'Aoife Murphy',
      delivery_distance_km: 3.2,
      estimated_delivery_time_minutes: 9,
      notes: 'WhatsApp order | No onions please',
    });
    expect((payload.items as unknown[])[0]).toEqual({
      id: 'mi_chicken_burger',
      cartItemId: 'wa-1',
      name: 'Chicken Burger',
      price: 11.5,
      quantity: 2,
      taxes: [{ name: 'VAT', rate: 13.5 }],
      selectedModifiers: [
        { groupTitle: 'Choose Side', name: 'Chips', price: 0, required: true },
      ],
    });
  });

  it('leaves out delivery fields for collection', () => {
    const resolved = resolveAiOrder(
      menu,
      request({
        order_type: 'collection',
        items: [{ name: 'Veg Burger', quantity: 1, options: [] }],
      })
    );
    if (!resolved.ok) throw new Error('should resolve');
    const payload = buildPosOrderPayload({
      outletId: 'o',
      orderId: 'x',
      orderType: 'collection',
      menu,
      lines: resolved.lines,
      quote: { ...quote, delivery_charge: 0 },
      customer: { phone: '1', name: null },
      deliveryAddress: null,
      notes: null,
      payment: { status: 'pending', method: 'online' },
    });
    expect(payload).not.toHaveProperty('delivery_address');
    expect(payload.notes).toBe('WhatsApp order');
  });
});
