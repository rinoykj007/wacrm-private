import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  apply: vi.fn(),
  outlet: null as null | {
    account_id: string;
    webhook_secret_encrypted: string;
    enabled: boolean;
  },
  claimError: null as null | { code: string; message: string },
  claims: [] as Record<string, unknown>[],
  releases: [] as string[],
}));

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}));
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => v.replace('enc:', ''),
}));
vi.mock('@/lib/pos/events', async (orig) => ({
  ...(await orig<typeof import('@/lib/pos/events')>()),
  applyPosEvent: h.apply,
}));
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'pos_outlets') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: h.outlet, error: null }),
            }),
          }),
        };
      }
      return {
        insert: async (row: Record<string, unknown>) => {
          h.claims.push(row);
          return { error: h.claimError };
        },
        delete: () => ({
          eq: async (_col: string, id: string) => {
            h.releases.push(id);
            return { error: null };
          },
        }),
      };
    },
  }),
}));

import { POST } from './route';
import { signPosRequest } from '@/lib/pos/signature';

const SECRET = 'outlet-secret';
const body = JSON.stringify({
  id: 'evt-1',
  event: 'checkout.paid',
  outlet_id: 'out-1',
  occurred_at: '2026-12-17T12:00:00Z',
  data: { crm_order_id: 'ord-1', order_id: 'p1', order_number: 7 },
});

function req(raw: string, signature: string | null) {
  const headers = new Headers();
  if (signature) headers.set('x-wacrm-signature', signature);
  return new Request('https://crm.test/api/pos/events', {
    method: 'POST',
    headers,
    body: raw,
  });
}

type Res = { body: Record<string, unknown>; status: number };
const call = async (r: Request) => (await POST(r)) as unknown as Res;

describe('POST /api/pos/events', () => {
  beforeEach(() => {
    h.apply.mockReset();
    h.outlet = {
      account_id: 'acc-1',
      webhook_secret_encrypted: `enc:${SECRET}`,
      enabled: true,
    };
    h.claimError = null;
    h.claims = [];
    h.releases = [];
    h.apply.mockResolvedValue({ result: 'applied', notified: true });
  });

  it('applies a correctly signed event', async () => {
    const res = await call(req(body, signPosRequest(SECRET, body)));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'applied' });
    expect(h.claims[0]).toMatchObject({ id: 'evt-1', account_id: 'acc-1' });
    expect(h.apply).toHaveBeenCalledTimes(1);
  });

  it('rejects a missing, wrong or stale signature with 401', async () => {
    const stale = signPosRequest(SECRET, body, 1_000_000_000);
    for (const sig of [null, signPosRequest('wrong', body), stale]) {
      const res = await call(req(body, sig));
      expect(res.status).toBe(401);
    }
    expect(h.claims).toHaveLength(0);
    expect(h.apply).not.toHaveBeenCalled();
  });

  it('rejects a body changed after signing', async () => {
    const sig = signPosRequest(SECRET, body);
    const res = await call(req(body.replace('"p1"', '"p2"'), sig));
    expect(res.status).toBe(401);
    expect(h.apply).not.toHaveBeenCalled();
  });

  it('answers an unknown or disabled outlet exactly like a bad signature', async () => {
    h.outlet = null;
    expect((await call(req(body, signPosRequest(SECRET, body)))).status).toBe(
      401
    );
    h.outlet = {
      account_id: 'acc-1',
      webhook_secret_encrypted: `enc:${SECRET}`,
      enabled: false,
    };
    expect((await call(req(body, signPosRequest(SECRET, body)))).status).toBe(
      401
    );
  });

  it('returns 400 for a body that is not a valid event', async () => {
    expect((await call(req('not json', null))).status).toBe(400);
    expect((await call(req('{"id":"x"}', null))).status).toBe(400);
  });

  it('ignores a redelivered event id without applying it again', async () => {
    h.claimError = { code: '23505', message: 'duplicate key' };
    const res = await call(req(body, signPosRequest(SECRET, body)));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'duplicate' });
    expect(h.apply).not.toHaveBeenCalled();
  });

  it('releases the claim and returns 500 when applying fails, so the POS retries', async () => {
    h.apply.mockImplementation(() => {
      throw new Error('db down');
    });
    const res = await call(req(body, signPosRequest(SECRET, body)));
    expect(res.status).toBe(500);
    expect(h.releases).toEqual(['evt-1']);
  });
});
