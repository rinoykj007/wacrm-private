import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { InteractiveMessagePayload } from '@/lib/whatsapp/interactive';

import {
  beginOrder,
  handleOrderInbound,
  type BotDeps,
  type OrderState,
} from './bot';
import { parseMenuCsv, quoteFromMenu } from './crm-menu';

// A whole order against the sample CRM menu, with the same wiring the
// runtime uses for a 'crm' outlet: stored menu, local quote, and a
// checkout that only marks the order as placed.

const menu = parseMenuCsv(
  readFileSync(join(process.cwd(), 'sample-menu.csv'), 'utf8')
);

function start(): OrderState {
  return {
    id: 'ord-crm',
    status: 'choosing_shop',
    outlet_id: null,
    order_type: null,
    customer_name: null,
    delivery_address: null,
    step_context: {},
    pending_choices: [],
    lines: [],
    subtotal: null,
    delivery_charge: 0,
    redeemed_points: 0,
    points_discount: 0,
    total: null,
    currency: 'EUR',
    payment_link_url: null,
  };
}

describe('order from a CRM-stored menu', () => {
  it('runs from menu to "placed" with no payment link', async () => {
    const texts: string[] = [];
    const prompts: InteractiveMessagePayload[] = [];
    const saves: Record<string, unknown>[] = [];
    const deps: BotDeps = {
      contact: { name: 'Test Customer', phone: '+353000000000' },
      now: () => new Date('2026-12-17T12:00:00.000Z'),
      outlets: async () => [{ outlet_id: 'test-crm-menu', name: 'Test shop' }],
      pos: () => ({
        menu: async (orderType) => ({ ...menu, order_type: orderType }),
        quote: async (req) => quoteFromMenu(menu, req),
        checkout: async () => ({ crm_placed: true }),
      }),
      sendText: async (t) => void texts.push(t),
      sendInteractive: async (p) => void prompts.push(p),
      save: async (patch) => void saves.push(patch),
    };
    const tap = (id: string) => ({ text: '', replyId: id });
    const rows = () => {
      const p = prompts.at(-1);
      return p?.kind === 'list'
        ? p.sections.flatMap((s) => s.rows.map((r) => r.id))
        : [];
    };
    const step = async (o: OrderState, id: string) =>
      handleOrderInbound(deps, o, tap(id));

    let o = await beginOrder(deps, start());
    o = await step(o, 'ord:type:collection');
    expect(o.status).toBe('browsing');
    expect(rows()).toEqual(['ord:cat:cat-burgers', 'ord:cat:cat-drinks']);

    o = await step(o, 'ord:cat:cat-burgers');
    o = await step(o, 'ord:item:item-burgers-classic-burger');
    expect(o.status).toBe('choosing_options');

    // Required "Size" group first: pick Large (+2.00).
    o = await step(o, 'ord:opt:opt-size-large');
    expect(o.status).toBe('choosing_options');
    // Optional "Extras" group: Cheese (+1.00), then done.
    expect(rows()).toContain('ord:opt:opt-extras-cheese');
    o = await step(o, 'ord:opt:opt-extras-cheese');
    o = await step(o, 'ord:done');
    expect(o.status).toBe('browsing');
    expect(o.lines[0]).toMatchObject({
      name: 'Classic Burger',
      options: ['Large', 'Cheese'],
    });

    // Add a Cola from Drinks.
    o = await step(o, 'ord:cat:cat-drinks');
    o = await step(o, 'ord:item:item-drinks-cola');
    expect(o.lines).toHaveLength(2);

    o = await step(o, 'ord:checkout');
    expect(o.status).toBe('awaiting_confirmation');
    // (9.50 + 2.00 + 1.00) + 2.50
    expect(o.total).toBe(15);

    o = await step(o, 'ord:confirm');
    expect(o.status).toBe('placed');
    expect(o.payment_link_url).toBeNull();
    expect(saves.at(-1)).toMatchObject({ status: 'placed' });
    expect(texts.at(-1)).toContain('your order is placed');
    expect(texts.at(-1)).toContain('€15.00');
    expect(texts.at(-1)).toContain('collect');
    expect(texts.join(' ')).not.toContain('http');
  });
});
