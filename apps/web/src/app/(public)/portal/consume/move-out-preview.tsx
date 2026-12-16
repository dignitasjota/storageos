'use client';

import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';

import { intlLocaleForPortal } from '../i18n/messages';
import { usePortalLocale } from '../i18n/provider';

import type { PortalMoveOutPreviewDto, PortalSessionDto } from '@storageos/shared';

import { portalApiFetch } from '@/lib/portal/portal-fetch';

/** Qué pasará si se va ese día: cuánto pagará, qué se le devuelve y qué hacer. */
export function MoveOutPreview({
  session,
  contractId,
  endDate,
}: {
  session: PortalSessionDto;
  contractId: string;
  endDate: string;
}) {
  const t = useTranslations('portal.consume.moveOutPreview');
  const { locale } = usePortalLocale();
  const [data, setData] = useState<PortalMoveOutPreviewDto | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    setData(null);
    setFailed(false);
    portalApiFetch<PortalMoveOutPreviewDto>(
      `/portal/me/contracts/${contractId}/move-out-preview?endDate=${endDate}`,
      { headers: { Authorization: `Bearer ${session.accessToken}` }, requiresAuth: false },
    )
      .then((d) => {
        if (alive) setData(d);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [session.accessToken, contractId, endDate]);

  // Es informativo: si falla, la baja se puede pedir igual.
  if (failed) return null;
  if (!data) return <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />;
  const money = (n: number) =>
    n.toLocaleString(intlLocaleForPortal(locale), { style: 'currency', currency: 'EUR' });

  return (
    <div className="space-y-2 rounded-md border bg-muted/30 p-3 text-xs">
      <ul className="space-y-1">
        {data.pendingAmount > 0 && <li>{t('pending', { amount: money(data.pendingAmount) })}</li>}
        <li>
          {data.upcomingAmount > 0
            ? t('upcoming', { amount: money(data.upcomingAmount) })
            : t('nothingMore')}
        </li>
        {data.prepaidCredit && (
          <li>
            {t('credit', {
              amount: money(data.prepaidCredit.amount),
              months: data.prepaidCredit.months,
            })}
          </li>
        )}
        {data.depositAmount > 0 && data.depositCollected && (
          <li>
            {t('deposit', { amount: money(data.depositAmount), days: data.depositReturnDays })}
          </li>
        )}
      </ul>
      <p className="font-medium">{t('checklistTitle')}</p>
      <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
        <li>{t('checkEmpty')}</li>
        <li>{t('checkClean')}</li>
        <li>{t('checkLock')}</li>
      </ul>
    </div>
  );
}
