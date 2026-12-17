import { beforeEach, describe, expect, it } from 'vitest';

import { PosApiError, type PosMenu, type PosQuote } from '@/lib/pos/client';
import type { InteractiveMessagePayload } from '@/lib/whatsapp/interactive';

import {
  beginOrder,
  clip,
  extractPaymentLink,
  handleOrderInbound,
  money,
  repromptOrder,
  submitAiOrder,
  type BotDeps,
  type OrderState,
} from './bot';

// ---------- fixtures ----------

const MENU: PosMenu = {
  order_type: 'collection',
  currency: 'EUR',
  categories: [
    {
      id: 'cat-burgers',
      label: 'Burgers',
      items: [
        {
          id: 'item-plain',
          name: 'Classic Burger',
          price: 8.5,
          has_choices: false,
          choices: [],
        },
        {
          id: 'item-combo',
          name: 'Burger Combo',
          description: 'With a side and a drink',
          price: 11,
          has_choices: true,
          choices: [
            {
              id: 'g-side',
              title: 'Pick a side',
              required: true,
              min: 1,
              max: 1,
              options: [
                { id: 'o-fries', name: 'Fries', price: 0 },
                { id: 'o-salad', name: 'Salad', price: 1 },
              ],
            },
            {
              id: 'g-sauce',
              title: 'Sauces',
              required: false,
              min: 0,
              max: 2,
              options: [
                { id: 'o-mayo', name: 'Mayo', price: 0 },
                { id: 'o-bbq', name: 'BBQ', price: 0 },
                { id: 'o-chilli', name: 'Chilli', price: 0 },
              ],
            },
          ],
        },
      ],
    },
    { id: 'cat-empty', label: 'Sold out', items: [] },
  ],
};

const QUOTE: PosQuote = {
  items: [],
  subtotal: 8.5,
  delivery_charge: 0,
  points: null,
  redeemed_points: 0,
  points_discount: 0,
  total: 8.5,
  currency: 'EUR',
};

function blank(over: Partial<OrderState> = {}): OrderState {
  return {
    id: 'ord-1',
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
    ...over,
  };
}

interface Harness {
  deps: BotDeps;
  texts: string[];
  prompts: InteractiveMessagePayload[];
  saves: Record<string, unknown>[];
  quotes: unknown[];
  checkouts: unknown[];
  state: {
    menu: PosMenu;
    quote: () => Promise<PosQuote>;
    checkout: () => Promise<unknown>;
  };
  outlets: { outlet_id: string; name: string }[];
}

function harness(
  contact = { name: 'Rinoy' as string | null, phone: '+353894168409' }
): Harness {
  const h: Harness = {
    texts: [],
    prompts: [],
    saves: [],
    quotes: [],
    checkouts: [],
    outlets: [{ outlet_id: 'out-1', name: 'Bell Pepper Dublin' }],
    state: {
      menu: MENU,
      quote: async () => QUOTE,
      checkout: async () => ({ url: 'https://pay.example/abc' }),
    },
    deps: undefined as unknown as BotDeps,
  };
  h.deps = {
    contact,
    now: () => new Date('2026-12-17T12:00:00.000Z'),
    outlets: async () => h.outlets,
    pos: () => ({
      menu: async () => h.state.menu,
      quote: async (req) => {
        h.quotes.push(req);
        return h.state.quote();
      },
      checkout: async (req) => {
        h.checkouts.push(req);
        return h.state.checkout() as never;
      },
    }),
    sendText: async (t) => {
      h.texts.push(t);
    },
    sendInteractive: async (p) => {
      h.prompts.push(p);
    },
    save: async (patch) => {
      h.saves.push(patch);
    },
  };
  return h;
}

const tap = (id: string) => ({ text: '', replyId: id });
const say = (text: string) => ({ text, replyId: null });
const last = (h: Harness) => h.prompts[h.prompts.length - 1];
const rowIds = (p: InteractiveMessagePayload) =>
  p.kind === 'list' ? p.sections.flatMap((s) => s.rows.map((r) => r.id)) : [];

async function go(
  h: Harness,
  order: OrderState,
  ...inputs: ReturnType<typeof tap>[]
) {
  let o = order;
  for (const i of inputs) o = await handleOrderInbound(h.deps, o, i);
  return o;
}

// ---------- tests ----------

describe('helpers', () => {
  it('clips to Meta limits with an ellipsis', () => {
    expect(clip('short', 24)).toBe('short');
    expect(clip('x'.repeat(40), 24)).toHaveLength(24);
    expect(clip('x'.repeat(40), 24).endsWith('…')).toBe(true);
  });
  it('formats money', () => {
    expect(money(8.5)).toBe('€8.50');
  });
  it('finds the payment link in common response shapes', () => {
    expect(extractPaymentLink({ url: 'https://a.b/c' })?.url).toBe(
      'https://a.b/c'
    );
    expect(
      extractPaymentLink({
        data: { payment_link: 'https://a.b/d', expires_at: 'T' },
      })
    ).toEqual({ url: 'https://a.b/d', expiresAt: 'T' });
    expect(extractPaymentLink({ url: 'javascript:alert(1)' })).toBeNull();
    expect(extractPaymentLink({})).toBeNull();
  });
});

describe('starting an order', () => {
  it('skips the shop question when there is one outlet', async () => {
    const h = harness();
    const o = await beginOrder(h.deps, blank());
    expect(o.status).toBe('choosing_type');
    expect(o.outlet_id).toBe('out-1');
    expect(last(h).kind).toBe('buttons');
  });

  it('asks which shop when there are several', async () => {
    const h = harness();
    h.outlets.push({ outlet_id: 'out-2', name: 'Bell Pepper Cork' });
    const o = await beginOrder(h.deps, blank());
    expect(o.status).toBe('choosing_shop');
    expect(rowIds(last(h))).toEqual(['ord:shop:out-1', 'ord:shop:out-2']);
    const next = await go(h, o, tap('ord:shop:out-2'));
    expect(next.outlet_id).toBe('out-2');
    expect(next.status).toBe('choosing_type');
  });

  it('cancels politely when no outlet is linked', async () => {
    const h = harness();
    h.outlets.length = 0;
    const o = await beginOrder(h.deps, blank());
    expect(o.status).toBe('cancelled');
    expect(h.texts[0]).toMatch(/not available/);
  });
});

describe('a full collection order', () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  it('goes from menu to payment link', async () => {
    let o = await beginOrder(h.deps, blank());
    o = await go(h, o, tap('ord:type:collection'));
    expect(o.status).toBe('browsing');
    // Empty categories are hidden.
    expect(rowIds(last(h))).toEqual(['ord:cat:cat-burgers']);

    o = await go(h, o, tap('ord:cat:cat-burgers'));
    expect(rowIds(last(h))).toEqual([
      'ord:item:item-plain',
      'ord:item:item-combo',
      'ord:back',
    ]);

    o = await go(h, o, tap('ord:item:item-plain'));
    expect(o.lines).toHaveLength(1);
    expect(o.lines[0]).toMatchObject({
      menu_item_id: 'item-plain',
      quantity: 1,
    });
    expect(last(h).kind).toBe('buttons');

    o = await go(h, o, tap('ord:checkout'));
    expect(o.status).toBe('awaiting_confirmation');
    expect(o.total).toBe(8.5);
    expect(h.quotes[0]).toMatchObject({
      order_type: 'collection',
      lines: [{ menu_item_id: 'item-plain', quantity: 1 }],
    });

    o = await go(h, o, tap('ord:confirm'));
    expect(o.status).toBe('awaiting_payment');
    expect(o.payment_link_url).toBe('https://pay.example/abc');
    expect(h.checkouts[0]).toMatchObject({
      crm_order_id: 'ord-1',
      customer: { phone: '+353894168409', name: 'Rinoy' },
    });
    expect(h.texts.at(-1)).toContain('https://pay.example/abc');
    expect(h.saves.at(-1)).toMatchObject({
      payment_expires_at: '2026-12-17T12:15:00.000Z',
    });
  });

  it('adding the same item twice raises the quantity', async () => {
    let o = await beginOrder(h.deps, blank());
    o = await go(
      h,
      o,
      tap('ord:type:collection'),
      tap('ord:cat:cat-burgers'),
      tap('ord:item:item-plain'),
      tap('ord:add'),
      tap('ord:cat:cat-burgers'),
      tap('ord:item:item-plain')
    );
    expect(o.lines).toHaveLength(1);
    expect(o.lines[0].quantity).toBe(2);
  });

  it('asks the choice groups of a combo and sends them to the POS', async () => {
    let o = await beginOrder(h.deps, blank());
    o = await go(
      h,
      o,
      tap('ord:type:collection'),
      tap('ord:cat:cat-burgers'),
      tap('ord:item:item-combo')
    );
    expect(o.status).toBe('choosing_options');
    expect(rowIds(last(h))).toEqual(['ord:opt:o-fries', 'ord:opt:o-salad']);

    // Single choice advances on its own.
    o = await go(h, o, tap('ord:opt:o-salad'));
    expect(o.status).toBe('choosing_options');
    expect(rowIds(last(h))).toContain('ord:done'); // optional group: "No thanks"

    // Multi choice: two picks (the maximum) finish the group.
    o = await go(h, o, tap('ord:opt:o-mayo'));
    expect(rowIds(last(h))).toContain('ord:done');
    o = await go(h, o, tap('ord:opt:o-bbq'));

    expect(o.status).toBe('browsing');
    expect(o.lines[0]).toMatchObject({
      menu_item_id: 'item-combo',
      choices: [
        { group_id: 'g-side', option_ids: ['o-salad'] },
        { group_id: 'g-sauce', option_ids: ['o-mayo', 'o-bbq'] },
      ],
      options: ['Salad', 'Mayo', 'BBQ'],
    });
  });

  it('lets the customer skip an optional group', async () => {
    let o = await beginOrder(h.deps, blank());
    o = await go(
      h,
      o,
      tap('ord:type:collection'),
      tap('ord:cat:cat-burgers'),
      tap('ord:item:item-combo'),
      tap('ord:opt:o-fries'),
      tap('ord:done')
    );
    expect(o.lines[0].choices).toEqual([
      { group_id: 'g-side', option_ids: ['o-fries'] },
    ]);
  });

  it('does not let a required group be skipped', async () => {
    let o = await beginOrder(h.deps, blank());
    o = await go(
      h,
      o,
      tap('ord:type:collection'),
      tap('ord:cat:cat-burgers'),
      tap('ord:item:item-combo'),
      tap('ord:done')
    );
    expect(o.status).toBe('choosing_options');
    expect(o.pending_choices[0].id).toBe('g-side');
  });

  it('clears the basket', async () => {
    let o = await beginOrder(h.deps, blank());
    o = await go(
      h,
      o,
      tap('ord:type:collection'),
      tap('ord:cat:cat-burgers'),
      tap('ord:item:item-plain'),
      tap('ord:clear')
    );
    expect(o.lines).toEqual([]);
  });
});

describe('delivery', () => {
  it('asks for the address and re-asks when the POS rejects it', async () => {
    const h = harness({ name: 'Rinoy', phone: '+353894168409' });
    let o = await beginOrder(h.deps, blank());
    o = await go(
      h,
      o,
      tap('ord:type:delivery'),
      tap('ord:cat:cat-burgers'),
      tap('ord:item:item-plain'),
      tap('ord:checkout')
    );
    expect(o.status).toBe('awaiting_details');
    expect(h.texts.at(-1)).toMatch(/delivery address/i);

    h.state.quote = async () => {
      throw new PosApiError('Sorry, we do not deliver to that address.', 422);
    };
    o = await handleOrderInbound(h.deps, o, say('1 Far Away Road'));
    expect(h.texts.at(-1)).toContain('do not deliver');
    expect(o.delivery_address).toBeNull();
    expect(o.step_context.awaiting).toBe('address');

    h.state.quote = async () => ({ ...QUOTE, delivery_charge: 3, total: 11.5 });
    o = await handleOrderInbound(h.deps, o, say('12 Main Street, X91 ABCD'));
    expect(o.status).toBe('awaiting_confirmation');
    expect(o.delivery_charge).toBe(3);
    expect(h.quotes.at(-1)).toMatchObject({
      order_type: 'delivery',
      delivery_address: '12 Main Street, X91 ABCD',
    });
  });

  it('asks for a name when the contact has none', async () => {
    const h = harness({ name: null, phone: '+353894168409' });
    let o = await beginOrder(h.deps, blank());
    o = await go(
      h,
      o,
      tap('ord:type:collection'),
      tap('ord:cat:cat-burgers'),
      tap('ord:item:item-plain'),
      tap('ord:checkout')
    );
    expect(h.texts.at(-1)).toMatch(/name/i);
    o = await handleOrderInbound(h.deps, o, say('Aoife'));
    expect(o.customer_name).toBe('Aoife');
    expect(o.status).toBe('awaiting_confirmation');
  });
});

describe('loyalty points', () => {
  it('offers rewards, re-quotes with the chosen one, and can be declined', async () => {
    const h = harness();
    h.state.quote = async () => ({
      ...QUOTE,
      points: {
        balance: 250,
        customer_known: true,
        rewards: [
          { program_id: 'prog-1', name: '€5 off', points: 200, discount: 5 },
        ],
      },
    });
    let o = await beginOrder(h.deps, blank());
    o = await go(
      h,
      o,
      tap('ord:type:collection'),
      tap('ord:cat:cat-burgers'),
      tap('ord:item:item-plain'),
      tap('ord:checkout')
    );
    expect(o.status).toBe('choosing_points');
    expect(rowIds(last(h))).toEqual(['ord:points:prog-1', 'ord:points:no']);

    h.state.quote = async () => ({
      ...QUOTE,
      redeemed_points: 200,
      points_discount: 5,
      total: 3.5,
    });
    const used = await go(h, o, tap('ord:points:prog-1'));
    expect(h.quotes.at(-1)).toMatchObject({ redeem: { program_id: 'prog-1' } });
    expect(used.status).toBe('awaiting_confirmation');
    expect(used.total).toBe(3.5);

    const declined = await go(h, o, tap('ord:points:no'));
    expect(declined.status).toBe('awaiting_confirmation');
  });
});

describe('payment problems and cancelling', () => {
  async function toConfirmation(h: Harness) {
    let o = await beginOrder(h.deps, blank());
    o = await go(
      h,
      o,
      tap('ord:type:collection'),
      tap('ord:cat:cat-burgers'),
      tap('ord:item:item-plain'),
      tap('ord:checkout')
    );
    return o;
  }

  it('says so when the order was already paid (409)', async () => {
    const h = harness();
    const o = await toConfirmation(h);
    h.state.checkout = async () => {
      throw new PosApiError('already paid', 409);
    };
    const after = await go(h, o, tap('ord:confirm'));
    expect(after.status).toBe('awaiting_confirmation');
    expect(h.texts.at(-1)).toMatch(/already been paid/);
  });

  it('keeps the customer at the summary when the payment provider fails (502)', async () => {
    const h = harness();
    const o = await toConfirmation(h);
    h.state.checkout = async () => {
      throw new PosApiError('adyen down', 502);
    };
    const after = await go(h, o, tap('ord:confirm'));
    expect(after.status).toBe('awaiting_confirmation');
    expect(h.texts.at(-1)).toMatch(/payment provider/);
    expect(last(h).kind).toBe('buttons');
  });

  it('sends the customer back to the menu when the total is too small (400)', async () => {
    const h = harness();
    const o = await toConfirmation(h);
    h.state.checkout = async () => {
      throw new PosApiError('total too small', 400);
    };
    const after = await go(h, o, tap('ord:confirm'));
    expect(after.status).toBe('browsing');
  });

  it('stays put and apologises when the POS is unreachable', async () => {
    const h = harness();
    const o = await toConfirmation(h);
    h.state.checkout = async () => {
      throw new PosApiError('Could not reach the POS', 503);
    };
    const after = await go(h, o, tap('ord:confirm'));
    expect(after.status).toBe('awaiting_confirmation');
    expect(h.texts.at(-1)).toMatch(/try again/i);
  });

  it('fails softly when the POS returns no payment link', async () => {
    const h = harness();
    const o = await toConfirmation(h);
    h.state.checkout = async () => ({});
    const after = await go(h, o, tap('ord:confirm'));
    expect(after.status).toBe('awaiting_confirmation');
    expect(after.payment_link_url).toBeNull();
  });

  it('cancels from a button or by typing cancel, at any step', async () => {
    const h = harness();
    let o = await toConfirmation(h);
    o = await go(h, o, tap('ord:cancel'));
    expect(o.status).toBe('cancelled');

    const h2 = harness();
    let o2 = await beginOrder(h2.deps, blank());
    o2 = await handleOrderInbound(h2.deps, o2, say('Cancel'));
    expect(o2.status).toBe('cancelled');
  });

  it('warns about the link when cancelling during payment', async () => {
    const h = harness();
    const o = await go(h, await toConfirmation(h), tap('ord:confirm'));
    const after = await handleOrderInbound(h.deps, o, say('cancel'));
    expect(after.status).toBe('cancelled');
    expect(h.texts.at(-1)).toMatch(/already paid/);
  });

  it('resends the payment link when the customer writes while waiting', async () => {
    const h = harness();
    let o = await go(h, await toConfirmation(h), tap('ord:confirm'));
    const before = h.checkouts.length;
    o = await handleOrderInbound(h.deps, o, say('hello?'));
    expect(o.status).toBe('awaiting_payment');
    expect(h.checkouts.length).toBe(before + 1);
    expect(h.texts.at(-1)).toContain('https://pay.example/abc');
  });
});

describe('WhatsApp limits and unexpected input', () => {
  it('never sends a list with more than 10 rows, and pages long menus', async () => {
    const h = harness();
    h.state.menu = {
      ...MENU,
      categories: Array.from({ length: 25 }, (_, i) => ({
        id: `c${i}`,
        label: `Category number ${i} with a very long name`,
        items: [
          {
            id: `i${i}`,
            name: `Item ${i}`,
            price: 1,
            has_choices: false,
            choices: [],
          },
        ],
      })),
    };
    let o = await beginOrder(h.deps, blank());
    o = await go(h, o, tap('ord:type:collection'));
    const seen = new Set<string>();
    for (let page = 0; page < 5; page++) {
      const p = last(h);
      if (p.kind !== 'list') throw new Error('expected a list');
      const rows = p.sections.flatMap((s) => s.rows);
      expect(rows.length).toBeLessThanOrEqual(10);
      rows.forEach((r) => {
        expect(r.title.length).toBeLessThanOrEqual(24);
        seen.add(r.id);
      });
      if (!rows.some((r) => r.id === 'ord:more')) break;
      o = await go(h, o, tap('ord:more'));
    }
    const categoryIds = [...seen].filter((id) => id.startsWith('ord:cat:'));
    expect(categoryIds).toHaveLength(25);
  });

  it('shows the checkout row once there is something in the basket', async () => {
    const h = harness();
    const o = await beginOrder(h.deps, blank());
    await go(
      h,
      o,
      tap('ord:type:collection'),
      tap('ord:cat:cat-burgers'),
      tap('ord:item:item-plain'),
      tap('ord:add')
    );
    expect(rowIds(last(h))).toContain('ord:checkout');
  });

  it('re-sends the current prompt for input it does not understand', async () => {
    const h = harness();
    const o = await go(
      h,
      await beginOrder(h.deps, blank()),
      tap('ord:type:collection')
    );
    const before = h.prompts.length;
    await handleOrderInbound(h.deps, o, say('what is the weather'));
    expect(h.prompts.length).toBe(before + 1);
    expect(rowIds(last(h))).toEqual(['ord:cat:cat-burgers']);
  });

  it('ignores a tap on an unknown item and a stale option', async () => {
    const h = harness();
    const o = await go(
      h,
      await beginOrder(h.deps, blank()),
      tap('ord:type:collection')
    );
    const after = await go(h, o, tap('ord:item:does-not-exist'));
    expect(after.lines).toEqual([]);
    expect(after.status).toBe('browsing');
  });

  it('can re-send the prompt for any open status', async () => {
    const h = harness();
    const o = await go(
      h,
      await beginOrder(h.deps, blank()),
      tap('ord:type:collection')
    );
    const again = await repromptOrder(h.deps, o);
    expect(again.status).toBe('browsing');
    expect(last(h).kind).toBe('list');
  });
});

describe('submitAiOrder', () => {
  const details = {
    outlet_id: 'out-1',
    order_type: 'collection' as const,
    customer_name: 'Sam',
    delivery_address: null,
    notes: 'No onions please',
    lines: [
      {
        menu_item_id: 'item-plain',
        name: 'Classic Burger',
        quantity: 1,
        price: 8.5,
        choices: [],
        options: [],
      },
    ],
  };

  it('prices the order, sends the total and the payment link, with no buttons', async () => {
    const h = harness();
    const r = await submitAiOrder(h.deps, blank(), details);
    expect(r.ok).toBe(true);
    expect(r.order.status).toBe('awaiting_payment');
    expect(h.prompts).toEqual([]);
    expect(h.texts[0]).toContain('1 x Classic Burger');
    expect(h.texts[0]).toContain('Total');
    expect(h.texts[1]).toContain('https://pay.example/abc');
    expect(h.checkouts[0]).toMatchObject({
      note: 'No onions please',
      customer: { name: 'Sam' },
      order_type: 'collection',
    });
  });

  it('asks for another address when the POS rejects it', async () => {
    const h = harness();
    h.state.quote = async () => {
      throw new PosApiError('We do not deliver there.', 422);
    };
    const r = await submitAiOrder(h.deps, blank(), {
      ...details,
      order_type: 'delivery',
      delivery_address: 'Far away',
    });
    expect(r.ok).toBe(false);
    expect(h.texts[0]).toContain('We do not deliver there.');
    expect(h.texts[0]).toContain('different delivery address');
    expect(h.checkouts).toEqual([]);
  });
});
