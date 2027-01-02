'use client';

import { AlertCircle, ChevronDown, ChevronRight, Download, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useMemo, useState, useEffect, useRef } from 'react';
import { toast } from 'sonner';

import { intlLocaleForPortal, type PortalLocale } from '../i18n/messages';
import { usePortalLocale } from '../i18n/provider';

import type { PortalInvoiceDto } from '@storageos/shared';

import { DemoCardPayment } from '@/components/payments/demo-card-payment';
import { OfflinePaymentChoice } from '@/components/payments/offline-payment-choice';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { ApiError } from '@/lib/auth/api';
import { fetchPortalRedsysRedirect, submitRedsysForm } from '@/lib/payments/redsys';
import { rememberPaying } from '@/lib/portal/paying';
import { portalApiFetch } from '@/lib/portal/portal-fetch';

type InvoicesT = ReturnType<typeof useTranslations<'portal.consume.invoices'>>;

function eur(n: number, locale: PortalLocale): string {
  return n.toLocaleString(intlLocaleForPortal(locale), { style: 'currency', currency: 'EUR' });
}

function fmtDate(iso: string | null, locale: PortalLocale): string {
  if (!iso) return '—';
  return new Date(`${iso}T12:00:00`).toLocaleDateString(intlLocaleForPortal(locale), {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

/** Mes (o meses) que cubre la factura: «octubre de 2026», «oct. 2026 – mar. 2027». */
function periodLabel(i: PortalInvoiceDto, locale: PortalLocale): string | null {
  if (!i.periodStart) return null;
  const loc = intlLocaleForPortal(locale);
  const start = new Date(`${i.periodStart}T12:00:00`);
  const end = i.periodEnd ? new Date(`${i.periodEnd}T12:00:00`) : start;
  const sameMonth =
    start.getFullYear() === end.getFullYear() && start.getMonth() === end.getMonth();
  if (sameMonth) return start.toLocaleDateString(loc, { month: 'long', year: 'numeric' });
  const short = { month: 'short', year: 'numeric' } as const;
  return `${start.toLocaleDateString(loc, short)} – ${end.toLocaleDateString(loc, short)}`;
}

function statusLabel(status: string, t: InvoicesT): string {
  const map: Record<string, string> = {
    draft: t('statusDraft'),
    issued: t('statusIssued'),
    paid: t('statusPaid'),
    overdue: t('statusOverdue'),
    cancelled: t('statusCancelled'),
    refunded: t('statusRefunded'),
    partially_refunded: t('statusPartiallyRefunded'),
    rectified: t('statusRectified'),
  };
  return map[status] ?? status;
}

/** Qué es la factura, en una línea. */
function concept(i: PortalInvoiceDto, t: InvoicesT, locale: PortalLocale): string {
  if (i.kind === 'deposit_receipt') return t('conceptDeposit');
  if (i.kind === 'legacy_balance') {
    return t('conceptLegacy', { number: i.legacyNumber ?? i.invoiceNumber });
  }
  if (i.lateFeeForNumber) return t('conceptLateFee', { number: i.lateFeeForNumber });
  if (i.creditForNumber) return t('conceptCredit', { number: i.creditForNumber });
  const period = periodLabel(i, locale);
  if (period) {
    return i.unitCode
      ? t('conceptRentUnit', { unit: i.unitCode, period })
      : t('conceptRent', { period });
  }
  return i.lines[0]?.description ?? t('conceptOther');
}

/**
 * Facturas del inquilino agrupadas por año: qué es cada una (trastero y
 * periodo), su desglose, por qué falló el último cobro y cómo pagarla.
 */
export function InvoicesList({
  invoices,
  accessToken,
  canChargeAutomatically,
  redsysEnabled,
  hasSavedRedsysCard,
  bizumEnabled,
  saveCard,
  payingId,
  offlineOptions,
  demoCard,
  onDemoPaid,
  onPay,
  onPayAll,
  onDownload,
  onTermsAccepted,
}: {
  invoices: PortalInvoiceDto[];
  accessToken: string;
  canChargeAutomatically: boolean;
  redsysEnabled: boolean;
  /** Ya hay una tarjeta guardada en el banco: el otro botón es «con otra tarjeta». */
  hasSavedRedsysCard: boolean;
  bizumEnabled: boolean;
  saveCard: boolean;
  payingId: string | null;
  /** Transferencia, en el local o domiciliación (las que active el negocio). */
  offlineOptions: { bankTransfer: boolean; payAtFacility: boolean; sepaDebit: boolean };
  /** Cuenta de demostración: pago con tarjeta simulado (no cobra nada). */
  demoCard: boolean;
  onDemoPaid: () => void;
  onPay: (i: PortalInvoiceDto, opts?: { installment?: boolean }) => void;
  onPayAll: (list: PortalInvoiceDto[]) => void;
  onDownload: (id: string) => void;
  /** Tras aceptar las condiciones generales: recargar las facturas. */
  onTermsAccepted: () => void;
}) {
  const t = useTranslations('portal.consume.invoices');
  const { locale } = usePortalLocale();
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [offlineOpen, setOfflineOpen] = useState<string | null>(null);
  // Facturas pendientes que NO se quieren pagar ahora (por defecto, todas).
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  const [year, setYear] = useState('');
  const [unit, setUnit] = useState('');
  const [query, setQuery] = useState('');
  const hasOffline =
    offlineOptions.bankTransfer || offlineOptions.payAtFacility || offlineOptions.sepaDebit;

  const open_ = (i: PortalInvoiceDto) =>
    i.amountPending > 0 && !i.paymentInProgress && !i.paidWithInvoiceId;
  // Primer pago de un contrato sin las condiciones generales aceptadas: se
  // pagan después de marcar la casilla.
  const needsTerms = (i: PortalInvoiceDto) => open_(i) && !!i.generalTerms;
  const payable = (i: PortalInvoiceDto) => open_(i) && !i.generalTerms;
  const termsGates = [
    ...new Map(
      invoices.filter(needsTerms).map((i) => [i.generalTerms!.contractId, i.generalTerms!]),
    ).values(),
  ];
  const allPayable = invoices.filter(payable);
  // La fianza que va con su factura sigue a la factura.
  const toPay = allPayable.filter(
    (i) => !skipped.has(i.id) && !(i.paidWithInvoiceId && skipped.has(i.paidWithInvoiceId)),
  );
  const selectable = allPayable.filter((i) => !i.paidWithInvoiceId);
  const totalToPay = toPay.reduce((s, i) => s + i.amountPending + i.bundledReceiptPending, 0);

  // Pendientes primero; el resto agrupado por año de emisión (más reciente arriba).
  const groups = useMemo(() => {
    const byYear = new Map<string, PortalInvoiceDto[]>();
    const q = query.trim().toLowerCase();
    for (const i of invoices) {
      if (year && !(i.issueDate ?? '').startsWith(year)) continue;
      if (unit && i.unitCode !== unit) continue;
      if (
        q &&
        ![i.invoiceNumber, ...i.lines.map((l) => l.description)].some((s) =>
          s.toLowerCase().includes(q),
        )
      ) {
        continue;
      }
      // Pendiente (con o sin la casilla de las condiciones) o con un cobro en curso.
      if ((i.amountPending > 0 && !i.paidWithInvoiceId) || i.paymentInProgress) continue;
      // La fianza que se paga con su factura va dentro de ella, no como otra fila.
      if (i.paidWithInvoiceId) continue;
      const y = (i.issueDate ?? '').slice(0, 4) || '—';
      byYear.set(y, [...(byYear.get(y) ?? []), i]);
    }
    return [...byYear.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  }, [invoices, year, unit, query]);
  const settled = invoices.filter((i) => i.amountPending === 0 && !i.paymentInProgress);
  const years = [...new Set(settled.map((i) => (i.issueDate ?? '').slice(0, 4)).filter(Boolean))]
    .sort()
    .reverse();
  const units = [...new Set(settled.map((i) => i.unitCode).filter((u): u is string => !!u))].sort();
  const pendingList = invoices.filter((i) => payable(i) || needsTerms(i) || i.paymentInProgress);

  const redirecting = useRef(false);
  useEffect(() => {
    const onShow = () => {
      redirecting.current = false;
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);

  async function redsys(
    i: PortalInvoiceDto,
    method: 'card' | 'bizum' | undefined,
    extra: PortalInvoiceDto[] = [],
    installment = false,
  ) {
    if (redirecting.current) return;
    redirecting.current = true;
    try {
      rememberPaying(
        [i.id, ...extra.map((x) => x.id)],
        installment ? { [i.id]: i.amountPending } : {},
      );
      submitRedsysForm(
        await fetchPortalRedsysRedirect(
          accessToken,
          i.id,
          method,
          method !== 'bizum' && saveCard,
          extra.map((x) => x.id),
          installment,
          locale,
        ),
      );
    } catch (err) {
      redirecting.current = false;
      toast.error(
        err instanceof ApiError
          ? err.body.message
          : method === 'bizum'
            ? t('bizumUnavailable')
            : t('redsysUnavailable'),
      );
    }
  }

  function row(i: PortalInvoiceDto) {
    const expanded = !!open[i.id];
    return (
      <li key={i.id} className="space-y-2 px-3 py-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-2">
            {payable(i) && !i.paidWithInvoiceId && selectable.length > 1 && (
              <Checkbox
                className="mt-0.5"
                checked={!skipped.has(i.id)}
                onCheckedChange={(v) =>
                  setSkipped((prev) => {
                    const next = new Set(prev);
                    if (v === true) next.delete(i.id);
                    else next.add(i.id);
                    return next;
                  })
                }
                aria-label={t('selectToPay', { concept: concept(i, t, locale) })}
              />
            )}
            <button
              type="button"
              className="flex min-w-0 items-start gap-1.5 text-left"
              onClick={() => setOpen((o) => ({ ...o, [i.id]: !expanded }))}
              aria-expanded={expanded}
            >
              {expanded ? (
                <ChevronDown className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              ) : (
                <ChevronRight className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              )}
              <span className="min-w-0">
                <span className="block text-sm font-medium first-letter:uppercase">
                  {concept(i, t, locale)}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {i.status === 'draft' ? (
                    // Primer pago de una reserva: aún sin número de factura.
                    t('awaitingIssue')
                  ) : (
                    <>
                      {i.invoiceNumber} ·{' '}
                      {i.dueDate
                        ? t('issuedDue', {
                            issueDate: fmtDate(i.issueDate, locale),
                            dueDate: fmtDate(i.dueDate, locale),
                          })
                        : t('issuedOnly', { issueDate: fmtDate(i.issueDate, locale) })}
                    </>
                  )}
                </span>
              </span>
            </button>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <span className="text-sm font-medium tabular-nums">{eur(i.total, locale)}</span>
            <Badge
              variant={
                i.status === 'paid'
                  ? 'default'
                  : i.status === 'overdue'
                    ? 'destructive'
                    : 'secondary'
              }
            >
              {i.creditForNumber ? t('statusCredit') : statusLabel(i.status, t)}
            </Badge>
            {i.paymentInProgress && (
              <Badge variant="outline" className="gap-1">
                <Loader2 className="h-3 w-3 animate-spin" /> {t('paymentInProgress')}
              </Badge>
            )}
          </div>
        </div>

        {expanded && (
          <ul className="ml-6 space-y-0.5 rounded-md bg-muted/40 px-3 py-2 text-xs">
            {i.lines.map((l, idx) => (
              <li key={idx} className="flex justify-between gap-3">
                <span className="text-muted-foreground">{l.description}</span>
                <span className="tabular-nums">{eur(l.total, locale)}</span>
              </li>
            ))}
            {i.withholdingAmount > 0 && (
              <li className="flex justify-between gap-3 border-t pt-1">
                <span className="text-muted-foreground">{t('withholding')}</span>
                <span className="tabular-nums">−{eur(i.withholdingAmount, locale)}</span>
              </li>
            )}
            {i.amountPaid > 0 && i.amountPending > 0 && (
              <li className="flex justify-between gap-3 border-t pt-1">
                <span className="text-muted-foreground">{t('alreadyPaid')}</span>
                <span className="tabular-nums">−{eur(i.amountPaid, locale)}</span>
              </li>
            )}
          </ul>
        )}

        {i.kind === 'deposit_receipt' && i.paidWithInvoiceId && (
          <p className="ml-6 text-xs text-muted-foreground">
            {t('paidWithInvoice', {
              number: invoices.find((x) => x.id === i.paidWithInvoiceId)?.invoiceNumber ?? '',
            })}
          </p>
        )}
        {i.bundledReceiptPending > 0 && i.amountPending > 0 && (
          <p className="ml-6 text-xs text-muted-foreground">
            {t('includesDeposit', {
              rent: eur(i.amountPending, locale),
              deposit: eur(i.bundledReceiptPending, locale),
              total: eur(i.amountPending + i.bundledReceiptPending, locale),
            })}
          </p>
        )}
        {i.planInstallment && payable(i) && (
          <div className="ml-6 space-y-2 rounded-md border border-sky-200 bg-sky-50 p-2 text-xs text-sky-900 dark:border-sky-900 dark:bg-sky-950/40 dark:text-sky-100">
            <p>
              {t(i.planInstallment.late ? 'planInstallmentLate' : 'planInstallment', {
                amount: eur(i.planInstallment.amount, locale),
                date: fmtDate(i.planInstallment.dueDate, locale),
              })}
            </p>
            <div className="flex flex-wrap gap-2">
              {canChargeAutomatically && (
                <Button
                  size="sm"
                  onClick={() => onPay(i, { installment: true })}
                  disabled={payingId !== null}
                >
                  {t('payInstallment', { amount: eur(i.planInstallment.amount, locale) })}
                </Button>
              )}
              {redsysEnabled && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void redsys(i, bizumEnabled ? 'card' : undefined, [], true)}
                >
                  {t('payInstallmentCard')}
                </Button>
              )}
              {bizumEnabled && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void redsys(i, 'bizum', [], true)}
                >
                  {t('payInstallmentBizum')}
                </Button>
              )}
            </div>
          </div>
        )}
        {i.lastFailure && (
          <p className="ml-6 flex items-center gap-1.5 text-xs text-red-700 dark:text-red-400">
            <AlertCircle className="size-3.5 shrink-0" />
            {i.lastFailure.code || i.lastFailure.reason
              ? t('lastFailureReason', {
                  date: fmtDate(i.lastFailure.at.slice(0, 10), locale),
                  reason: i.lastFailure.code
                    ? t(`failure.${i.lastFailure.code}`)
                    : (i.lastFailure.reason ?? ''),
                })
              : t('lastFailure', { date: fmtDate(i.lastFailure.at.slice(0, 10), locale) })}
          </p>
        )}

        {i.offlineChoice && payable(i) && (
          <div className="ml-6 space-y-0.5 rounded-md border bg-muted/40 px-3 py-2 text-xs">
            <p className="font-medium">{t(`chosen.${i.offlineChoice.method}`)}</p>
            {i.offlineChoice.transfer && (
              <>
                <p>{t('transferHolder', { holder: i.offlineChoice.transfer.holder })}</p>
                <p className="font-mono">{i.offlineChoice.transfer.iban}</p>
                <p>{t('transferConcept', { concept: i.offlineChoice.transfer.concept })}</p>
              </>
            )}
          </div>
        )}

        <div className="ml-6 flex flex-wrap gap-2">
          {payable(i) && canChargeAutomatically && (
            <Button size="sm" onClick={() => onPay(i)} disabled={payingId !== null}>
              {payingId === i.id && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              {i.lastFailure
                ? t('retry')
                : t('payAmount', {
                    amount: eur(i.amountPending + i.bundledReceiptPending, locale),
                  })}
            </Button>
          )}
          {payable(i) && demoCard && (
            <DemoCardPayment
              size="sm"
              invoiceId={i.id}
              portalToken={accessToken}
              amountLabel={eur(i.amountPending + i.bundledReceiptPending, locale)}
              locale={locale}
              onPaid={onDemoPaid}
            />
          )}
          {payable(i) && redsysEnabled && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => void redsys(i, bizumEnabled ? 'card' : undefined)}
            >
              {t(hasSavedRedsysCard ? 'payWithOtherCard' : 'payWithCard')}
            </Button>
          )}
          {payable(i) && bizumEnabled && (
            <Button size="sm" variant="outline" onClick={() => void redsys(i, 'bizum')}>
              {t('payWithBizum')}
            </Button>
          )}
          {payable(i) && hasOffline && i.kind !== 'deposit_receipt' && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => setOfflineOpen((v) => (v === i.id ? null : i.id))}
            >
              {t('otherWays')}
            </Button>
          )}
          {i.hasPdf && (
            <Button size="sm" variant="ghost" onClick={() => onDownload(i.id)}>
              <Download className="mr-1 h-4 w-4" /> {t('pdf')}
            </Button>
          )}
        </div>
        {offlineOpen === i.id && (
          <div className="ml-6">
            <OfflinePaymentChoice
              invoiceId={i.id}
              portalToken={accessToken}
              options={offlineOptions}
              locale={locale}
            />
          </div>
        )}
      </li>
    );
  }

  if (invoices.length === 0) {
    return <p className="text-sm text-muted-foreground">{t('empty')}</p>;
  }

  return (
    <div className="space-y-4">
      {pendingList.length > 0 && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-medium">{t('pendingTitle')}</p>
            {selectable.length > 1 && toPay.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {canChargeAutomatically && (
                  <Button size="sm" onClick={() => onPayAll(toPay)} disabled={payingId !== null}>
                    {t(toPay.length < allPayable.length ? 'paySelected' : 'payAll', {
                      amount: eur(totalToPay, locale),
                    })}
                  </Button>
                )}
                {(!canChargeAutomatically || hasSavedRedsysCard) && redsysEnabled && (
                  <Button
                    size="sm"
                    onClick={() =>
                      void redsys(toPay[0]!, bizumEnabled ? 'card' : undefined, toPay.slice(1))
                    }
                  >
                    {t(
                      toPay.length < allPayable.length
                        ? 'paySelectedCard'
                        : hasSavedRedsysCard
                          ? 'payAllOtherCard'
                          : 'payAllCard',
                      {
                        amount: eur(totalToPay, locale),
                      },
                    )}
                  </Button>
                )}
                {bizumEnabled && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void redsys(toPay[0]!, 'bizum', toPay.slice(1))}
                  >
                    {t(toPay.length < allPayable.length ? 'paySelectedBizum' : 'payAllBizum')}
                  </Button>
                )}
              </div>
            )}
          </div>
          {termsGates.map((g) => (
            <GeneralTermsGate
              key={g.contractId}
              terms={g}
              accessToken={accessToken}
              onAccepted={onTermsAccepted}
            />
          ))}
          <ul className="divide-y rounded-md border">{pendingList.map(row)}</ul>
        </div>
      )}
      {(years.length > 1 || units.length > 1 || settled.length > 6) && (
        <div className="flex flex-wrap gap-2">
          {years.length > 1 && (
            <select
              value={year}
              onChange={(e) => setYear(e.target.value)}
              aria-label={t('filterYear')}
              className="h-9 rounded-md border border-input bg-background px-3 text-base sm:text-sm"
            >
              <option value="">{t('allYears')}</option>
              {years.map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </select>
          )}
          {units.length > 1 && (
            <select
              value={unit}
              onChange={(e) => setUnit(e.target.value)}
              aria-label={t('filterUnit')}
              className="h-9 rounded-md border border-input bg-background px-3 text-base sm:text-sm"
            >
              <option value="">{t('allUnits')}</option>
              {units.map((u) => (
                <option key={u} value={u}>
                  {u}
                </option>
              ))}
            </select>
          )}
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('search')}
            aria-label={t('search')}
            className="h-9 min-w-0 flex-1 rounded-md border border-input bg-background px-3 text-base sm:text-sm"
          />
        </div>
      )}
      {(year || unit || query) && groups.length === 0 && (
        <p className="text-sm text-muted-foreground">{t('noResults')}</p>
      )}
      {groups.map(([year, list]) => (
        <details key={year} open={year === groups[0]?.[0]} className="group space-y-2">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-sm font-medium">
            <span className="flex items-center gap-1.5">
              <ChevronRight className="size-4 text-muted-foreground transition-transform group-open:rotate-90" />
              {year}
            </span>
            <span className="text-xs font-normal text-muted-foreground">
              {t('yearSummary', {
                count: list.length,
                total: eur(
                  list.reduce((s, i) => s + i.total, 0),
                  locale,
                ),
              })}
            </span>
          </summary>
          <ul className="divide-y rounded-md border">{list.map(row)}</ul>
        </details>
      ))}
    </div>
  );
}

/** Casilla de las condiciones generales antes del primer pago de un contrato. */
function GeneralTermsGate({
  terms,
  accessToken,
  onAccepted,
}: {
  terms: NonNullable<PortalInvoiceDto['generalTerms']>;
  accessToken: string;
  onAccepted: () => void;
}) {
  const t = useTranslations('portal.consume.invoices');
  const [checked, setChecked] = useState(false);
  const [saving, setSaving] = useState(false);

  async function accept() {
    setSaving(true);
    try {
      await portalApiFetch(`/portal/me/contracts/${terms.contractId}/general-terms`, {
        method: 'POST',
        requiresAuth: false,
        headers: { Authorization: `Bearer ${accessToken}` },
        json: { generalTermsHash: terms.hash },
      });
      toast.success(t('generalTermsAccepted'));
      onAccepted();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : t('generalTermsError'));
      if (err instanceof ApiError && err.body.code === 'general_terms_changed') onAccepted();
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-900/50 dark:bg-amber-950/30">
      <p>{t('generalTermsIntro')}</p>
      <label className="flex items-start gap-2">
        <Checkbox
          checked={checked}
          onCheckedChange={(v) => setChecked(v === true)}
          aria-label={t('generalTermsLabel')}
        />
        <span>
          {t.rich('generalTermsCheck', {
            link: (chunks) => (
              <a
                href={terms.url}
                target="_blank"
                rel="noreferrer"
                className="font-medium underline"
              >
                {chunks}
              </a>
            ),
          })}
        </span>
      </label>
      <Button size="sm" onClick={() => void accept()} disabled={!checked || saving}>
        {saving && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
        {t('generalTermsContinue')}
      </Button>
    </div>
  );
}
