import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  PosApiError,
  createPosCheckout,
  getPosCheckoutStatus,
  getPosMenu,
  quotePosOrder,
  type PosOutletConnection,
} from './client';
import { verifyPosSignature } from './signature';

const outlet: PosOutletConnection = {
  outletId: 'out-1',
  apiUrl: 'https://pos.example.com/api/',
  secret: 'outlet-secret',
};

function mockFetch(status: number, body: unknown) {
  const fn = vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body === null ? '' : JSON.stringify(body)),
  }));
  vi.stubGlobal('fetch', fn);
  return fn;
}

afterEach(() => vi.unstubAllGlobals());

describe('POS client', () => {
  it('GETs the menu with a signature over an empty body', async () => {
    const fetchMock = mockFetch(200, { categories: [] });
    await getPosMenu(outlet, 'delivery');

    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe(
      'https://pos.example.com/api/wacrm/menu/out-1?order_type=delivery'
    );
    expect(init.method).toBe('GET');
    const header = (init.headers as Record<string, string>)[
      'x-wacrm-signature'
    ];
    expect(verifyPosSignature(outlet.secret, '', header)).toBe(true);
  });

  it('POSTs a quote signed over the exact JSON body sent', async () => {
    const fetchMock = mockFetch(200, { total: 12.5 });
    const request = {
      order_type: 'collection' as const,
      lines: [{ menu_item_id: 'm1', quantity: 2 }],
      phone: '+353894168409',
    };
    await quotePosOrder(outlet, request);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe('https://pos.example.com/api/wacrm/quote/out-1');
    expect(init.body).toBe(JSON.stringify(request));
    const header = (init.headers as Record<string, string>)[
      'x-wacrm-signature'
    ];
    expect(verifyPosSignature(outlet.secret, init.body as string, header)).toBe(
      true
    );
  });

  it('url-encodes the order id when reading checkout status', async () => {
    const fetchMock = mockFetch(200, {});
    await getPosCheckoutStatus(outlet, 'a/b');
    expect((fetchMock.mock.calls[0] as unknown[])[0]).toBe(
      'https://pos.example.com/api/wacrm/checkout/out-1/a%2Fb'
    );
  });

  it.each([
    [409, 'isConflict'],
    [400, 'isBadRequest'],
    [502, 'isPaymentProviderError'],
  ] as const)('maps checkout %i to PosApiError.%s', async (status, flag) => {
    mockFetch(status, { success: false, message: 'nope', errors: { x: 1 } });
    const err = await createPosCheckout(outlet, {
      crm_order_id: 'o1',
      order_type: 'collection',
      lines: [],
      customer: { phone: '+353894168409' },
    }).catch((e) => e);
    expect(err).toBeInstanceOf(PosApiError);
    expect(err.status).toBe(status);
    expect(err.message).toBe('nope');
    expect(err.errors).toEqual({ x: 1 });
    expect(err[flag]).toBe(true);
  });

  it('reports an unreachable POS as a 503', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('connect ECONNREFUSED');
      })
    );
    const err = await getPosMenu(outlet, 'collection').catch((e) => e);
    expect(err).toBeInstanceOf(PosApiError);
    expect(err.status).toBe(503);
  });
});
