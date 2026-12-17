import type {
  PosMenu,
  PosMenuChoice,
  PosMenuItem,
  PosOrderType,
  PosQuote,
} from '@/lib/pos/client';

import type { CartLine } from './bot';

/**
 * AI order-taking: the model chats with the customer, collects the order
 * and emits it as JSON (`[[ORDER]]{...}[[/ORDER]]`). Nothing in that JSON
 * is trusted. This module checks every item and option against the live
 * menu, and takes prices and totals only from the POS.
 */

/** What the model is allowed to say about an order. No prices. */
export interface AiOrderRequest {
  order_type: PosOrderType;
  customer_name: string | null;
  delivery_address: string | null;
  notes: string | null;
  items: { name: string; quantity: number; options: string[] }[];
  /** Shop name, only needed when the account has more than one. */
  shop: string | null;
}

export type ParsedAiOrder =
  { ok: true; order: AiOrderRequest } | { ok: false; problem: string };

function str(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const v = value.replace(/\s+/g, ' ').trim();
  return v ? v.slice(0, max) : null;
}

/** Check the raw JSON the model produced. */
export function parseAiOrder(raw: unknown): ParsedAiOrder {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, problem: 'The order was not valid.' };
  }
  const r = raw as Record<string, unknown>;
  const type = r.order_type === 'delivery' ? 'delivery' : 'collection';
  if (r.order_type !== 'delivery' && r.order_type !== 'collection') {
    return {
      ok: false,
      problem: 'Is this order for collection or delivery?',
    };
  }
  if (!Array.isArray(r.items) || r.items.length === 0) {
    return { ok: false, problem: 'The order has no items.' };
  }
  const items: AiOrderRequest['items'] = [];
  for (const entry of r.items.slice(0, 30)) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    const name = str(e.name, 120);
    if (!name) continue;
    const qty = Math.floor(Number(e.quantity ?? 1));
    const options = Array.isArray(e.options)
      ? e.options
          .map((o) => str(o, 80))
          .filter((o): o is string => o !== null)
          .slice(0, 20)
      : [];
    items.push({
      name,
      quantity: Number.isFinite(qty) ? Math.min(Math.max(qty, 1), 50) : 1,
      options,
    });
  }
  if (items.length === 0) {
    return { ok: false, problem: 'The order has no items.' };
  }
  return {
    ok: true,
    order: {
      order_type: type,
      customer_name: str(r.customer_name, 80),
      delivery_address: str(r.delivery_address, 300),
      notes: str(r.notes, 300),
      items,
      shop: str(r.shop, 80),
    },
  };
}

// ------------------------------------------------------------
// Matching names to the menu
// ------------------------------------------------------------

function norm(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** The one candidate that best fits `wanted`, or null if none or tied. */
function pickByName<T>(
  wanted: string,
  candidates: T[],
  nameOf: (c: T) => string,
  idOf: (c: T) => string
): T | null {
  const w = norm(wanted);
  if (!w) return null;
  const byId = candidates.find((c) => idOf(c) === wanted);
  if (byId) return byId;

  const exact = candidates.filter((c) => norm(nameOf(c)) === w);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return null;

  const words = w.split(' ');
  const contains = candidates.filter((c) => {
    const n = norm(nameOf(c));
    return n.includes(w) || w.includes(n) || words.every((x) => n.includes(x));
  });
  return contains.length === 1 ? contains[0] : null;
}

function allItems(menu: PosMenu): PosMenuItem[] {
  return menu.categories.flatMap((c) => c.items);
}

export type ResolvedOrder =
  { ok: true; lines: CartLine[] } | { ok: false; problems: string[] };

function optionList(group: PosMenuChoice): string {
  return group.options
    .slice(0, 8)
    .map((o) => o.name)
    .join(', ');
}

/**
 * Turn the model's items into cart lines the POS understands. Anything
 * unknown or incomplete becomes a plain-English problem, which is sent to
 * the customer so the chat can fix it.
 */
export function resolveAiOrder(
  menu: PosMenu,
  request: AiOrderRequest
): ResolvedOrder {
  const items = allItems(menu);
  const lines: CartLine[] = [];
  const problems: string[] = [];

  for (const wanted of request.items) {
    const item = pickByName(
      wanted.name,
      items,
      (i) => i.name,
      (i) => i.id
    );
    if (!item) {
      problems.push(
        `I couldn't find "${wanted.name}" on our ordering menu. Could you tell me which dish you mean?`
      );
      continue;
    }

    const answers = new Map<string, Set<string>>();
    const optionNames: string[] = [];
    let optionProblem = false;
    for (const optName of wanted.options) {
      const group = item.choices.find((g) =>
        pickByName(
          optName,
          g.options,
          (o) => o.name,
          (o) => o.id
        )
      );
      const opt = group
        ? pickByName(
            optName,
            group.options,
            (o) => o.name,
            (o) => o.id
          )
        : null;
      if (!group || !opt) {
        problems.push(`"${optName}" isn't an option for ${item.name}.`);
        optionProblem = true;
        continue;
      }
      const set = answers.get(group.id) ?? new Set<string>();
      set.add(opt.id);
      answers.set(group.id, set);
      optionNames.push(opt.name);
    }
    if (optionProblem) continue;

    const choices: CartLine['choices'] = [];
    let missing = false;
    for (const group of item.choices) {
      const picked = answers.get(group.id);
      const count = picked?.size ?? 0;
      const min = group.required ? Math.max(group.min, 1) : group.min;
      if (count < min) {
        problems.push(
          `${item.name} needs ${group.title.toLowerCase()}: ${optionList(group)}. Which would you like?`
        );
        missing = true;
        continue;
      }
      if (group.max > 0 && count > group.max) {
        problems.push(
          `For ${item.name} you can pick at most ${group.max} for ${group.title.toLowerCase()}.`
        );
        missing = true;
        continue;
      }
      if (picked && count > 0) {
        choices.push({ group_id: group.id, option_ids: [...picked] });
      }
    }
    if (missing) continue;

    lines.push({
      menu_item_id: item.id,
      name: item.name,
      quantity: wanted.quantity,
      price: item.price,
      choices,
      options: optionNames,
    });
  }

  return problems.length > 0 ? { ok: false, problems } : { ok: true, lines };
}

// ------------------------------------------------------------
// The order record sent to the POS
// ------------------------------------------------------------

export interface PosOrderPayloadInput {
  outletId: string;
  orderId: string;
  orderType: PosOrderType;
  menu: PosMenu;
  lines: CartLine[];
  quote: PosQuote;
  customer: { phone: string; name: string | null };
  deliveryAddress: string | null;
  notes: string | null;
  payment: {
    status: 'pending' | 'paid';
    method: 'online' | 'cash';
    paymentLinkId?: string | null;
    pspReference?: string | null;
  };
}

function splitName(name: string | null): {
  first_name: string;
  last_name: string;
} {
  const parts = (name ?? '').trim().split(/\s+/).filter(Boolean);
  return {
    first_name: parts[0] ?? '',
    last_name: parts.slice(1).join(' '),
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * The finished order in the POS order format. Every price and total
 * comes from the menu and the POS quote, never from the AI.
 */
export function buildPosOrderPayload(
  input: PosOrderPayloadInput
): Record<string, unknown> {
  const { menu, lines, quote } = input;
  const byId = new Map(allItems(menu).map((i) => [i.id, i]));

  const items = lines.map((line, index) => {
    const item = byId.get(line.menu_item_id);
    const modifiers: Record<string, unknown>[] = [];
    for (const answer of line.choices) {
      const group = item?.choices.find((g) => g.id === answer.group_id);
      for (const optionId of answer.option_ids) {
        const option = group?.options.find((o) => o.id === optionId);
        if (!group || !option) continue;
        modifiers.push({
          groupTitle: group.title,
          name: option.name,
          price: option.price,
          required: group.required,
        });
      }
    }
    const entry: Record<string, unknown> = {
      id: line.menu_item_id,
      cartItemId: `wa-${index + 1}`,
      name: line.name,
      price: line.price,
      quantity: line.quantity,
      selectedModifiers: modifiers,
    };
    if (item?.taxes !== undefined) entry.taxes = item.taxes;
    if (item?.image) entry.imageUri = item.image;
    return entry;
  });

  const payload: Record<string, unknown> = {
    outlet_id: input.outletId,
    order_type: input.orderType,
    status: 'pending',
    source: 'whatsapp',
    external_order_ref: `wacrm:${input.orderId}`,
    items,
    total_amount: quote.total,
    gross_amount: round2(quote.subtotal + (quote.delivery_charge ?? 0)),
    discount_amount: quote.points_discount ?? 0,
    points_discount_amount: quote.points_discount ?? 0,
    redeemed_points: quote.redeemed_points ?? 0,
    customer: {
      phone: input.customer.phone,
      ...splitName(input.customer.name),
    },
    payment_method: input.payment.method,
    payment_status: input.payment.status,
    payment_details: {
      source: 'whatsapp',
      crm_order_id: input.orderId,
      whatsapp_checkout_id: input.orderId,
      ...(input.payment.paymentLinkId
        ? { payment_link_id: input.payment.paymentLinkId }
        : {}),
      ...(input.payment.pspReference
        ? { pspReference: input.payment.pspReference }
        : {}),
    },
    notes: ['WhatsApp order', input.notes].filter(Boolean).join(' | '),
  };

  if (input.orderType === 'delivery') {
    payload.delivery_charge = quote.delivery_charge ?? 0;
    payload.delivery_address = input.deliveryAddress;
    payload.delivery_recipient_name = input.customer.name;
    payload.delivery_recipient_phone = input.customer.phone;
    if (quote.driving_distance != null) {
      payload.delivery_distance_km = quote.driving_distance;
    }
    if (quote.driving_time != null) {
      payload.estimated_delivery_time_minutes = quote.driving_time;
    }
  }
  return payload;
}
