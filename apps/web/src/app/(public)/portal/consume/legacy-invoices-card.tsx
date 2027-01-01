'use client';

import { History } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';

import { intlLocaleForPortal } from '../i18n/messages';
import { usePortalLocale } from '../i18n/provider';

import type { PortalLegacyInvoiceDto, PortalSessionDto } from '@storageos/shared';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { portalApiFetch } from '@/lib/portal/portal-fetch';

/** Cuántas se ven antes de «Ver las N facturas». */
const FIRST = 6;

/**
 * Las facturas del programa que usaba el negocio antes (histórico importado),
 * en solo lectura. Las anuladas no se enseñan; las pendientes remiten a «Tus
 * facturas» (la deuda la lleva el saldo anterior, para no enseñarla dos veces).
 * Si no tiene ninguna, no se enseña.
 */
export function LegacyInvoicesCard({
  session,
  onLoadError,
}: {
  session: PortalSessionDto;
  onLoadError?: () => void;
}) {
  const t = useTranslations('portal.consume.legacyInvoices');
  const { locale } = usePortalLocale();
  const [items, setItems] = useState<PortalLegacyInvoiceDto[] | null>(null);
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    let alive = true;
    portalApiFetch<PortalLegacyInvoiceDto[]>('/portal/me/legacy-invoices', {
      headers: { Authorization: `Bearer ${session.accessToken}` },
      requiresAuth: false,
    })
      .then((rows) => {
        if (alive) setItems(rows);
      })
      .catch(() => {
        // Es solo de consulta: si falla, no se enseña y la página lo avisa.
        if (alive) onLoadError?.();
        if (alive) setItems([]);
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.accessToken]);

  if (!items || items.length === 0) return null;

  const intl = intlLocaleForPortal(locale);
  const eur = (n: number) => n.toLocaleString(intl, { style: 'currency', currency: 'EUR' });
  const date = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(intl);
  const systems = [...new Set(items.map((i) => i.sourceSystem))].join(', ');
  const shown = showAll ? items : items.slice(0, FIRST);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <History className="h-5 w-5 text-muted-foreground" /> {t('title')}
        </CardTitle>
        <CardDescription>{t('subtitle', { systems })}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <ul className="divide-y rounded-md border">
          {shown.map((i) => (
            <li key={i.id} className="flex items-start justify-between gap-3 px-3 py-2 text-sm">
              <div className="min-w-0">
                <p className="font-medium">{t('number', { number: i.number })}</p>
                <p className="text-xs text-muted-foreground">
                  {date(i.issueDate)}
                  {i.concept ? ` · ${i.concept}` : ''}
                  {i.unitLabel ? ` · ${i.unitLabel}` : ''}
                </p>
                {i.status === 'paid' && i.paidAt && (
                  <p className="text-xs text-muted-foreground">
                    {t('paidOn', { date: date(i.paidAt) })}
                  </p>
                )}
                {i.status === 'pending' && i.dueDate && (
                  <p className="text-xs text-muted-foreground">
                    {t('dueOn', { date: date(i.dueDate) })}
                  </p>
                )}
                {i.status === 'pending' && (
                  <p className="text-xs text-amber-700 dark:text-amber-300">{t('pendingNote')}</p>
                )}
              </div>
              <div className="flex shrink-0 flex-col items-end gap-1">
                <span className="font-medium tabular-nums">{eur(i.total)}</span>
                <Badge variant={i.status === 'pending' ? 'outline' : 'secondary'}>
                  {t(`status.${i.status}`)}
                </Badge>
              </div>
            </li>
          ))}
        </ul>
        {items.length > FIRST && (
          <Button variant="ghost" size="sm" onClick={() => setShowAll((v) => !v)}>
            {showAll ? t('showLess') : t('showAll', { count: items.length })}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
