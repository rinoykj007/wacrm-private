import type {
  InteractiveListRow,
  InteractiveMessagePayload,
} from '@/lib/whatsapp/interactive';
import {
  PosApiError,
  type PosCheckout,
  type PosCheckoutRequest,
  type PosMenu,
  type PosMenuChoice,
  type PosMenuItem,
  type PosOrderLine,
  type PosOrderType,
  type PosQuote,
  type PosQuoteRequest,
} from '@/lib/pos/client';

/**
 * WhatsApp ordering conversation, one step per customer message.
 *
 * The customer taps through WhatsApp lists and buttons. Every price,
 * delivery charge, points balance and total comes from the POS on each
 * step; nothing about the menu is stored here. The order row
 * (`whatsapp_orders`) only remembers where the customer is.
 *
 *   choosing_shop -> choosing_type -> browsing <-> choosing_options
 *     -> awaiting_details (name / address) -> choosing_points
 *     -> awaiting_confirmation -> awaiting_payment
 *
 * Payment is confirmed later by the POS (see src/lib/pos/events.ts).
 *
 * Everything here is dependency-injected (`BotDeps`), so the whole
 * conversation is unit-tested without WhatsApp, the POS or a database.
 */

// ------------------------------------------------------------
// Types
// ------------------------------------------------------------

export const ACTIVE_ORDER_STATUSES = [
  'choosing_shop',
  'choosing_type',
  'browsing',
  'choosing_options',
  'awaiting_details',
  'choosing_points',
  'awaiting_confirmation',
  'awaiting_payment',
] as const;

export interface CartLine {
  menu_item_id: string;
  name: string;
  quantity: number;
  /** Unit price before choices, for display only. */
  price: number;
  choices: { group_id: string; option_ids: string[] }[];
  /** Human-readable option names, for display only. */
  options: string[];
}

export interface OrderContext {
  category_id?: string;
  page?: number;
  item_id?: string;
  /** Option pick page inside a long choice group. */
  option_page?: number;
  /** Options picked so far for the group being asked. */
  picked?: string[];
  /** Choice answers collected for the item being added. */
  answers?: { group_id: string; option_ids: string[]; names: string[] }[];
  awaiting?: 'name' | 'address';
  /** Free-text note for the kitchen, e.g. "no onions". */
  notes?: string;
  points_asked?: boolean;
  redeem_program_id?: string;
}

export interface OrderState {
  id: string;
  status: string;
  outlet_id: string | null;
  order_type: PosOrderType | null;
  customer_name: string | null;
  delivery_address: string | null;
  step_context: OrderContext;
  pending_choices: PosMenuChoice[];
  lines: CartLine[];
  subtotal: number | null;
  delivery_charge: number;
  redeemed_points: number;
  points_discount: number;
  total: number | null;
  currency: string;
  payment_link_url: string | null;
}

export interface PosApi {
  menu(orderType: PosOrderType): Promise<PosMenu>;
  quote(request: Omit<PosQuoteRequest, 'phone'>): Promise<PosQuote>;
  checkout(request: PosCheckoutRequest): Promise<PosCheckout>;
}

export interface BotDeps {
  /** Linked outlets, used to pick a shop. */
  outlets(): Promise<{ outlet_id: string; name: string }[]>;
  /** POS API bound to one outlet. */
  pos(outletId: string): PosApi;
  sendText(text: string): Promise<void>;
  sendInteractive(payload: InteractiveMessagePayload): Promise<void>;
  /** Persist a partial update of the order row. */
  save(patch: Partial<OrderRowPatch>): Promise<void>;
  contact: { name: string | null; phone: string };
  now?: () => Date;
}

export type OrderRowPatch = Omit<OrderState, 'id'> & {
  payment_expires_at: string | null;
  confirmed_at: string | null;
  pos_error: string | null;
};

export interface Inbound {
  text: string;
  replyId: string | null;
}

// ------------------------------------------------------------
// Formatting helpers
// ------------------------------------------------------------

const PAGE_ROWS = 8; // leaves room for "More" and one extra row (max 10 rows)

export function clip(value: string, max: number): string {
  const v = value.replace(/\s+/g, ' ').trim();
  return v.length <= max ? v : `${v.slice(0, max - 1).trimEnd()}…`;
}

export function money(amount: number, currency = 'EUR'): string {
  try {
    return new Intl.NumberFormat('en-IE', {
      style: 'currency',
      currency,
    }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

function sameChoices(a: CartLine['choices'], b: CartLine['choices']): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function toPosLines(lines: CartLine[]): PosOrderLine[] {
  return lines.map((l) => ({
    menu_item_id: l.menu_item_id,
    quantity: l.quantity,
    choices: l.choices,
  }));
}

function cartText(order: OrderState): string {
  return order.lines
    .map((l) => {
      const opts = l.options.length ? ` (${l.options.join(', ')})` : '';
      return `${l.quantity} x ${l.name}${opts}`;
    })
    .join('\n');
}

export const CANCEL_WORDS = new Set(['cancel', 'stop', 'quit', 'exit']);

// ------------------------------------------------------------
// Public entry points
// ------------------------------------------------------------

/** Begin a new order: pick a shop (if more than one), then the order type. */
export async function beginOrder(
  deps: BotDeps,
  order: OrderState
): Promise<OrderState> {
  const outlets = await deps.outlets();
  if (outlets.length === 0) {
    await deps.sendText(
      'Sorry, online ordering is not available right now. Please call us and we will take your order.'
    );
    return update(deps, order, { status: 'cancelled' });
  }
  if (outlets.length === 1) {
    const o = await update(deps, order, {
      outlet_id: outlets[0].outlet_id,
      status: 'choosing_type',
    });
    return promptType(deps, o);
  }
  const o = await update(deps, order, { status: 'choosing_shop' });
  return promptShop(deps, o, outlets);
}

/** Handle the customer's next message for an open order. */
export async function handleOrderInbound(
  deps: BotDeps,
  order: OrderState,
  inbound: Inbound
): Promise<OrderState> {
  const text = inbound.text.trim();
  const id = inbound.replyId;

  if (
    id === 'ord:cancel' ||
    (!id && CANCEL_WORDS.has(text.toLowerCase())) // plain typed "cancel"
  ) {
    return cancelOrder(deps, order);
  }

  try {
    switch (order.status) {
      case 'choosing_shop':
        return await onShop(deps, order, id);
      case 'choosing_type':
        return await onType(deps, order, id);
      case 'browsing':
        return await onBrowsing(deps, order, id);
      case 'choosing_options':
        return await onOption(deps, order, id);
      case 'awaiting_details':
        return await onDetails(deps, order, text, id);
      case 'choosing_points':
        return await onPoints(deps, order, id);
      case 'awaiting_confirmation':
        return await onConfirm(deps, order, id);
      case 'awaiting_payment':
        return await onAwaitingPayment(deps, order, id);
      default:
        return order;
    }
  } catch (err) {
    return failSoftly(deps, order, err);
  }
}

/** Re-send the prompt for wherever the customer currently is. */
export async function repromptOrder(
  deps: BotDeps,
  order: OrderState
): Promise<OrderState> {
  try {
    switch (order.status) {
      case 'choosing_shop':
        return promptShop(deps, order, await deps.outlets());
      case 'choosing_type':
        return promptType(deps, order);
      case 'browsing':
        return order.step_context.category_id
          ? await showItems(deps, order)
          : await showCategories(deps, order);
      case 'choosing_options':
        return await askGroup(deps, order);
      case 'awaiting_details':
        return askDetail(deps, order);
      case 'choosing_points':
        return await promptPoints(deps, order);
      case 'awaiting_confirmation':
        return promptSummary(deps, order);
      case 'awaiting_payment':
        return await resendPayment(deps, order);
      default:
        return order;
    }
  } catch (err) {
    return failSoftly(deps, order, err);
  }
}

// ------------------------------------------------------------
// State helpers
// ------------------------------------------------------------

async function update(
  deps: BotDeps,
  order: OrderState,
  patch: Partial<OrderRowPatch>
): Promise<OrderState> {
  await deps.save(patch);
  return { ...order, ...patch } as OrderState;
}

async function cancelOrder(
  deps: BotDeps,
  order: OrderState
): Promise<OrderState> {
  await deps.sendText(
    order.status === 'awaiting_payment'
      ? 'Your order has been cancelled. If you have already paid, please contact us and we will sort it out. Otherwise, please do not use the payment link.'
      : 'Your order has been cancelled. Message us any time to start a new one.'
  );
  return update(deps, order, { status: 'cancelled' });
}

/** Something went wrong with the POS: tell the customer, keep their place. */
async function failSoftly(
  deps: BotDeps,
  order: OrderState,
  err: unknown
): Promise<OrderState> {
  const detail = err instanceof Error ? err.message : String(err);
  console.warn('[orders] step failed:', detail);
  const reason =
    err instanceof PosApiError && err.status >= 400 && err.status < 500
      ? err.message
      : 'We could not reach our ordering system just now.';
  await deps.sendText(
    `${reason} Please try again in a moment, or reply CANCEL to stop.`
  );
  await deps.save({ pos_error: clip(detail, 300) } as Partial<OrderRowPatch>);
  return order;
}

// ------------------------------------------------------------
// Shop and order type
// ------------------------------------------------------------

async function promptShop(
  deps: BotDeps,
  order: OrderState,
  outlets: { outlet_id: string; name: string }[]
): Promise<OrderState> {
  await deps.sendInteractive({
    kind: 'list',
    body: 'Which shop would you like to order from?',
    button_label: 'Choose shop',
    sections: [
      {
        rows: outlets.slice(0, 10).map((o) => ({
          id: `ord:shop:${o.outlet_id}`,
          title: clip(o.name, 24),
        })),
      },
    ],
  });
  return order;
}

async function onShop(
  deps: BotDeps,
  order: OrderState,
  id: string | null
): Promise<OrderState> {
  const outlets = await deps.outlets();
  const picked = id?.startsWith('ord:shop:') ? id.slice(9) : null;
  const outlet = outlets.find((o) => o.outlet_id === picked);
  if (!outlet) return promptShop(deps, order, outlets);
  const o = await update(deps, order, {
    outlet_id: outlet.outlet_id,
    status: 'choosing_type',
  });
  return promptType(deps, o);
}

async function promptType(
  deps: BotDeps,
  order: OrderState
): Promise<OrderState> {
  await deps.sendInteractive({
    kind: 'buttons',
    body: 'Welcome to Bell Pepper! Is your order for collection or delivery?',
    buttons: [
      { id: 'ord:type:collection', title: 'Collection' },
      { id: 'ord:type:delivery', title: 'Delivery' },
    ],
  });
  return order;
}

async function onType(
  deps: BotDeps,
  order: OrderState,
  id: string | null
): Promise<OrderState> {
  const type =
    id === 'ord:type:collection' || id === 'ord:type:delivery'
      ? (id.slice(9) as PosOrderType)
      : null;
  if (!type) return promptType(deps, order);
  const o = await update(deps, order, {
    order_type: type,
    status: 'browsing',
    step_context: {},
  });
  return showCategories(deps, o);
}

// ------------------------------------------------------------
// Browsing the menu
// ------------------------------------------------------------

function api(deps: BotDeps, order: OrderState): PosApi {
  if (!order.outlet_id) throw new Error('Order has no outlet');
  return deps.pos(order.outlet_id);
}

async function loadMenu(deps: BotDeps, order: OrderState): Promise<PosMenu> {
  return api(deps, order).menu(order.order_type ?? 'collection');
}

async function showCategories(
  deps: BotDeps,
  order: OrderState
): Promise<OrderState> {
  const menu = await loadMenu(deps, order);
  const categories = menu.categories.filter((c) => c.items.length > 0);
  const page = order.step_context.page ?? 0;
  const hasCart = order.lines.length > 0;
  // 10 rows max: leave room for "Checkout" and "More".
  const perPage = hasCart ? PAGE_ROWS : PAGE_ROWS + 1;
  const slice = categories.slice(page * perPage, page * perPage + perPage);
  const more = categories.length > (page + 1) * perPage;

  const rows: InteractiveListRow[] = slice.map((c) => ({
    id: `ord:cat:${c.id}`,
    title: clip(c.label, 24),
  }));
  if (more) rows.push({ id: 'ord:more', title: 'More categories' });
  if (hasCart) rows.push({ id: 'ord:checkout', title: 'Checkout' });

  if (rows.length === 0) {
    await deps.sendText(
      'Sorry, there is nothing available to order right now.'
    );
    return update(deps, order, { status: 'cancelled' });
  }

  await deps.sendInteractive({
    kind: 'list',
    body: hasCart
      ? `Your order so far:\n${cartText(order)}\n\nAdd something else, or check out.`
      : `What would you like? (${order.order_type === 'delivery' ? 'Delivery' : 'Collection'} menu)`,
    button_label: 'View menu',
    sections: [{ rows }],
  });
  return order;
}

async function showItems(
  deps: BotDeps,
  order: OrderState
): Promise<OrderState> {
  const menu = await loadMenu(deps, order);
  const category = menu.categories.find(
    (c) => c.id === order.step_context.category_id
  );
  if (!category) return showCategories(deps, await clearCategory(deps, order));

  const page = order.step_context.page ?? 0;
  const slice = category.items.slice(
    page * PAGE_ROWS,
    page * PAGE_ROWS + PAGE_ROWS
  );
  const more = category.items.length > (page + 1) * PAGE_ROWS;

  const rows: InteractiveListRow[] = slice.map((i) => ({
    id: `ord:item:${i.id}`,
    title: clip(i.name, 24),
    description: clip(
      `${money(i.price, menu.currency)}${i.description ? ` - ${i.description}` : ''}`,
      72
    ),
  }));
  if (more) rows.push({ id: 'ord:more', title: 'More items' });
  rows.push({ id: 'ord:back', title: 'Back to categories' });

  await deps.sendInteractive({
    kind: 'list',
    body: clip(category.label, 60),
    button_label: 'Choose item',
    sections: [{ rows }],
  });
  return order;
}

async function clearCategory(
  deps: BotDeps,
  order: OrderState
): Promise<OrderState> {
  return update(deps, order, { step_context: {} });
}

async function onBrowsing(
  deps: BotDeps,
  order: OrderState,
  id: string | null
): Promise<OrderState> {
  const ctx = order.step_context;

  if (id === 'ord:more') {
    const o = await update(deps, order, {
      step_context: { ...ctx, page: (ctx.page ?? 0) + 1 },
    });
    return ctx.category_id ? showItems(deps, o) : showCategories(deps, o);
  }
  if (id === 'ord:back' || id === 'ord:add') {
    return showCategories(deps, await clearCategory(deps, order));
  }
  if (id === 'ord:clear') {
    const o = await update(deps, order, { lines: [], step_context: {} });
    return showCategories(deps, o);
  }
  if (id === 'ord:checkout') return startCheckout(deps, order);

  if (id?.startsWith('ord:cat:')) {
    const o = await update(deps, order, {
      step_context: { category_id: id.slice(8), page: 0 },
    });
    return showItems(deps, o);
  }
  if (id?.startsWith('ord:item:')) {
    return selectItem(deps, order, id.slice(9));
  }
  return repromptOrder(deps, order);
}

// ------------------------------------------------------------
// Item choices (sauce, size, combo slots...)
// ------------------------------------------------------------

async function selectItem(
  deps: BotDeps,
  order: OrderState,
  itemId: string
): Promise<OrderState> {
  const menu = await loadMenu(deps, order);
  const item = menu.categories
    .flatMap((c) => c.items)
    .find((i) => i.id === itemId);
  if (!item) return repromptOrder(deps, order);

  if (!item.has_choices || item.choices.length === 0) {
    return addLine(deps, order, item, [], menu.currency);
  }
  const o = await update(deps, order, {
    status: 'choosing_options',
    pending_choices: item.choices,
    step_context: {
      ...order.step_context,
      item_id: item.id,
      answers: [],
      picked: [],
      option_page: 0,
    },
  });
  return askGroup(deps, o);
}

async function askGroup(deps: BotDeps, order: OrderState): Promise<OrderState> {
  const group = order.pending_choices[0];
  if (!group) return finishItem(deps, order);
  const ctx = order.step_context;
  const picked = ctx.picked ?? [];
  const page = ctx.option_page ?? 0;

  const slice = group.options.slice(page * PAGE_ROWS, page * PAGE_ROWS + 8);
  const more = group.options.length > (page + 1) * PAGE_ROWS;

  const rows: InteractiveListRow[] = slice.map((o) => ({
    id: `ord:opt:${o.id}`,
    title: clip(o.name, 24),
    ...(o.price > 0
      ? { description: `+${money(o.price, order.currency)}` }
      : {}),
  }));
  if (more) rows.push({ id: 'ord:more', title: 'More options' });
  const canFinish = picked.length >= group.min && group.max > 1;
  const canSkip = group.min === 0 && group.max <= 1;
  if (canFinish) rows.push({ id: 'ord:done', title: 'Done' });
  if (canSkip) rows.push({ id: 'ord:done', title: 'No thanks' });

  const need =
    group.max > 1
      ? `Choose up to ${group.max}${group.min ? ` (at least ${group.min})` : ''}`
      : group.required
        ? 'Choose one'
        : 'Choose one (optional)';
  await deps.sendInteractive({
    kind: 'list',
    body: clip(`${group.title}\n${need}`, 1000),
    button_label: 'Choose',
    sections: [{ rows }],
  });
  return order;
}

async function onOption(
  deps: BotDeps,
  order: OrderState,
  id: string | null
): Promise<OrderState> {
  const group = order.pending_choices[0];
  if (!group) return finishItem(deps, order);
  const ctx = order.step_context;
  const picked = ctx.picked ?? [];

  if (id === 'ord:more') {
    const o = await update(deps, order, {
      step_context: { ...ctx, option_page: (ctx.option_page ?? 0) + 1 },
    });
    return askGroup(deps, o);
  }
  if (id === 'ord:done') {
    if (picked.length < group.min) return askGroup(deps, order);
    return closeGroup(deps, order, group, picked);
  }
  if (id?.startsWith('ord:opt:')) {
    const optionId = id.slice(8);
    if (!group.options.some((o) => o.id === optionId)) {
      return askGroup(deps, order);
    }
    const next = picked.includes(optionId) ? picked : [...picked, optionId];
    // Single choice, or the maximum reached: this group is complete.
    if (next.length >= Math.max(1, group.max)) {
      return closeGroup(deps, order, group, next);
    }
    const o = await update(deps, order, {
      step_context: { ...ctx, picked: next },
    });
    return askGroup(deps, o);
  }
  return askGroup(deps, order);
}

async function closeGroup(
  deps: BotDeps,
  order: OrderState,
  group: PosMenuChoice,
  picked: string[]
): Promise<OrderState> {
  const names = group.options
    .filter((o) => picked.includes(o.id))
    .map((o) => o.name);
  const answers = [
    ...(order.step_context.answers ?? []),
    ...(picked.length
      ? [{ group_id: group.id, option_ids: picked, names }]
      : []),
  ];
  const o = await update(deps, order, {
    pending_choices: order.pending_choices.slice(1),
    step_context: {
      ...order.step_context,
      answers,
      picked: [],
      option_page: 0,
    },
  });
  return askGroup(deps, o);
}

async function finishItem(
  deps: BotDeps,
  order: OrderState
): Promise<OrderState> {
  const menu = await loadMenu(deps, order);
  const item = menu.categories
    .flatMap((c) => c.items)
    .find((i) => i.id === order.step_context.item_id);
  if (!item) {
    const o = await update(deps, order, {
      status: 'browsing',
      pending_choices: [],
      step_context: {},
    });
    return showCategories(deps, o);
  }
  return addLine(
    deps,
    order,
    item,
    order.step_context.answers ?? [],
    menu.currency
  );
}

async function addLine(
  deps: BotDeps,
  order: OrderState,
  item: PosMenuItem,
  answers: { group_id: string; option_ids: string[]; names?: string[] }[],
  currency: string
): Promise<OrderState> {
  const choices = answers.map((a) => ({
    group_id: a.group_id,
    option_ids: a.option_ids,
  }));
  const lines = [...order.lines];
  const existing = lines.find(
    (l) => l.menu_item_id === item.id && sameChoices(l.choices, choices)
  );
  if (existing) {
    existing.quantity = Math.min(50, existing.quantity + 1);
  } else {
    lines.push({
      menu_item_id: item.id,
      name: item.name,
      quantity: 1,
      price: item.price,
      choices,
      options: answers.flatMap((a) => a.names ?? []),
    });
  }
  const o = await update(deps, order, {
    lines,
    currency,
    status: 'browsing',
    pending_choices: [],
    step_context: {},
  });
  await deps.sendInteractive({
    kind: 'buttons',
    body: clip(`Added ${item.name}.\n\n${cartText(o)}`, 1000),
    buttons: [
      { id: 'ord:add', title: 'Add more' },
      { id: 'ord:checkout', title: 'Checkout' },
      { id: 'ord:clear', title: 'Clear basket' },
    ],
  });
  return o;
}

// ------------------------------------------------------------
// Details, points, confirmation
// ------------------------------------------------------------

async function startCheckout(
  deps: BotDeps,
  order: OrderState
): Promise<OrderState> {
  if (order.lines.length === 0) {
    await deps.sendText('Your basket is empty. Please choose something first.');
    return showCategories(deps, order);
  }
  const name = order.customer_name ?? deps.contact.name;
  const o = await update(deps, order, {
    status: 'awaiting_details',
    customer_name: name,
    step_context: {},
  });
  return askDetail(deps, o);
}

/**
 * AI order-taking: the customer already agreed the order in chat, so
 * skip the browsing and the "Confirm & pay" button. Price it with the
 * POS, tell the customer the total and send the payment link.
 */
export async function submitAiOrder(
  deps: BotDeps,
  order: OrderState,
  details: {
    outlet_id: string;
    order_type: PosOrderType;
    customer_name: string | null;
    delivery_address: string | null;
    notes: string | null;
    lines: CartLine[];
  }
): Promise<{ order: OrderState; ok: boolean }> {
  const o = await update(deps, order, {
    status: 'awaiting_details',
    outlet_id: details.outlet_id,
    order_type: details.order_type,
    customer_name: details.customer_name ?? deps.contact.name,
    delivery_address:
      details.order_type === 'delivery' ? details.delivery_address : null,
    lines: details.lines,
    step_context: details.notes ? { notes: details.notes } : {},
  });

  let quote: PosQuote;
  try {
    quote = await api(deps, o).quote({
      order_type: o.order_type ?? 'collection',
      lines: toPosLines(o.lines),
      delivery_address: o.delivery_address,
      redeem: null,
    });
  } catch (err) {
    if (err instanceof PosApiError && err.status >= 400 && err.status < 500) {
      await deps.sendText(
        o.order_type === 'delivery'
          ? `${err.message}\nCould you send a different delivery address, or would you prefer to collect?`
          : err.message
      );
      await update(deps, o, { status: 'cancelled' });
      return { order: o, ok: false };
    }
    throw err;
  }

  const priced = await update(deps, o, {
    subtotal: quote.subtotal,
    delivery_charge: quote.delivery_charge ?? 0,
    redeemed_points: quote.redeemed_points ?? 0,
    points_discount: quote.points_discount ?? 0,
    total: quote.total,
    currency: quote.currency || o.currency,
    status: 'awaiting_confirmation',
  });
  await deps.sendText(summaryText(priced));
  const paid = await createPayment(deps, priced);
  return { order: paid, ok: true };
}

async function askDetail(
  deps: BotDeps,
  order: OrderState
): Promise<OrderState> {
  if (!order.customer_name) {
    const o = await update(deps, order, {
      step_context: { ...order.step_context, awaiting: 'name' },
    });
    await deps.sendText('What name should we put the order under?');
    return o;
  }
  if (order.order_type === 'delivery' && !order.delivery_address) {
    const o = await update(deps, order, {
      step_context: { ...order.step_context, awaiting: 'address' },
    });
    await deps.sendText(
      'What is the delivery address? Please include the Eircode.'
    );
    return o;
  }
  return requestQuote(deps, order);
}

async function onDetails(
  deps: BotDeps,
  order: OrderState,
  text: string,
  id: string | null
): Promise<OrderState> {
  if (id || !text) return askDetail(deps, order);
  const awaiting = order.step_context.awaiting;
  if (awaiting === 'name') {
    const o = await update(deps, order, {
      customer_name: clip(text, 80),
      step_context: {},
    });
    return askDetail(deps, o);
  }
  if (awaiting === 'address') {
    const o = await update(deps, order, {
      delivery_address: clip(text, 300),
      step_context: {},
    });
    return askDetail(deps, o);
  }
  return askDetail(deps, order);
}

async function requestQuote(
  deps: BotDeps,
  order: OrderState
): Promise<OrderState> {
  const redeem = order.step_context.redeem_program_id
    ? { program_id: order.step_context.redeem_program_id }
    : null;
  let quote: PosQuote;
  try {
    quote = await api(deps, order).quote({
      order_type: order.order_type ?? 'collection',
      lines: toPosLines(order.lines),
      delivery_address: order.delivery_address,
      redeem,
    });
  } catch (err) {
    // A rejected address (outside the delivery area, too far...) is
    // fixable by the customer: ask for another one.
    if (
      order.order_type === 'delivery' &&
      err instanceof PosApiError &&
      err.status >= 400 &&
      err.status < 500
    ) {
      await deps.sendText(`${err.message}\nPlease send a different address.`);
      const o = await update(deps, order, {
        delivery_address: null,
        step_context: { ...order.step_context, awaiting: 'address' },
      });
      return o;
    }
    throw err;
  }

  const o = await update(deps, order, {
    subtotal: quote.subtotal,
    delivery_charge: quote.delivery_charge ?? 0,
    redeemed_points: quote.redeemed_points ?? 0,
    points_discount: quote.points_discount ?? 0,
    total: quote.total,
    currency: quote.currency || order.currency,
  });

  const rewards = quote.points?.customer_known ? quote.points.rewards : [];
  if (
    !o.step_context.points_asked &&
    rewards.length > 0 &&
    o.redeemed_points === 0
  ) {
    const p = await update(deps, o, {
      status: 'choosing_points',
      step_context: { ...o.step_context, points_asked: true },
    });
    return promptPoints(deps, p, quote);
  }
  const p = await update(deps, o, { status: 'awaiting_confirmation' });
  return promptSummary(deps, p);
}

async function promptPoints(
  deps: BotDeps,
  order: OrderState,
  known?: PosQuote
): Promise<OrderState> {
  const quote =
    known ??
    (await api(deps, order).quote({
      order_type: order.order_type ?? 'collection',
      lines: toPosLines(order.lines),
      delivery_address: order.delivery_address,
      redeem: null,
    }));
  const rewards = quote.points?.rewards ?? [];
  if (rewards.length === 0) {
    const p = await update(deps, order, { status: 'awaiting_confirmation' });
    return promptSummary(deps, p);
  }
  await deps.sendInteractive({
    kind: 'list',
    body: `You have ${quote.points?.balance ?? 0} points. Would you like to use some on this order?`,
    button_label: 'Use points',
    sections: [
      {
        rows: [
          ...rewards.slice(0, 8).map((r) => ({
            id: `ord:points:${r.program_id}`,
            title: clip(r.name, 24),
            description: clip(
              `${r.points} points - ${money(r.discount, quote.currency)} off`,
              72
            ),
          })),
          { id: 'ord:points:no', title: 'No thanks' },
        ],
      },
    ],
  });
  return order;
}

async function onPoints(
  deps: BotDeps,
  order: OrderState,
  id: string | null
): Promise<OrderState> {
  if (!id?.startsWith('ord:points:')) return promptPoints(deps, order);
  const choice = id.slice(11);
  if (choice === 'no') {
    const o = await update(deps, order, { status: 'awaiting_confirmation' });
    return promptSummary(deps, o);
  }
  const o = await update(deps, order, {
    status: 'awaiting_details',
    step_context: { ...order.step_context, redeem_program_id: choice },
  });
  return requestQuote(deps, o);
}

function summaryText(order: OrderState): string {
  const cur = order.currency;
  const out = [`Your order (${order.order_type}):`, cartText(order), ''];
  if (order.subtotal !== null)
    out.push(`Subtotal: ${money(order.subtotal, cur)}`);
  if (order.delivery_charge > 0) {
    out.push(`Delivery: ${money(order.delivery_charge, cur)}`);
  }
  if (order.points_discount > 0) {
    out.push(`Points discount: -${money(order.points_discount, cur)}`);
  }
  if (order.total !== null) out.push(`Total: ${money(order.total, cur)}`);
  if (order.delivery_address)
    out.push('', `Deliver to: ${order.delivery_address}`);
  return out.join('\n');
}

async function promptSummary(
  deps: BotDeps,
  order: OrderState
): Promise<OrderState> {
  await deps.sendInteractive({
    kind: 'buttons',
    body: clip(`${summaryText(order)}\n\nReady to pay?`, 1000),
    buttons: [
      { id: 'ord:confirm', title: 'Confirm & pay' },
      { id: 'ord:cancel', title: 'Cancel' },
    ],
  });
  return order;
}

async function onConfirm(
  deps: BotDeps,
  order: OrderState,
  id: string | null
): Promise<OrderState> {
  if (id !== 'ord:confirm') return promptSummary(deps, order);
  return createPayment(deps, order);
}

// ------------------------------------------------------------
// Payment
// ------------------------------------------------------------

/**
 * Pull the payment link out of the POS checkout response. The POS
 * documents it only as "Adyen payment link", so accept the common
 * field names, optionally wrapped in `data`.
 */
export function extractPaymentLink(
  checkout: PosCheckout
): { url: string; expiresAt: string | null } | null {
  const sources: Record<string, unknown>[] = [checkout];
  const data = (checkout as { data?: unknown }).data;
  if (data && typeof data === 'object') {
    sources.push(data as Record<string, unknown>);
  }
  for (const src of sources) {
    for (const key of [
      'url',
      'payment_link',
      'paymentLink',
      'payment_url',
      'link',
      'checkout_url',
    ]) {
      const value = src[key];
      if (typeof value === 'string' && /^https?:\/\//.test(value)) {
        const exp = src.expires_at ?? src.expiresAt ?? src.expiry;
        return { url: value, expiresAt: typeof exp === 'string' ? exp : null };
      }
    }
  }
  return null;
}

async function createPayment(
  deps: BotDeps,
  order: OrderState
): Promise<OrderState> {
  let checkout: PosCheckout;
  try {
    checkout = await api(deps, order).checkout({
      crm_order_id: order.id,
      order_type: order.order_type ?? 'collection',
      lines: toPosLines(order.lines),
      customer: {
        phone: deps.contact.phone,
        name: order.customer_name,
      },
      delivery_address: order.delivery_address,
      note: order.step_context.notes ?? null,
      redeem: order.step_context.redeem_program_id
        ? { program_id: order.step_context.redeem_program_id }
        : null,
      return_url: null,
    });
  } catch (err) {
    if (err instanceof PosApiError && err.isConflict) {
      await deps.sendText(
        'This order has already been paid. Thank you, we will keep you posted on its progress.'
      );
      return order;
    }
    if (err instanceof PosApiError && err.isBadRequest) {
      await deps.sendText(
        'The total is too small to charge. Please add something else to your basket.'
      );
      const o = await update(deps, order, {
        status: 'browsing',
        step_context: {},
      });
      return showCategories(deps, o);
    }
    if (err instanceof PosApiError && err.isPaymentProviderError) {
      await deps.sendText(
        'Our payment provider is having trouble. Please tap Confirm & pay again in a moment.'
      );
      return promptSummary(deps, order);
    }
    throw err;
  }

  if (checkout.crm_placed === true) return placeOrder(deps, order);

  const link = extractPaymentLink(checkout);
  if (!link) throw new Error('The POS did not return a payment link');

  const now = (deps.now ?? (() => new Date()))();
  const expires =
    link.expiresAt ?? new Date(now.getTime() + 15 * 60_000).toISOString();
  const o = await update(deps, order, {
    status: 'awaiting_payment',
    payment_link_url: link.url,
    payment_expires_at: expires,
    confirmed_at: now.toISOString(),
    pos_error: null,
  });
  await deps.sendText(
    `Pay securely here: ${link.url}\n\nThe link is valid for 15 minutes. We will message you as soon as your payment is confirmed.`
  );
  return o;
}

/** CRM-menu outlet: no online payment, the customer pays on collection. */
async function placeOrder(
  deps: BotDeps,
  order: OrderState
): Promise<OrderState> {
  const now = (deps.now ?? (() => new Date()))();
  const o = await update(deps, order, {
    status: 'placed',
    confirmed_at: now.toISOString(),
    pos_error: null,
  });
  const total =
    o.total !== null ? ` Total: ${money(o.total, o.currency)}.` : '';
  await deps.sendText(
    `Thank you, your order is placed!${total} Please pay when you ${o.order_type === 'delivery' ? 'receive it' : 'collect it'}. We will message you when it is ready.`
  );
  return o;
}

async function resendPayment(
  deps: BotDeps,
  order: OrderState
): Promise<OrderState> {
  // Asking again returns the same open link, or a fresh one if it expired.
  return createPayment(deps, order);
}

async function onAwaitingPayment(
  deps: BotDeps,
  order: OrderState,
  id: string | null
): Promise<OrderState> {
  void id;
  await deps.sendText(
    'We are waiting for your payment. Use the link we sent you, or reply CANCEL to stop.'
  );
  return resendPayment(deps, order);
}
