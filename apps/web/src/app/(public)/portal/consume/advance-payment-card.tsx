'use client';

import { CalendarPlus, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { intlLocaleForPortal } from '../i18n/messages';
import { usePortalLocale } from '../i18n/provider';

import type { PortalAdvanceOptionDto, PortalSessionDto } from '@storageos/shared';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ApiError } from '@/lib/auth/api';
import { portalApiFetch } from '@/lib/portal/portal-fetch';

export type AdvanceMethod = 'saved' | 'card' | 'bizum';

/** Pagar varios meses de una vez. Solo si el negocio cobra online. */
export function AdvancePaymentCard({
  session,
  methods,
  refreshKey,
  onPay,
  onLoadError,
}: {
  /** La página avisa de que falta algo (la tarjeta se oculta). */
  onLoadError?: () => void;
  session: PortalSessionDto;
  methods: AdvanceMethod[];
  /** Cambia cuando se paga algo: las opciones son otras. */
  refreshKey: string;
  onPay: (invoiceId: string, method: AdvanceMethod) => Promise<void>;
}) {
  const t = useTranslations('portal.consume.advance');
  const { locale } = usePortalLocale();
  const [options, setOptions] = useState<PortalAdvanceOptionDto[]>([]);
  const [picked, setPicked] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const headers = { Authorization: `Bearer ${session.accessToken}` };

  useEffect(() => {
    let alive = true;
    portalApiFetch<PortalAdvanceOptionDto[]>('/portal/me/advance-options', {
      headers,
      requiresAuth: false,
    })
      .then((rows) => {
        if (alive) setOptions(rows);
      })
      .catch(() => {
        if (alive) {
          setOptions([]);
          onLoadError?.();
        }
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.accessToken, refreshKey]);

  if (options.length === 0 || methods.length === 0) return null;
  const intl = intlLocaleForPortal(locale);
  const money = (n: number) => n.toLocaleString(intl, { style: 'currency', currency: 'EUR' });
  const date = (ymd: string) =>
    new Date(`${ymd}T12:00:00Z`).toLocaleDateString(intl, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    });

  async function pay(contractId: string, months: number, method: AdvanceMethod) {
    setBusy(`${contractId}:${method}`);
    try {
      const { invoiceId } = await portalApiFetch<{ invoiceId: string }>(
        `/portal/me/contracts/${contractId}/advance`,
        { method: 'POST', json: { months }, headers, requiresAuth: false },
      );
      await onPay(invoiceId, method);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : t('error'));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <CalendarPlus className="h-5 w-5 text-muted-foreground" /> {t('title')}
        </CardTitle>
        <CardDescription>{t('subtitle')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {options.map((o) => {
          const months = picked[o.contractId] ?? o.options[0]!.months;
          const option = o.options.find((x) => x.months === months) ?? o.options[0]!;
          return (
            <div key={o.contractId} className="space-y-2 rounded-md border p-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">{t('unit', { unit: o.unitCode })}</span>
                <select
                  value={option.months}
                  onChange={(e) =>
                    setPicked((p) => ({ ...p, [o.contractId]: Number(e.target.value) }))
                  }
                  aria-label={t('monthsLabel')}
                  className="h-9 rounded-md border border-input bg-background px-3 text-base sm:text-sm"
                >
                  {o.options.map((x) => (
                    <option key={x.months} value={x.months}>
                      {t('monthsOption', { months: x.months, total: money(x.total) })}
                    </option>
                  ))}
                </select>
              </div>
              <p className="text-xs text-muted-foreground">
                {t('covers', { from: date(option.periodStart), to: date(option.periodEnd) })}
              </p>
              <div className="flex flex-wrap gap-2">
                {methods.map((m) => (
                  <Button
                    key={m}
                    size="sm"
                    variant={m === methods[0] ? 'default' : 'outline'}
                    disabled={busy !== null}
                    onClick={() => void pay(o.contractId, option.months, m)}
                  >
                    {busy === `${o.contractId}:${m}` && (
                      <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                    )}
                    {t(`pay.${m}`, { total: money(option.total) })}
                  </Button>
                ))}
              </div>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
