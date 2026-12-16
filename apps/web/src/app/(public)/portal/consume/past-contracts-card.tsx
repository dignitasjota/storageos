'use client';

import { Download, History, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { intlLocaleForPortal } from '../i18n/messages';
import { usePortalLocale } from '../i18n/provider';

import { ContractTermsButton } from './contract-terms-button';

import type { PortalDownloadDto, PortalPastContractDto, PortalSessionDto } from '@storageos/shared';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ApiError } from '@/lib/auth/api';
import { openLater } from '@/lib/open-url';
import { portalApiFetch } from '@/lib/portal/portal-fetch';

/** Contratos ya terminados: su documento y qué pasó con la fianza. */
export function PastContractsCard({ session }: { session: PortalSessionDto }) {
  const t = useTranslations('portal.consume.pastContracts');
  const { locale } = usePortalLocale();
  const [items, setItems] = useState<PortalPastContractDto[]>([]);
  const [downloading, setDownloading] = useState<string | null>(null);
  const headers = { Authorization: `Bearer ${session.accessToken}` };

  useEffect(() => {
    let alive = true;
    portalApiFetch<PortalPastContractDto[]>('/portal/me/contracts/past', {
      headers,
      requiresAuth: false,
    })
      .then((rows) => {
        if (alive) setItems(rows);
      })
      .catch(() => {
        /* solo de consulta */
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.accessToken]);

  if (items.length === 0) return null;
  const intl = intlLocaleForPortal(locale);
  const date = (ymd: string) =>
    new Date(`${ymd}T12:00:00Z`).toLocaleDateString(intl, {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    });
  const money = (n: number) => n.toLocaleString(intl, { style: 'currency', currency: 'EUR' });

  function deposit(c: PortalPastContractDto): string | null {
    if (c.depositAmount <= 0 || !c.depositCollected) return null;
    if (c.depositReturnedAmount === null) {
      return t('depositPending', { amount: money(c.depositAmount) });
    }
    return t('depositSettled', {
      amount: money(c.depositAmount),
      returned: money(c.depositReturnedAmount),
    });
  }

  async function download(id: string) {
    setDownloading(id);
    try {
      await openLater(async () => {
        const res = await portalApiFetch<PortalDownloadDto>(
          `/portal/me/contracts/${id}/signed-pdf`,
          {
            headers,
            requiresAuth: false,
          },
        );
        return res.url;
      });
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : t('error'));
    } finally {
      setDownloading(null);
    }
  }

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <History className="h-4 w-4 text-muted-foreground" /> {t('title')}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-2">
        {items.map((c) => (
          <div key={c.id} className="space-y-1 rounded-md border p-3 text-sm">
            <p className="font-medium">
              {c.unitCode} · {c.facilityName}
            </p>
            <p className="text-xs text-muted-foreground">
              {c.contractNumber} · {date(c.startDate)}
              {c.endDate ? ` – ${date(c.endDate)}` : ''}
              {c.status === 'cancelled' ? ` · ${t('cancelled')}` : ''}
            </p>
            {deposit(c) && <p className="text-xs text-muted-foreground">{deposit(c)}</p>}
            {c.depositSettledOn && (
              <p className="text-xs text-muted-foreground">
                {t('settledOn', { date: date(c.depositSettledOn) })}
                {c.depositRetentionReason ? ` · ${c.depositRetentionReason}` : ''}
              </p>
            )}
            <div className="flex flex-wrap gap-1">
              <ContractTermsButton session={session} contractId={c.id} />
              {c.hasSignedPdf && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={downloading !== null}
                  onClick={() => void download(c.id)}
                >
                  {downloading === c.id ? (
                    <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                  ) : (
                    <Download className="mr-1 h-4 w-4" />
                  )}
                  {t('download')}
                </Button>
              )}
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
