import type { SupabaseClient } from '@supabase/supabase-js';

import { sendMessageToConversation } from '@/lib/whatsapp/send-message';

/**
 * Events the POS sends to `POST /api/pos/events` (signed with the
 * outlet secret):
 *
 *   checkout.paid     data { crm_order_id, order_id, order_number }
 *   checkout.expired  data { crm_order_id }
 *   checkout.failed   data { crm_order_id, ... }  paid, but the POS order failed
 *   order.status      data { crm_order_id, order_id, status }
 *
 * `crm_order_id` is our `whatsapp_orders.id`. The POS creates its order
 * only after Adyen confirms payment, so `checkout.paid` is the moment
 * an order becomes real.
 */

export interface PosEvent {
  id: string;
  event: string;
  outlet_id: string;
  occurred_at: string;
  data: Record<string, unknown>;
}

export type PosOrderStatus =
  'preparing' | 'ready' | 'out-for-delivery' | 'completed' | 'cancelled';

/** Row subset the planner needs. */
export interface OrderRow {
  id: string;
  account_id: string;
  conversation_id: string;
  status: string;
  order_type: string | null;
  pos_status: string | null;
}

export interface OrderPlan {
  update: Record<string, unknown>;
  message: string | null;
}

/** Parse the JSON body of an event; returns null if the shape is wrong. */
export function parsePosEvent(raw: unknown): PosEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const e = raw as Record<string, unknown>;
  if (typeof e.id !== 'string' || !e.id) return null;
  if (typeof e.event !== 'string' || !e.event) return null;
  if (typeof e.outlet_id !== 'string' || !e.outlet_id) return null;
  const data =
    e.data && typeof e.data === 'object' && !Array.isArray(e.data)
      ? (e.data as Record<string, unknown>)
      : {};
  return {
    id: e.id,
    event: e.event,
    outlet_id: e.outlet_id,
    occurred_at: typeof e.occurred_at === 'string' ? e.occurred_at : '',
    data,
  };
}

export function eventCrmOrderId(event: PosEvent): string | null {
  const id = event.data.crm_order_id;
  return typeof id === 'string' && id ? id : null;
}

const STATUS_RANK: Record<PosOrderStatus, number> = {
  preparing: 1,
  ready: 2,
  'out-for-delivery': 3,
  completed: 4,
  cancelled: 5,
};

function isPosOrderStatus(value: unknown): value is PosOrderStatus {
  return typeof value === 'string' && value in STATUS_RANK;
}

function str(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number') return String(value);
  return null;
}

function statusMessage(
  status: PosOrderStatus,
  orderType: string | null
): string {
  switch (status) {
    case 'preparing':
      return 'Your order is now being prepared.';
    case 'ready':
      return orderType === 'delivery'
        ? 'Your order is ready and will be on its way shortly.'
        : 'Your order is ready for collection.';
    case 'out-for-delivery':
      return 'Your order is on its way.';
    case 'completed':
      return 'Your order is complete. Thank you for ordering from Bell Pepper!';
    case 'cancelled':
      return 'Your order has been cancelled. Please get in touch if you have any questions.';
  }
}

/**
 * Decide what a POS event does to an order. Pure: no I/O, so every
 * transition is unit-tested. Returns null when the event changes
 * nothing (already applied, out of order, or not relevant).
 */
export function planOrderUpdate(
  event: PosEvent,
  order: OrderRow,
  nowIso: string = new Date().toISOString()
): OrderPlan | null {
  switch (event.event) {
    case 'checkout.paid': {
      // Redelivery with a new event id: already recorded, do nothing.
      if (order.status === 'sent_to_pos') return null;
      const orderNumber = str(event.data.order_number);
      return {
        update: {
          status: 'sent_to_pos',
          paid_at: nowIso,
          pos_order_id: str(event.data.order_id),
          pos_order_number: orderNumber,
          pos_error: null,
        },
        message: orderNumber
          ? `Payment received, thank you! Your order #${orderNumber} is confirmed.`
          : 'Payment received, thank you! Your order is confirmed.',
      };
    }

    case 'checkout.expired': {
      // Only an unpaid order can expire.
      if (order.status !== 'awaiting_payment') return null;
      return {
        update: { status: 'payment_expired' },
        message:
          'Your payment link has expired and no payment was taken. Message us any time to start a new order.',
      };
    }

    case 'checkout.failed': {
      if (order.status === 'sent_to_pos') return null;
      const reason =
        str(event.data.message) ??
        str(event.data.reason) ??
        str(event.data.error) ??
        'The POS could not create the order after payment';
      return {
        update: { status: 'failed', pos_error: reason, paid_at: nowIso },
        message:
          'We received your payment but ran into a problem placing your order. Our team will contact you shortly to put it right.',
      };
    }

    case 'order.status': {
      const next = event.data.status;
      if (!isPosOrderStatus(next)) return null;
      const current = isPosOrderStatus(order.pos_status)
        ? STATUS_RANK[order.pos_status]
        : 0;
      // Events can arrive out of order; never move backwards, and a
      // completed order cannot be cancelled afterwards.
      if (STATUS_RANK[next] <= current) return null;
      if (order.pos_status === 'completed') return null;
      return {
        update: {
          pos_status: next,
          pos_order_id: str(event.data.order_id) ?? undefined,
        },
        message: statusMessage(next, order.order_type),
      };
    }

    default:
      return null;
  }
}

export type ApplyResult =
  | { result: 'applied'; notified: boolean }
  | { result: 'ignored' }
  | { result: 'unknown_order' };

/**
 * Apply an already-verified, not-yet-seen event: update the order and
 * tell the customer on WhatsApp. `db` must be the service-role client
 * (the POS has no Supabase session); every query is scoped to the
 * outlet's account.
 *
 * The WhatsApp message is best-effort. Free-text only delivers inside
 * Meta's 24-hour window; if it is rejected the order update still
 * stands and `notified` is false.
 */
export async function applyPosEvent(
  db: SupabaseClient,
  accountId: string,
  event: PosEvent
): Promise<ApplyResult> {
  const crmOrderId = eventCrmOrderId(event);
  if (!crmOrderId) return { result: 'unknown_order' };

  const { data: order, error } = await db
    .from('whatsapp_orders')
    .select('id, account_id, conversation_id, status, order_type, pos_status')
    .eq('id', crmOrderId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw new Error(`Order lookup failed: ${error.message}`);
  if (!order) return { result: 'unknown_order' };

  const plan = planOrderUpdate(event, order as OrderRow);
  if (!plan) return { result: 'ignored' };

  const update = Object.fromEntries(
    Object.entries(plan.update).filter(([, v]) => v !== undefined)
  );
  const { error: updateError } = await db
    .from('whatsapp_orders')
    .update(update)
    .eq('id', order.id)
    .eq('account_id', accountId);
  if (updateError) {
    throw new Error(`Order update failed: ${updateError.message}`);
  }

  let notified = false;
  if (plan.message) {
    try {
      await sendMessageToConversation(db, accountId, {
        conversationId: order.conversation_id,
        messageType: 'text',
        contentText: plan.message,
      });
      notified = true;
    } catch (err) {
      // Outside the 24h window, or Meta is down. Not worth failing the
      // event over: the order itself is already up to date.
      console.warn(
        '[pos] could not notify customer:',
        err instanceof Error ? err.message : String(err)
      );
    }
  }
  return { result: 'applied', notified };
}
