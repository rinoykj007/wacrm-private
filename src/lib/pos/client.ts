import { signPosRequest, POS_SIGNATURE_HEADER } from './signature';

/**
 * Server-side client for the BellPepper POS "wacrm" API.
 *
 * Never import this from a client component: every call is signed with
 * the outlet's shared secret, which must stay on the server.
 *
 * The POS owns the menu, prices, delivery charges, loyalty points and
 * payment links. The CRM only asks for them and shows the answers.
 */

export type PosOrderType = 'collection' | 'delivery';

export interface PosOutletConnection {
  /** POS outlet id (uuid). */
  outletId: string;
  /** POS API base URL including `/api`, e.g. https://pos.example.com/api */
  apiUrl: string;
  /** Per-outlet shared secret (decrypted). */
  secret: string;
}

export interface PosMenuChoiceOption {
  id: string;
  name: string;
  price: number;
}
export interface PosMenuChoice {
  id: string;
  title: string;
  required: boolean;
  min: number;
  max: number;
  options: PosMenuChoiceOption[];
}
export interface PosMenuItem {
  id: string;
  name: string;
  description?: string | null;
  price: number;
  image?: string | null;
  taxes?: unknown;
  has_choices: boolean;
  choices: PosMenuChoice[];
}
export interface PosMenuCategory {
  id: string;
  label: string;
  items: PosMenuItem[];
}
export interface PosMenu {
  order_type: PosOrderType;
  currency: string;
  categories: PosMenuCategory[];
}

export interface PosOrderLine {
  menu_item_id: string;
  /** 1-50 */
  quantity: number;
  choices?: { group_id: string; option_ids: string[] }[];
}

export interface PosQuoteRequest {
  order_type: PosOrderType;
  lines: PosOrderLine[];
  phone: string;
  delivery_address?: string | null;
  redeem?: { program_id: string } | null;
}

export interface PosQuote {
  items: unknown[];
  subtotal: number;
  delivery_charge: number;
  driving_distance?: number | null;
  driving_time?: number | null;
  points: {
    balance: number;
    customer_known: boolean;
    rewards: {
      program_id: string;
      name: string;
      points: number;
      discount: number;
    }[];
  } | null;
  redeemed_points: number;
  points_discount: number;
  total: number;
  currency: string;
}

export interface PosCheckoutRequest {
  crm_order_id: string;
  order_type: PosOrderType;
  lines: PosOrderLine[];
  customer: { phone: string; name?: string | null };
  delivery_address?: string | null;
  note?: string | null;
  redeem?: { program_id: string } | null;
  return_url?: string | null;
}

/** Adyen payment link, valid for 15 minutes. */
export interface PosCheckout {
  [key: string]: unknown;
}

export class PosApiError extends Error {
  readonly status: number;
  readonly errors: unknown;
  constructor(message: string, status: number, errors?: unknown) {
    super(message);
    this.name = 'PosApiError';
    this.status = status;
    this.errors = errors;
  }

  /** 409: already paid, or the order belongs to another outlet. */
  get isConflict(): boolean {
    return this.status === 409;
  }
  /** 400 on checkout: total below €0.01 (points cannot pay the whole order). */
  get isBadRequest(): boolean {
    return this.status === 400;
  }
  /** 502: Adyen error on the POS side. */
  get isPaymentProviderError(): boolean {
    return this.status === 502;
  }
}

const REQUEST_TIMEOUT_MS = 15_000;

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}${path}`;
}

async function posRequest<T>(
  outlet: PosOutletConnection,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown
): Promise<T> {
  // Sign the exact bytes we send. GETs are signed over "".
  const rawBody = method === 'GET' ? '' : JSON.stringify(body ?? {});
  const headers: Record<string, string> = {
    Accept: 'application/json',
    [POS_SIGNATURE_HEADER]: signPosRequest(outlet.secret, rawBody),
  };
  if (method === 'POST') headers['Content-Type'] = 'application/json';

  let res: Response;
  try {
    res = await fetch(joinUrl(outlet.apiUrl, path), {
      method,
      headers,
      body: method === 'POST' ? rawBody : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      cache: 'no-store',
    });
  } catch (err) {
    throw new PosApiError(
      err instanceof Error && err.name === 'TimeoutError'
        ? 'The POS did not answer in time'
        : 'Could not reach the POS',
      503
    );
  }

  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  if (!res.ok) {
    const err = (json ?? {}) as { message?: string; errors?: unknown };
    throw new PosApiError(
      err.message || `POS request failed (${res.status})`,
      res.status,
      err.errors
    );
  }
  return json as T;
}

const enc = encodeURIComponent;

export function getPosMenu(
  outlet: PosOutletConnection,
  orderType: PosOrderType
): Promise<PosMenu> {
  return posRequest<PosMenu>(
    outlet,
    'GET',
    `/wacrm/menu/${enc(outlet.outletId)}?order_type=${enc(orderType)}`
  );
}

export function quotePosOrder(
  outlet: PosOutletConnection,
  request: PosQuoteRequest
): Promise<PosQuote> {
  return posRequest<PosQuote>(
    outlet,
    'POST',
    `/wacrm/quote/${enc(outlet.outletId)}`,
    request
  );
}

/**
 * Create (or re-fetch) the payment link for an order. Sending the same
 * `crm_order_id` again returns the same open link, so retrying is safe.
 */
export function createPosCheckout(
  outlet: PosOutletConnection,
  request: PosCheckoutRequest
): Promise<PosCheckout> {
  return posRequest<PosCheckout>(
    outlet,
    'POST',
    `/wacrm/checkout/${enc(outlet.outletId)}`,
    request
  );
}

export function getPosCheckoutStatus(
  outlet: PosOutletConnection,
  crmOrderId: string
): Promise<PosCheckout> {
  return posRequest<PosCheckout>(
    outlet,
    'GET',
    `/wacrm/checkout/${enc(outlet.outletId)}/${enc(crmOrderId)}`
  );
}
