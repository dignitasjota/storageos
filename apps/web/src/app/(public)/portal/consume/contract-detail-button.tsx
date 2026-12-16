'use client';

import { Info, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { toast } from 'sonner';

import { intlLocaleForPortal } from '../i18n/messages';
import { usePortalLocale } from '../i18n/provider';

import type {
  PortalContractDetailDto,
  PortalContractDto,
  PortalInvoiceDto,
  PortalSessionDto,
} from '@storageos/shared';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ApiError } from '@/lib/auth/api';
import { portalApiFetch } from '@/lib/portal/portal-fetch';

/** Ficha del contrato: condiciones, cuotas que ha tenido, sus facturas y renovar. */
export function ContractDetailButton({
  session,
  contract,
  invoices,
  onNavigate,
}: {
  session: PortalSessionDto;
  contract: PortalContractDto;
  invoices: PortalInvoiceDto[];
  onNavigate: (tab: string) => void;
}) {
  const t = useTranslations('portal.consume.contractDetail');
  const { locale } = usePortalLocale();
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<PortalContractDetailDto | null>(null);
  const [months, setMonths] = useState(12);
  const [busy, setBusy] = useState(false);
  const headers = { Authorization: `Bearer ${session.accessToken}` };
  const intl = intlLocaleForPortal(locale);
  const money = (n: number) => n.toLocaleString(intl, { style: 'currency', currency: 'EUR' });
  const date = (ymd: string) =>
    new Date(`${ymd}T12:00:00Z`).toLocaleDateString(intl, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    });
  const own = invoices.filter((i) => i.contractId === contract.id);

  async function load() {
    setOpen(true);
    try {
      setDetail(
        await portalApiFetch<PortalContractDetailDto>(
          `/portal/me/contracts/${contract.id}/detail`,
          { headers, requiresAuth: false },
        ),
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : t('error'));
      setOpen(false);
    }
  }

  async function renew() {
    setBusy(true);
    try {
      setDetail(
        await portalApiFetch<PortalContractDetailDto>(
          `/portal/me/contracts/${contract.id}/renewal-request`,
          { method: 'POST', json: { months }, headers, requiresAuth: false },
        ),
      );
      toast.success(t('renewalSent'));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : t('error'));
    } finally {
      setBusy(false);
    }
  }

  const row = (label: string, value: string) => (
    <div className="flex justify-between gap-3">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right">{value}</span>
    </div>
  );

  return (
    <>
      <Button variant="ghost" size="sm" onClick={() => void load()}>
        <Info className="mr-1 h-4 w-4" /> {t('open')}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {contract.unitCode} · {contract.facilityName}
            </DialogTitle>
            <DialogDescription>{contract.contractNumber}</DialogDescription>
          </DialogHeader>
          {!detail ? (
            <Loader2 className="mx-auto h-5 w-5 animate-spin text-muted-foreground" />
          ) : (
            <div className="space-y-4 text-sm">
              <div className="space-y-1">
                {row(t('since'), date(contract.startDate))}
                {contract.endDate && row(t('until'), date(contract.endDate))}
                {row(
                  t('monthly'),
                  money(contract.effectivePriceWithVat ?? contract.effectivePrice),
                )}
                {detail.billingIntervalMonths > 1 &&
                  row(t('billing'), t('everyMonths', { months: detail.billingIntervalMonths }))}
                {row(t('notice'), t('days', { days: detail.cancellationNoticeDays }))}
                {contract.moveOutEndOfMonth && row(t('moveOutRule'), t('endOfMonth'))}
                {contract.depositAmount > 0 && row(t('deposit'), money(contract.depositAmount))}
                {contract.insurancePlanName && row(t('insurance'), contract.insurancePlanName)}
              </div>

              {detail.priceHistory.length > 1 && (
                <div className="space-y-1">
                  <p className="font-medium">{t('priceHistory')}</p>
                  {detail.priceHistory.map((p, i) => (
                    <div key={i} className="flex justify-between gap-3">
                      <span className="text-muted-foreground">{date(p.date)}</span>
                      <span className="tabular-nums">{money(p.monthlyWithVat)}</span>
                    </div>
                  ))}
                </div>
              )}

              {own.length > 0 && (
                <div className="space-y-1">
                  <p className="font-medium">{t('invoices')}</p>
                  {own.slice(0, 6).map((i) => (
                    <div key={i.id} className="flex justify-between gap-3">
                      <span className="text-muted-foreground">
                        {i.status === 'draft' ? t('pendingInvoice') : i.invoiceNumber}
                        {i.issueDate ? ` · ${date(i.issueDate)}` : ''}
                      </span>
                      <span className="tabular-nums">{money(i.total)}</span>
                    </div>
                  ))}
                  <Button
                    variant="link"
                    size="sm"
                    className="h-auto p-0"
                    onClick={() => {
                      setOpen(false);
                      onNavigate('facturas');
                    }}
                  >
                    {t('allInvoices')}
                  </Button>
                </div>
              )}

              {detail.canRequestRenewal && (
                <div className="space-y-2 rounded-md border p-3">
                  <p className="font-medium">{t('renewTitle')}</p>
                  {detail.renewalRequested ? (
                    <p className="text-muted-foreground">{t('renewalPending')}</p>
                  ) : (
                    <>
                      <p className="text-xs text-muted-foreground">{t('renewHint')}</p>
                      <div className="flex flex-wrap items-center gap-2">
                        <select
                          value={months}
                          onChange={(e) => setMonths(Number(e.target.value))}
                          aria-label={t('renewMonths')}
                          className="h-9 rounded-md border border-input bg-background px-3 text-base sm:text-sm"
                        >
                          {[3, 6, 12, 24].map((m) => (
                            <option key={m} value={m}>
                              {t('monthsOption', { months: m })}
                            </option>
                          ))}
                        </select>
                        <Button size="sm" disabled={busy} onClick={() => void renew()}>
                          {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
                          {t('renew')}
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
