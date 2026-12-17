'use client';

// ============================================================
// PosOutletsSettings — Settings → Food ordering
//
// Link the BellPepper POS outlets that WhatsApp orders are sent to.
// Talks to the admin-only `/api/pos/outlets` route. The shared secret
// is write-only: it is encrypted on the server and never returned, so
// the edit dialog shows a blank field and "leave blank to keep".
// ============================================================

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  Copy,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  ShoppingBag,
  Trash2,
} from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RequireRole } from '@/components/auth/require-role';
import { useAuth } from '@/hooks/use-auth';
import { SettingsPanelHead } from './settings-panel-head';

interface PosOutlet {
  id: string;
  outlet_id: string;
  name: string;
  api_url: string | null;
  enabled: boolean;
  menu_mode: 'pos' | 'crm';
  menu: { categories: number; items: number } | null;
}

export function PosOutletsSettings() {
  const { canEditSettings, profileLoading } = useAuth();
  const t = useTranslations('Settings.pos');

  const [outlets, setOutlets] = useState<PosOutlet[]>([]);
  const [loading, setLoading] = useState(true);
  const [dialog, setDialog] = useState<{ outlet: PosOutlet | null } | null>(
    null
  );
  const [removing, setRemoving] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);

  async function handleSyncMenus() {
    setSyncing(true);
    try {
      const res = await fetch('/api/pos/sync-menus', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error ?? t('syncFailed'));
        return;
      }
      const results = (data.results ?? []) as {
        name: string;
        ok: boolean;
        error?: string;
      }[];
      const ok = results.filter((r) => r.ok).length;
      if (ok > 0) {
        toast.success(t('syncDone', { ok, total: results.length }));
      }
      for (const r of results.filter((x) => !x.ok)) {
        toast.error(
          t('syncFailedShop', { name: r.name, error: r.error ?? '' })
        );
      }
    } catch {
      toast.error(t('networkError'));
    } finally {
      setSyncing(false);
    }
  }

  const load = useCallback(async () => {
    // Members below admin can't list outlets (admin-only route), so skip
    // the request and show the read-only notice instead of an error.
    // Wait for the role to resolve first, or an admin briefly sees the
    // read-only notice.
    if (profileLoading) return;
    if (!canEditSettings) {
      setLoading(false);
      return;
    }
    try {
      const res = await fetch('/api/pos/outlets', { cache: 'no-store' });
      if (!res.ok) {
        const payload = await res.json().catch(() => ({}));
        toast.error(payload.error || t('loadFailed'));
        return;
      }
      const data = (await res.json()) as { outlets: PosOutlet[] };
      setOutlets(data.outlets);
    } catch (err) {
      console.error('[PosOutletsSettings] load error:', err);
      toast.error(t('networkError'));
    } finally {
      setLoading(false);
    }
  }, [canEditSettings, profileLoading, t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleRemove(outlet: PosOutlet) {
    if (!window.confirm(t('removeConfirm', { name: outlet.name }))) return;
    setRemoving(outlet.outlet_id);
    try {
      const res = await fetch(
        `/api/pos/outlets?outlet_id=${encodeURIComponent(outlet.outlet_id)}`,
        { method: 'DELETE' }
      );
      if (!res.ok) {
        const payload = await res.json().catch(() => ({}));
        toast.error(payload.error || t('networkError'));
        return;
      }
      toast.success(t('removed'));
      setOutlets((prev) => prev.filter((o) => o.id !== outlet.id));
    } catch (err) {
      console.error('[PosOutletsSettings] remove error:', err);
      toast.error(t('networkError'));
    } finally {
      setRemoving(null);
    }
  }

  async function copyEventsUrl() {
    try {
      await navigator.clipboard.writeText(
        `${window.location.origin}/api/pos/events`
      );
      toast.success(t('copied'));
    } catch {
      toast.error(t('copyFailed'));
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="text-primary size-6 animate-spin" />
      </div>
    );
  }

  return (
    <section className="animate-in fade-in-50 space-y-6 duration-200">
      <SettingsPanelHead
        title={t('title')}
        description={t('description')}
        action={
          <RequireRole min="admin">
            <div className="flex gap-2">
              {outlets.length > 0 && (
                <Button
                  variant="outline"
                  onClick={handleSyncMenus}
                  disabled={syncing}
                >
                  {syncing ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <RefreshCw className="size-4" />
                  )}
                  {syncing ? t('syncing') : t('syncMenus')}
                </Button>
              )}
              <Button onClick={() => setDialog({ outlet: null })}>
                <Plus className="size-4" />
                {t('addOutlet')}
              </Button>
            </div>
          </RequireRole>
        }
      />

      {!canEditSettings ? (
        <Card>
          <CardContent className="py-8 text-center">
            <p className="text-muted-foreground text-sm">{t('adminOnly')}</p>
          </CardContent>
        </Card>
      ) : outlets.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-10 text-center">
            <ShoppingBag className="text-muted-foreground size-6" />
            <p className="text-foreground mt-2 text-sm font-medium">
              {t('empty')}
            </p>
            <p className="text-muted-foreground mt-1 max-w-[46ch] text-xs">
              {t('emptyHint')}
            </p>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="p-0">
            <ul className="divide-border divide-y">
              {outlets.map((o) => (
                <li
                  key={o.id}
                  className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:gap-4"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="text-foreground truncate text-sm font-medium">
                        {o.name}
                      </span>
                      <Badge
                        className={
                          o.enabled
                            ? 'border-emerald-500/40 bg-emerald-500/10 text-[10px] tracking-wide text-emerald-300 uppercase'
                            : 'border-border bg-muted text-muted-foreground text-[10px] tracking-wide uppercase'
                        }
                      >
                        {o.enabled ? t('enabled') : t('disabled')}
                      </Badge>
                      {o.menu_mode === 'crm' ? (
                        <Badge className="border-border bg-muted text-muted-foreground text-[10px] tracking-wide uppercase">
                          {t('crmBadge')}
                        </Badge>
                      ) : null}
                    </div>
                    <p className="text-muted-foreground mt-0.5 font-mono text-xs">
                      {o.outlet_id}
                    </p>
                    <p className="text-muted-foreground mt-0.5 truncate text-xs">
                      {o.menu_mode === 'crm'
                        ? o.menu
                          ? `${t('crmOutletUrl')} · ${t('menuSummary', o.menu)}`
                          : `${t('crmOutletUrl')} · ${t('menuNone')}`
                        : o.api_url}
                    </p>
                  </div>
                  <div className="flex gap-2 self-start sm:self-auto">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setDialog({ outlet: o })}
                    >
                      <Pencil className="size-4" />
                      {t('edit')}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => handleRemove(o)}
                      disabled={removing === o.outlet_id}
                      className="border-red-500/40 bg-red-500/10 text-red-300 hover:border-red-500/60 hover:bg-red-500/20 hover:text-red-200"
                    >
                      {removing === o.outlet_id ? (
                        <Loader2 className="size-4 animate-spin" />
                      ) : (
                        <Trash2 className="size-4" />
                      )}
                      {t('remove')}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      {canEditSettings ? (
        <Card>
          <CardContent className="space-y-2 py-4">
            <h3 className="text-foreground text-sm font-semibold">
              {t('webhookTitle')}
            </h3>
            <p className="text-muted-foreground text-xs">{t('webhookDesc')}</p>
            <div className="flex gap-2">
              <Input
                readOnly
                value={
                  typeof window === 'undefined'
                    ? '/api/pos/events'
                    : `${window.location.origin}/api/pos/events`
                }
                className="font-mono text-xs"
                onFocus={(e) => e.currentTarget.select()}
              />
              <Button type="button" variant="outline" onClick={copyEventsUrl}>
                <Copy className="size-4" />
                {t('copy')}
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : null}

      {dialog ? (
        <OutletDialog
          outlet={dialog.outlet}
          onClose={() => setDialog(null)}
          onSaved={() => {
            setDialog(null);
            void load();
          }}
        />
      ) : null}
    </section>
  );
}

// ------------------------------------------------------------
// Link / edit dialog. Mounted only while open, so its state starts
// fresh each time and needs no reset logic.
// ------------------------------------------------------------

function OutletDialog({
  outlet,
  onClose,
  onSaved,
}: {
  outlet: PosOutlet | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useTranslations('Settings.pos');
  const editing = outlet !== null;

  const [outletId, setOutletId] = useState(outlet?.outlet_id ?? '');
  const [name, setName] = useState(outlet?.name ?? '');
  const [apiUrl, setApiUrl] = useState(outlet?.api_url ?? 'https://');
  const [crmMode, setCrmMode] = useState(outlet?.menu_mode === 'crm');
  const [csv, setCsv] = useState('');
  const [csvName, setCsvName] = useState('');
  const [secret, setSecret] = useState('');
  const [enabled, setEnabled] = useState(outlet?.enabled ?? true);
  const [saving, setSaving] = useState(false);

  async function handleSave() {
    if (!outletId.trim() || !name.trim()) {
      toast.error(t('required'));
      return;
    }
    if (crmMode) {
      if (!csv && !(editing && outlet?.menu)) {
        toast.error(t('menuRequired'));
        return;
      }
    } else {
      if (!/^https:\/\/\S+/i.test(apiUrl)) {
        toast.error(t('required'));
        return;
      }
      if (!editing && !secret) {
        toast.error(t('secretRequired'));
        return;
      }
    }
    setSaving(true);
    try {
      const res = await fetch('/api/pos/outlets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          outlet_id: outletId.trim(),
          name: name.trim(),
          menu_mode: crmMode ? 'crm' : 'pos',
          ...(crmMode
            ? csv
              ? { menu_csv: csv }
              : {}
            : {
                api_url: apiUrl.trim(),
                // Omitted when blank so an edit keeps the stored secret.
                ...(secret ? { webhook_secret: secret } : {}),
              }),
          enabled,
        }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(payload.error || t('networkError'));
        return;
      }
      toast.success(t('saved'));
      onSaved();
    } catch (err) {
      console.error('[OutletDialog] save error:', err);
      toast.error(t('networkError'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="border-border bg-popover sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">
            {editing ? t('editTitle') : t('linkTitle')}
          </DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {t('linkDesc')}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="pos-outlet-id" className="text-muted-foreground">
              {t('outletIdLabel')}
            </Label>
            <Input
              id="pos-outlet-id"
              value={outletId}
              disabled={editing}
              maxLength={120}
              className="font-mono text-xs"
              onChange={(e) => setOutletId(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pos-outlet-name" className="text-muted-foreground">
              {t('nameLabel')}
            </Label>
            <Input
              id="pos-outlet-name"
              value={name}
              maxLength={120}
              placeholder={t('namePlaceholder')}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pos-outlet-mode" className="text-muted-foreground">
              {t('modeLabel')}
            </Label>
            <select
              id="pos-outlet-mode"
              value={crmMode ? 'crm' : 'pos'}
              onChange={(e) => setCrmMode(e.target.value === 'crm')}
              className="border-input bg-background h-9 w-full rounded-md border px-3 text-sm"
            >
              <option value="pos">{t('modePos')}</option>
              <option value="crm">{t('modeCrm')}</option>
            </select>
          </div>
          {crmMode ? (
            <div className="space-y-1.5">
              <Label htmlFor="pos-outlet-csv" className="text-muted-foreground">
                {t('menuLabel')}
              </Label>
              <Input
                id="pos-outlet-csv"
                type="file"
                accept=".csv,text/csv"
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  setCsv(await file.text());
                  setCsvName(file.name);
                }}
              />
              <p className="text-muted-foreground text-xs">
                {csvName
                  ? t('menuLoaded', { file: csvName })
                  : outlet?.menu
                    ? t('menuSummary', outlet.menu)
                    : t('menuHint')}
              </p>
              <p className="text-muted-foreground text-xs">{t('crmHint')}</p>
            </div>
          ) : (
            <>
              <div className="space-y-1.5">
                <Label
                  htmlFor="pos-outlet-url"
                  className="text-muted-foreground"
                >
                  {t('apiUrlLabel')}
                </Label>
                <Input
                  id="pos-outlet-url"
                  type="url"
                  value={apiUrl}
                  className="font-mono text-xs"
                  onChange={(e) => setApiUrl(e.target.value)}
                />
                <p className="text-muted-foreground text-xs">
                  {t('apiUrlHint')}
                </p>
              </div>
              <div className="space-y-1.5">
                <Label
                  htmlFor="pos-outlet-secret"
                  className="text-muted-foreground"
                >
                  {t('secretLabel')}
                </Label>
                <Input
                  id="pos-outlet-secret"
                  type="password"
                  autoComplete="off"
                  value={secret}
                  className="font-mono text-xs"
                  onChange={(e) => setSecret(e.target.value)}
                />
                <p className="text-muted-foreground text-xs">
                  {editing ? t('secretKeepHint') : t('secretHint')}
                </p>
              </div>
            </>
          )}
          <label className="flex cursor-pointer items-center gap-2.5">
            <Checkbox
              checked={enabled}
              onCheckedChange={(checked) => setEnabled(checked === true)}
            />
            <span className="text-foreground text-sm">{t('enabledLabel')}</span>
          </label>
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            onClick={onClose}
            className="border-border text-muted-foreground hover:bg-muted"
          >
            {t('cancel')}
          </Button>
          <Button onClick={handleSave} disabled={saving}>
            {saving ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                {t('saving')}
              </>
            ) : (
              t('save')
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
