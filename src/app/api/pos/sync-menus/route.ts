import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { loadEmbeddingsKey } from '@/lib/ai/config';
import { ingestDocument } from '@/lib/ai/knowledge';
import { isStoredMenu } from '@/lib/orders/crm-menu';
import { getPosMenu, type PosMenu } from '@/lib/pos/client';
import { combineMenuTexts } from '@/lib/pos/menu-text';
import { decrypt } from '@/lib/whatsapp/encryption';

/**
 * POST /api/pos/sync-menus  (admin+)
 *
 * Pull the menu of every active outlet and save it to the AI knowledge
 * base as one document per outlet ("Menu: <shop>"), so the auto-reply
 * agent can answer menu and price questions. Re-running updates the same
 * documents. A shop that fails does not stop the others.
 *
 * Orders are not affected: they still read the live POS menu.
 */
export async function POST() {
  try {
    const { supabase, accountId, userId } = await requireRole('admin');
    const limit = checkRateLimit(`pos-sync:${userId}`, {
      limit: 5,
      windowMs: 60_000,
    });
    if (!limit.success) return rateLimitResponse(limit);

    const { data: outlets, error } = await supabase
      .from('pos_outlets')
      .select(
        'outlet_id, name, api_url, webhook_secret_encrypted, menu_mode, crm_menu'
      )
      .eq('account_id', accountId)
      .eq('enabled', true)
      .order('created_at');
    if (error) throw error;
    if (!outlets?.length) {
      return NextResponse.json(
        { error: 'Link an outlet first.' },
        { status: 400 }
      );
    }

    const { key: embeddingsApiKey } = await loadEmbeddingsKey(
      supabase,
      accountId
    );

    const results: {
      outlet_id: string;
      name: string;
      ok: boolean;
      items?: number;
      error?: string;
    }[] = [];

    for (const o of outlets) {
      const name = (o.name as string) || (o.outlet_id as string);
      try {
        let collection: PosMenu;
        let delivery: PosMenu | null = null;
        if (o.menu_mode === 'crm') {
          if (!isStoredMenu(o.crm_menu)) throw new Error('No menu uploaded');
          collection = o.crm_menu as PosMenu;
        } else {
          const conn = {
            outletId: o.outlet_id as string,
            apiUrl: o.api_url as string,
            secret: decrypt(o.webhook_secret_encrypted as string),
          };
          collection = await getPosMenu(conn, 'collection');
          delivery = await getPosMenu(conn, 'delivery');
        }

        const content = combineMenuTexts(name, collection, delivery);
        if (!content) throw new Error('The menu has no items');
        const items = collection.categories.reduce(
          (n, c) => n + c.items.length,
          0
        );

        const title = `Menu: ${name}`;
        const { data: existing } = await supabase
          .from('ai_knowledge_documents')
          .select('id')
          .eq('account_id', accountId)
          .eq('title', title)
          .maybeSingle();

        let docId: string;
        if (existing) {
          docId = existing.id as string;
          const { error: upErr } = await supabase
            .from('ai_knowledge_documents')
            .update({ content })
            .eq('account_id', accountId)
            .eq('id', docId);
          if (upErr) throw upErr;
        } else {
          const { data: doc, error: insErr } = await supabase
            .from('ai_knowledge_documents')
            .insert({
              account_id: accountId,
              created_by: userId,
              title,
              content,
            })
            .select('id')
            .single();
          if (insErr || !doc) throw insErr ?? new Error('Save failed');
          docId = doc.id as string;
        }

        try {
          await ingestDocument(
            supabase,
            accountId,
            { embeddingsApiKey },
            docId,
            content
          );
        } catch (err) {
          // Saved; semantic indexing can be retried from the AI setup.
          console.error('[pos/sync-menus] ingest error:', err);
        }
        results.push({
          outlet_id: o.outlet_id as string,
          name,
          ok: true,
          items,
        });
      } catch (err) {
        console.error('[pos/sync-menus] outlet failed:', o.outlet_id, err);
        results.push({
          outlet_id: o.outlet_id as string,
          name,
          ok: false,
          error: err instanceof Error ? err.message : 'Sync failed',
        });
      }
    }

    return NextResponse.json({ results });
  } catch (err) {
    return toErrorResponse(err);
  }
}
