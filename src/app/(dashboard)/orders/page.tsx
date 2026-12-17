'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, MessageSquare, ShoppingBag } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { createClient } from '@/lib/supabase/client';

interface OrderLine {
  name: string;
  quantity: number;
  options?: string[];
}

interface OrderRow {
  id: string;
  status: string;
  order_type: 'collection' | 'delivery' | null;
  lines: OrderLine[] | null;
  total: number | null;
  currency: string;
  delivery_address: string | null;
  customer_name: string | null;
  conversation_id: string;
  confirmed_at: string | null;
  created_at: string;
  contacts: { name: string | null; phone: string } | null;
}

type Filter = 'all' | 'placed' | 'progress' | 'done';

const POLL_MS = 10_000;
const PLACED = ['placed', 'paid', 'sent_to_pos'];
const DONE = ['cancelled', 'failed', 'payment_expired'];

function matches(filter: Filter, status: string): boolean {
  if (filter === 'all') return true;
  if (filter === 'placed') return PLACED.includes(status);
  if (filter === 'done') return DONE.includes(status);
  return !PLACED.includes(status) && !DONE.includes(status);
}

function statusClass(status: string): string {
  if (PLACED.includes(status))
    return 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300';
  if (DONE.includes(status))
    return 'border-border bg-muted text-muted-foreground';
  return 'border-amber-500/40 bg-amber-500/10 text-amber-300';
}

function money(amount: number | null, currency: string): string {
  if (amount === null) return '—';
  try {
    return new Intl.NumberFormat('en-IE', {
      style: 'currency',
      currency,
    }).format(Number(amount));
  } catch {
    return `${Number(amount).toFixed(2)} ${currency}`;
  }
}

export default function OrdersPage() {
  const t = useTranslations('Orders');
  const router = useRouter();
  const [orders, setOrders] = useState<OrderRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [filter, setFilter] = useState<Filter>('placed');

  const load = useCallback(async () => {
    const supabase = createClient();
    const { data, error: err } = await supabase
      .from('whatsapp_orders')
      .select(
        'id, status, order_type, lines, total, currency, delivery_address, customer_name, conversation_id, confirmed_at, created_at, contacts(name, phone)'
      )
      .order('created_at', { ascending: false })
      .limit(200);
    if (err) {
      setError(true);
    } else {
      setError(false);
      setOrders((data ?? []) as unknown as OrderRow[]);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    // Initial fetch plus a light poll so new orders show up on their own.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [load]);

  const visible = useMemo(
    () => orders.filter((o) => matches(filter, o.status)),
    [orders, filter]
  );

  const filters: { key: Filter; label: string }[] = [
    { key: 'placed', label: t('filterPlaced') },
    { key: 'progress', label: t('filterInProgress') },
    { key: 'done', label: t('filterDone') },
    { key: 'all', label: t('filterAll') },
  ];

  return (
    <section className="space-y-4 p-4 md:p-6">
      <div>
        <h1 className="text-foreground text-xl font-semibold">{t('title')}</h1>
        <p className="text-muted-foreground text-sm">{t('description')}</p>
      </div>

      <div className="flex flex-wrap gap-2">
        {filters.map((f) => (
          <Button
            key={f.key}
            size="sm"
            variant={filter === f.key ? 'default' : 'outline'}
            onClick={() => setFilter(f.key)}
          >
            {f.label}
          </Button>
        ))}
      </div>

      {loading ? (
        <div className="flex items-center justify-center py-12">
          <Loader2 className="text-primary size-6 animate-spin" />
        </div>
      ) : error ? (
        <Card>
          <CardContent className="text-muted-foreground py-8 text-center text-sm">
            {t('loadFailed')}
          </CardContent>
        </Card>
      ) : visible.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center py-10 text-center">
            <ShoppingBag className="text-muted-foreground size-6" />
            <p className="text-foreground mt-2 text-sm font-medium">
              {t('empty')}
            </p>
            <p className="text-muted-foreground mt-1 text-xs">
              {t('emptyHint')}
            </p>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('colTime')}</TableHead>
                  <TableHead>{t('colCustomer')}</TableHead>
                  <TableHead>{t('colOrder')}</TableHead>
                  <TableHead>{t('colType')}</TableHead>
                  <TableHead>{t('colTotal')}</TableHead>
                  <TableHead>{t('colStatus')}</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {visible.map((o) => (
                  <TableRow key={o.id}>
                    <TableCell className="text-xs whitespace-nowrap">
                      {new Date(o.confirmed_at ?? o.created_at).toLocaleString(
                        'en-IE',
                        { dateStyle: 'short', timeStyle: 'short' }
                      )}
                    </TableCell>
                    <TableCell>
                      <div className="text-sm font-medium">
                        {o.customer_name || o.contacts?.name || t('noName')}
                      </div>
                      <div className="text-muted-foreground text-xs">
                        {o.contacts?.phone}
                      </div>
                    </TableCell>
                    <TableCell className="max-w-[320px] text-xs whitespace-normal">
                      {(o.lines ?? []).map((l, i) => (
                        <div key={i}>
                          {l.quantity}× {l.name}
                          {l.options?.length ? (
                            <span className="text-muted-foreground">
                              {' '}
                              ({l.options.join(', ')})
                            </span>
                          ) : null}
                        </div>
                      ))}
                    </TableCell>
                    <TableCell className="text-xs">
                      {o.order_type ? t(o.order_type) : '—'}
                      {o.order_type === 'delivery' && o.delivery_address ? (
                        <div className="text-muted-foreground max-w-[200px] whitespace-normal">
                          {o.delivery_address}
                        </div>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-sm whitespace-nowrap">
                      {money(o.total, o.currency)}
                      {o.status === 'placed' ? (
                        <div className="text-muted-foreground text-xs">
                          {t('payOnCollection')}
                        </div>
                      ) : null}
                    </TableCell>
                    <TableCell>
                      <Badge
                        className={`${statusClass(o.status)} text-[10px] tracking-wide uppercase`}
                      >
                        {t(`status.${o.status}`)}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          router.push(`/inbox?c=${o.conversation_id}`)
                        }
                      >
                        <MessageSquare className="size-4" />
                        {t('openChat')}
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}
    </section>
  );
}
