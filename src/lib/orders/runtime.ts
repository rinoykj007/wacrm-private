import type { SupabaseClient } from '@supabase/supabase-js';

import {
  engineSendInteractive,
  engineSendText,
} from '@/lib/automations/meta-send';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import {
  createPosCheckout,
  getPosMenu,
  quotePosOrder,
  type PosMenu,
  type PosOutletConnection,
} from '@/lib/pos/client';
import { decrypt } from '@/lib/whatsapp/encryption';

import { isStoredMenu, quoteFromMenu } from './crm-menu';
import { parseAiOrder, resolveAiOrder, type AiOrderRequest } from './ai-order';

import {
  ACTIVE_ORDER_STATUSES,
  beginOrder,
  CANCEL_WORDS,
  handleOrderInbound,
  repromptOrder,
  submitAiOrder,
  type BotDeps,
  type Inbound,
  type OrderState,
  type PosApi,
} from './bot';

/**
 * Glue between the ordering conversation (bot.ts) and the real world:
 * Supabase rows, the POS API and WhatsApp sends.
 *
 * Two entry points:
 *   - `startOrderForConversation`  the "Start food order" automation step
 *   - `dispatchInboundToOrders`    the webhook, for every inbound message
 */

const ORDER_COLUMNS =
  'id, status, outlet_id, order_type, customer_name, delivery_address, ' +
  'step_context, pending_choices, lines, subtotal, delivery_charge, ' +
  'redeemed_points, points_discount, total, currency, payment_link_url';

interface Ids {
  accountId: string;
  userId: string;
  contactId: string;
  conversationId: string;
}

/** An unfinished order is closed after this long without activity. */
const ORDER_IDLE_MS = 30 * 60 * 1000;

function isActive(status: string): boolean {
  return (ACTIVE_ORDER_STATUSES as readonly string[]).includes(status);
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function rowToState(row: Record<string, unknown>): OrderState {
  return {
    id: row.id as string,
    status: row.status as string,
    outlet_id: (row.outlet_id as string | null) ?? null,
    order_type: (row.order_type as OrderState['order_type']) ?? null,
    customer_name: (row.customer_name as string | null) ?? null,
    delivery_address: (row.delivery_address as string | null) ?? null,
    step_context: (row.step_context as OrderState['step_context']) ?? {},
    pending_choices:
      (row.pending_choices as OrderState['pending_choices']) ?? [],
    lines: (row.lines as OrderState['lines']) ?? [],
    subtotal: toNumber(row.subtotal),
    delivery_charge: toNumber(row.delivery_charge) ?? 0,
    redeemed_points: toNumber(row.redeemed_points) ?? 0,
    points_discount: toNumber(row.points_discount) ?? 0,
    total: toNumber(row.total),
    currency: (row.currency as string) || 'EUR',
    payment_link_url: (row.payment_link_url as string | null) ?? null,
  };
}

async function findOpenOrder(
  db: SupabaseClient,
  accountId: string,
  conversationId: string
): Promise<OrderState | null> {
  const { data, error } = await db
    .from('whatsapp_orders')
    .select(ORDER_COLUMNS)
    .eq('account_id', accountId)
    .eq('conversation_id', conversationId)
    .in('status', [...ACTIVE_ORDER_STATUSES])
    .maybeSingle();
  if (error) throw new Error(`Order lookup failed: ${error.message}`);
  return data ? rowToState(data as unknown as Record<string, unknown>) : null;
}

function buildDeps(
  db: SupabaseClient,
  ids: Ids,
  orderId: string,
  contact: { name: string | null; phone: string }
): BotDeps {
  const connections = new Map<string, Promise<PosOutletConnection>>();

  const connection = (outletId: string) => {
    let pending = connections.get(outletId);
    if (!pending) {
      pending = (async () => {
        const { data, error } = await db
          .from('pos_outlets')
          .select('api_url, webhook_secret_encrypted, enabled')
          .eq('account_id', ids.accountId)
          .eq('outlet_id', outletId)
          .maybeSingle();
        if (error || !data || !data.enabled) {
          throw new Error('This shop is not available for ordering');
        }
        return {
          outletId,
          apiUrl: data.api_url as string,
          secret: decrypt(data.webhook_secret_encrypted as string),
        };
      })();
      connections.set(outletId, pending);
    }
    return pending;
  };

  // A CRM-mode outlet keeps its menu in the database and has no POS.
  const crmMenus = new Map<string, Promise<PosMenu | null>>();
  const crmMenu = (outletId: string) => {
    let pending = crmMenus.get(outletId);
    if (!pending) {
      pending = (async () => {
        const { data } = await db
          .from('pos_outlets')
          .select('menu_mode, crm_menu, enabled')
          .eq('account_id', ids.accountId)
          .eq('outlet_id', outletId)
          .maybeSingle();
        if (!data || !data.enabled || data.menu_mode !== 'crm') return null;
        if (!isStoredMenu(data.crm_menu)) {
          throw new Error('This shop has no menu yet');
        }
        return data.crm_menu as PosMenu;
      })();
      crmMenus.set(outletId, pending);
    }
    return pending;
  };

  return {
    contact,

    async outlets() {
      const { data, error } = await db
        .from('pos_outlets')
        .select('outlet_id, name')
        .eq('account_id', ids.accountId)
        .eq('enabled', true)
        .order('created_at');
      if (error) throw new Error(`Outlet lookup failed: ${error.message}`);
      return (data ?? []) as { outlet_id: string; name: string }[];
    },

    pos(outletId: string): PosApi {
      return {
        menu: async (orderType) => {
          const local = await crmMenu(outletId);
          if (local) return { ...local, order_type: orderType };
          return getPosMenu(await connection(outletId), orderType);
        },
        quote: async (request) => {
          const local = await crmMenu(outletId);
          if (local) return quoteFromMenu(local, request);
          return quotePosOrder(await connection(outletId), {
            ...request,
            phone: contact.phone,
          });
        },
        checkout: async (request) => {
          // CRM menu: nothing to charge online, staff take payment on
          // collection. The bot sees the marker and places the order.
          if (await crmMenu(outletId)) return { crm_placed: true };
          return createPosCheckout(await connection(outletId), request);
        },
      };
    },

    async sendText(text) {
      await engineSendText({
        accountId: ids.accountId,
        userId: ids.userId,
        conversationId: ids.conversationId,
        contactId: ids.contactId,
        text,
      });
    },

    async sendInteractive(payload) {
      await engineSendInteractive({
        accountId: ids.accountId,
        userId: ids.userId,
        conversationId: ids.conversationId,
        contactId: ids.contactId,
        payload,
      });
    },

    async save(patch) {
      const clean = Object.fromEntries(
        Object.entries(patch).filter(([, v]) => v !== undefined)
      );
      const { error } = await db
        .from('whatsapp_orders')
        .update(clean)
        .eq('id', orderId)
        .eq('account_id', ids.accountId);
      if (error) throw new Error(`Order save failed: ${error.message}`);
    },
  };
}

async function loadContact(
  db: SupabaseClient,
  ids: Ids
): Promise<{ name: string | null; phone: string }> {
  const { data, error } = await db
    .from('contacts')
    .select('name, phone')
    .eq('id', ids.contactId)
    .eq('account_id', ids.accountId)
    .maybeSingle();
  if (error || !data) throw new Error('Contact not found');
  const name = typeof data.name === 'string' ? data.name.trim() : '';
  return { name: name || null, phone: data.phone as string };
}

/**
 * "Start food order" automation step. If the customer already has an
 * order in progress, send them the current prompt again instead of
 * starting a second one.
 */
export async function startOrderForConversation(
  ids: Ids
): Promise<'started' | 'resumed'> {
  const db = supabaseAdmin();
  const contact = await loadContact(db, ids);

  const existing = await findOpenOrder(db, ids.accountId, ids.conversationId);
  if (existing) {
    await repromptOrder(buildDeps(db, ids, existing.id, contact), existing);
    return 'resumed';
  }

  const { data, error } = await db
    .from('whatsapp_orders')
    .insert({
      account_id: ids.accountId,
      conversation_id: ids.conversationId,
      contact_id: ids.contactId,
    })
    .select(ORDER_COLUMNS)
    .single();
  if (error) {
    // Two starts at once: the unique index keeps one open order.
    if (error.code === '23505') return 'resumed';
    throw new Error(`Could not start order: ${error.message}`);
  }
  const order = rowToState(data as unknown as Record<string, unknown>);
  await beginOrder(buildDeps(db, ids, order.id, contact), order);
  return 'started';
}

/**
 * Webhook hook: if this conversation has an order in progress, the
 * message belongs to it. Returns `consumed: true` so flows, keyword
 * automations and the AI reply do not also answer it.
 */
export async function dispatchInboundToOrders(
  ids: Ids & { message: Inbound }
): Promise<{ consumed: boolean }> {
  const db = supabaseAdmin();
  try {
    const order = await findOpenOrder(db, ids.accountId, ids.conversationId);
    if (!order || !isActive(order.status)) return { consumed: false };

    // An order left half-finished must not swallow the conversation
    // forever: after a while it is closed and the customer chats normally.
    const { data: stamp } = await db
      .from('whatsapp_orders')
      .select('updated_at')
      .eq('id', order.id)
      .maybeSingle();
    const idleMs = stamp?.updated_at
      ? Date.now() - new Date(stamp.updated_at as string).getTime()
      : 0;
    if (idleMs > ORDER_IDLE_MS && order.status !== 'awaiting_payment') {
      await db
        .from('whatsapp_orders')
        .update({ status: 'cancelled' })
        .eq('id', order.id)
        .eq('account_id', ids.accountId);
      return { consumed: false };
    }

    // Typed free text while the order is waiting for a button tap is a
    // normal chat message, not an order step: let the AI answer it. Only
    // typed details (name/address), payment and "cancel" stay with the bot.
    const text = ids.message.text.trim();
    if (
      !ids.message.replyId &&
      !CANCEL_WORDS.has(text.toLowerCase()) &&
      order.status !== 'awaiting_details' &&
      order.status !== 'awaiting_payment'
    ) {
      return { consumed: false };
    }

    const contact = await loadContact(db, ids);
    await handleOrderInbound(
      buildDeps(db, ids, order.id, contact),
      order,
      ids.message
    );
    return { consumed: true };
  } catch (err) {
    console.error(
      '[orders] dispatch failed:',
      err instanceof Error ? err.message : String(err)
    );
    return { consumed: false };
  }
}

/**
 * AI order-taking. The model collected the order in chat and emitted it
 * as JSON. Check it against the live menu, price it with the POS and
 * send the payment link. Returns text to show the customer when
 * something has to be fixed first (unknown dish, missing option, ...).
 */
export async function placeAiOrder(
  ids: Ids,
  raw: unknown
): Promise<{ ok: true } | { ok: false; message: string }> {
  const parsed = parseAiOrder(raw);
  if (!parsed.ok) return { ok: false, message: parsed.problem };
  const request: AiOrderRequest = parsed.order;

  const db = supabaseAdmin();
  const contact = await loadContact(db, ids);

  const probe = buildDeps(db, ids, 'pending', contact);
  const outlets = await probe.outlets();
  if (outlets.length === 0) {
    return {
      ok: false,
      message:
        'Online ordering is not set up yet. Let me put you through to the team.',
    };
  }
  let outlet = outlets.length === 1 ? outlets[0] : null;
  if (!outlet && request.shop) {
    const w = request.shop.toLowerCase();
    outlet = outlets.find((o) => o.name.toLowerCase().includes(w)) ?? null;
  }
  if (!outlet) {
    return {
      ok: false,
      message: `Which shop is this order for? ${outlets.map((o) => o.name).join(' or ')}?`,
    };
  }

  if (request.order_type === 'delivery' && !request.delivery_address) {
    return {
      ok: false,
      message: 'What is the delivery address? Please include the Eircode.',
    };
  }
  if (!request.customer_name && !contact.name) {
    return { ok: false, message: 'What name should I put the order under?' };
  }

  const menu = await probe.pos(outlet.outlet_id).menu(request.order_type);
  const resolved = resolveAiOrder(menu, request);
  if (!resolved.ok) {
    return { ok: false, message: resolved.problems.join('\n') };
  }

  // One open order per conversation: a new one replaces any unfinished one.
  await db
    .from('whatsapp_orders')
    .update({ status: 'cancelled' })
    .eq('account_id', ids.accountId)
    .eq('conversation_id', ids.conversationId)
    .in('status', [...ACTIVE_ORDER_STATUSES]);

  const { data, error } = await db
    .from('whatsapp_orders')
    .insert({
      account_id: ids.accountId,
      conversation_id: ids.conversationId,
      contact_id: ids.contactId,
    })
    .select(ORDER_COLUMNS)
    .single();
  if (error) throw new Error(`Could not start order: ${error.message}`);
  const order = rowToState(data as unknown as Record<string, unknown>);

  const result = await submitAiOrder(
    buildDeps(db, ids, order.id, contact),
    order,
    {
      outlet_id: outlet.outlet_id,
      order_type: request.order_type,
      customer_name: request.customer_name,
      delivery_address: request.delivery_address,
      notes: request.notes,
      lines: resolved.lines,
    }
  );
  return result.ok ? { ok: true } : { ok: false, message: '' };
}
