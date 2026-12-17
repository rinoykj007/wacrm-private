import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  isStoredMenu,
  MenuImportError,
  menuSummary,
  parseMenuCsv,
} from '@/lib/orders/crm-menu';
import { encrypt } from '@/lib/whatsapp/encryption';

/**
 * Admin-only management of the POS outlets linked to this account.
 *
 *   GET    /api/pos/outlets             list (the secret is never returned)
 *   POST   /api/pos/outlets             add or update one outlet
 *   DELETE /api/pos/outlets?outlet_id=  remove one outlet
 *
 * The shared secret is accepted on POST, encrypted, and stored. It can
 * not be read back. To rotate it, POST the same outlet with a new one.
 */

const FIELDS =
  'id, outlet_id, name, api_url, enabled, menu_mode, created_at, updated_at';

function cleanApiUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:') return null;
    url.hash = '';
    url.search = '';
    return url.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const { data, error } = await supabase
      .from('pos_outlets')
      .select(FIELDS)
      .eq('account_id', accountId)
      .order('created_at');
    if (error) throw error;
    // Menu size for CRM-mode outlets (the menu itself is not sent).
    const { data: menus } = await supabase
      .from('pos_outlets')
      .select('outlet_id, crm_menu')
      .eq('account_id', accountId)
      .eq('menu_mode', 'crm');
    const sizes = new Map<string, { categories: number; items: number }>();
    for (const m of menus ?? []) {
      if (isStoredMenu(m.crm_menu)) {
        sizes.set(m.outlet_id as string, menuSummary(m.crm_menu));
      }
    }
    return NextResponse.json({
      outlets: (data ?? []).map((o) => ({
        ...o,
        menu: sizes.get(o.outlet_id as string) ?? null,
      })),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;

    const outletId =
      typeof body?.outlet_id === 'string' ? body.outlet_id.trim() : '';
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const apiUrl = cleanApiUrl(body?.api_url);
    const secret =
      typeof body?.webhook_secret === 'string' ? body.webhook_secret : '';
    const enabled = body?.enabled === false ? false : true;
    const crmMode = body?.menu_mode === 'crm';
    const csv = typeof body?.menu_csv === 'string' ? body.menu_csv : '';

    let crmMenu = null;
    if (csv.trim()) {
      try {
        crmMenu = parseMenuCsv(csv);
      } catch (err) {
        if (err instanceof MenuImportError) {
          return NextResponse.json({ error: err.message }, { status: 400 });
        }
        throw err;
      }
    }

    if (!outletId || !name) {
      return NextResponse.json(
        { error: 'outlet_id and name are required' },
        { status: 400 }
      );
    }
    if (!crmMode && !apiUrl) {
      return NextResponse.json(
        { error: 'api_url must be a valid https URL' },
        { status: 400 }
      );
    }

    const { data: existing, error: lookupError } = await supabase
      .from('pos_outlets')
      .select('id')
      .eq('account_id', accountId)
      .eq('outlet_id', outletId)
      .maybeSingle();
    if (lookupError) throw lookupError;

    if (existing) {
      const update: Record<string, unknown> = {
        name,
        api_url: crmMode ? null : apiUrl,
        enabled,
        menu_mode: crmMode ? 'crm' : 'pos',
      };
      // Omit the CSV to keep the stored menu.
      if (crmMenu) update.crm_menu = crmMenu;
      // Omit the secret to keep the stored one.
      if (secret) update.webhook_secret_encrypted = encrypt(secret);
      const { data, error } = await supabase
        .from('pos_outlets')
        .update(update)
        .eq('id', existing.id)
        .eq('account_id', accountId)
        .select(FIELDS)
        .single();
      if (error) throw error;
      return NextResponse.json({ outlet: data });
    }

    if (!crmMode && !secret) {
      return NextResponse.json(
        { error: 'webhook_secret is required for a new outlet' },
        { status: 400 }
      );
    }
    const { data, error } = await supabase
      .from('pos_outlets')
      .insert({
        account_id: accountId,
        outlet_id: outletId,
        name,
        api_url: crmMode ? null : apiUrl,
        webhook_secret_encrypted: crmMode ? null : encrypt(secret),
        enabled,
        menu_mode: crmMode ? 'crm' : 'pos',
        crm_menu: crmMenu,
      })
      .select(FIELDS)
      .single();
    if (error) {
      // outlet_id is unique across accounts: it can only be linked once.
      if (error.code === '23505') {
        return NextResponse.json(
          { error: 'This outlet is already linked to an account' },
          { status: 409 }
        );
      }
      throw error;
    }
    return NextResponse.json({ outlet: data }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const outletId = new URL(request.url).searchParams.get('outlet_id');
    if (!outletId) {
      return NextResponse.json(
        { error: 'outlet_id is required' },
        { status: 400 }
      );
    }
    const { error } = await supabase
      .from('pos_outlets')
      .delete()
      .eq('account_id', accountId)
      .eq('outlet_id', outletId);
    if (error) throw error;
    return NextResponse.json({ success: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
