'use client';

import {
  FIRST_PAYMENT_MONTHS,
  PORTAL_BOOKING_MAX_DAYS_AHEAD,
  type AvailableUnitDto,
  type FirstPaymentMonths,
  type FirstPaymentQuoteDto,
  type PortalBookUnitResultDto,
  type PortalFacilityDto,
  type PortalSessionDto,
  type PortalUnitRequestDto,
} from '@storageos/shared';
import { Loader2, PackagePlus } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { intlLocaleForPortal } from '../i18n/messages';
import { usePortalLocale } from '../i18n/provider';

import { UnitPlanButton } from './facility-plan';
import { reportInterest } from './portal-interest';

import { firstMonthLabels } from '@/app/(public)/s/[slug]/first-month-lines';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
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
import { Textarea } from '@/components/ui/textarea';
import { ApiError } from '@/lib/auth/api';
import { portalApiFetch } from '@/lib/portal/portal-fetch';

/** Fecha del móvil (YYYY-MM-DD), con los días que se le sumen. */
function today(plus = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + plus);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate(),
  ).padStart(2, '0')}`;
}

function statusLabel(
  status: string,
  t: ReturnType<typeof useTranslations<'portal.consume.additionalUnit'>>,
): string {
  if (status === 'pending') return t('statusPending');
  if (status === 'handled') return t('statusHandled');
  if (status === 'rejected') return t('statusRejected');
  return status;
}

/** Precio con IVA incluido (`taxRate`: 21 % trastero, 0 % vivienda). */
function priceWithIva(net: number, taxRate: number): number {
  return net * (1 + taxRate / 100);
}

export function AdditionalUnitCard({
  session,
  hasUnit,
  facilities,
  bookingUrl,
}: {
  session: PortalSessionDto;
  /** Sin ningún trastero en marcha no se le puede ofrecer otro desde aquí. */
  hasUnit: boolean;
  /** Sus locales, para las fotos. */
  facilities: PortalFacilityDto[];
  /** Reserva online del negocio, para quien ya no tiene ninguno. */
  bookingUrl: string | null;
}) {
  const t = useTranslations('portal.consume.additionalUnit');
  const { locale } = usePortalLocale();
  const auth = { Authorization: `Bearer ${session.accessToken}` };
  const [units, setUnits] = useState<AvailableUnitDto[] | null>(null);
  const [requests, setRequests] = useState<PortalUnitRequestDto[]>([]);
  const [note, setNote] = useState('');
  const [genericBusy, setGenericBusy] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [startDate, setStartDate] = useState(today());
  const [minArea, setMinArea] = useState(0);
  const [sort, setSort] = useState<'area' | 'price'>('area');
  const [openGroup, setOpenGroup] = useState<string | null>(null);

  // Estado del diálogo «Contratar ahora».
  const [target, setTarget] = useState<AvailableUnitDto | null>(null);
  const [booking, setBooking] = useState(false);
  const [months, setMonths] = useState<FirstPaymentMonths>(1);
  const [couponInput, setCouponInput] = useState('');
  const [couponCode, setCouponCode] = useState<string | null>(null);
  const [quote, setQuote] = useState<FirstPaymentQuoteDto | null>(null);
  const money = (n: number) =>
    n.toLocaleString(intlLocaleForPortal(locale), { style: 'currency', currency: 'EUR' });

  // Resumen del pago del trastero elegido (meses y cupón).
  useEffect(() => {
    reportInterest(session.accessToken, 'additional_unit');
  }, [session.accessToken]);

  useEffect(() => {
    setQuote(null);
    setQuoteError(null);
    if (!target) return;
    let cancelled = false;
    portalApiFetch<FirstPaymentQuoteDto>(`/portal/me/units/${target.id}/quote`, {
      method: 'POST',
      json: { months, startDate, ...(couponCode ? { couponCode } : {}) },
      headers: auth,
      requiresAuth: false,
    })
      .then((q) => {
        if (!cancelled) setQuote(q);
      })
      .catch((err: unknown) => {
        if (!cancelled) setQuoteError(err instanceof ApiError ? err.body.message : t('quoteError'));
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target?.id, months, couponCode, startDate]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      portalApiFetch<AvailableUnitDto[]>('/portal/me/available-units', {
        headers: auth,
        requiresAuth: false,
      }),
      portalApiFetch<PortalUnitRequestDto[]>('/portal/me/unit-requests', {
        headers: auth,
        requiresAuth: false,
      }),
    ])
      .then(([u, r]) => {
        if (!cancelled) {
          setUnits(u);
          setRequests(r);
        }
      })
      .catch(() => {
        if (!cancelled) setLoadFailed(true);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.accessToken]);

  // Iguales juntos (mismo local, tipo y medidas): una fila por tamaño, no treinta.
  const all = units ?? [];
  const areas = [...new Set(all.map((u) => u.areaM2).filter((a): a is number => a != null))].sort(
    (a, b) => a - b,
  );
  const gross = (u: AvailableUnitDto) =>
    u.priceMonthly == null ? null : priceWithIva(u.priceMonthly, u.taxRate ?? 21);
  const grouped = new Map<string, AvailableUnitDto[]>();
  for (const u of all.filter((x) => (x.areaM2 ?? 0) >= minArea || x.heldUntil)) {
    const key = u.heldUntil ? u.id : `${u.facilityId}:${u.unitTypeId}:${u.areaM2}`;
    grouped.set(key, [...(grouped.get(key) ?? []), u]);
  }
  const from = (list: AvailableUnitDto[]) => Math.min(...list.map((u) => gross(u) ?? Infinity));
  const groups = [...grouped.entries()].sort(([, a], [, b]) => {
    if (!!a[0]!.heldUntil !== !!b[0]!.heldUntil) return a[0]!.heldUntil ? -1 : 1;
    return sort === 'price' ? from(a) - from(b) : (a[0]!.areaM2 ?? 0) - (b[0]!.areaM2 ?? 0);
  });
  const number = (n: number) =>
    n.toLocaleString(intlLocaleForPortal(locale), {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

  async function confirmBooking() {
    if (!target) return;
    setBooking(true);
    try {
      const res = await portalApiFetch<PortalBookUnitResultDto>('/portal/me/contracts', {
        method: 'POST',
        json: {
          unitId: target.id,
          months,
          startDate,
          ...(couponCode && quote?.coupon?.valid ? { couponCode } : {}),
        },
        headers: auth,
        requiresAuth: false,
      });
      // Lee el contrato, lo firma y paga en la misma página que la reserva online.
      window.location.href = `/sign/${res.signingToken}`;
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : t('bookError'));
      setBooking(false);
    }
  }

  async function requestGeneric() {
    setGenericBusy(true);
    try {
      const created = await portalApiFetch<PortalUnitRequestDto>('/portal/me/unit-requests', {
        method: 'POST',
        json: { note: note.trim() },
        headers: auth,
        requiresAuth: false,
      });
      setRequests((prev) => [created, ...prev]);
      setNote('');
      toast.success(t('requestSuccess'));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : t('requestError'));
    } finally {
      setGenericBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <PackagePlus className="size-4" /> {t('title')}
        </CardTitle>
        <CardDescription>{t('subtitle')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {loadFailed ? (
          <p className="text-sm text-destructive">{t('loadError')}</p>
        ) : units === null ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : units.length === 0 ? (
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">
              {hasUnit ? t('noUnits') : t('noContract')}
            </p>
            {!hasUnit && bookingUrl && (
              <Button asChild size="sm">
                <a href={bookingUrl}>{t('bookOnline')}</a>
              </Button>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            {all.length > 3 && (
              <div className="flex flex-wrap gap-2">
                <select
                  aria-label={t('filterSize')}
                  className="h-9 rounded-md border border-input bg-background px-2 text-base sm:text-sm"
                  value={minArea}
                  onChange={(e) => setMinArea(Number(e.target.value))}
                >
                  <option value={0}>{t('anySize')}</option>
                  {areas.map((a) => (
                    <option key={a} value={a}>
                      {t('fromSize', { area: a.toLocaleString(intlLocaleForPortal(locale)) })}
                    </option>
                  ))}
                </select>
                <select
                  aria-label={t('sortBy')}
                  className="h-9 rounded-md border border-input bg-background px-2 text-base sm:text-sm"
                  value={sort}
                  onChange={(e) => setSort(e.target.value as 'area' | 'price')}
                >
                  <option value="area">{t('sortArea')}</option>
                  <option value="price">{t('sortPrice')}</option>
                </select>
              </div>
            )}
            {facilities.some((f) => (f.imageUrls ?? []).length > 0) && (
              <div className="-mx-1 flex snap-x gap-2 overflow-x-auto px-1 pb-1">
                {facilities.flatMap((f) =>
                  (f.imageUrls ?? []).map((url) => (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      key={url}
                      src={url}
                      alt={f.name}
                      className="h-28 w-44 shrink-0 snap-start rounded-md object-cover"
                    />
                  )),
                )}
              </div>
            )}
            {groups.map(([key, list]) => {
              const first = list[0]!;
              const single = list.length === 1;
              const open = single || openGroup === key;
              return (
                <div key={key} className="space-y-2 rounded-md border p-3 text-sm">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <div className="font-medium">
                        {first.unitTypeName ?? first.code}
                        {first.areaM2
                          ? t('areaSuffix', {
                              area: first.areaM2.toLocaleString(intlLocaleForPortal(locale)),
                            })
                          : ''}
                      </div>
                      <div className="text-xs text-muted-foreground">
                        {first.facilityName}
                        {Number.isFinite(from(list))
                          ? ` · ${t('fromPrice', { price: number(from(list)) })}`
                          : ''}
                        {single ? '' : ` · ${t('remaining', { count: list.length })}`}
                      </div>
                    </div>
                    {!single && (
                      <Button
                        size="sm"
                        variant="outline"
                        aria-expanded={open}
                        onClick={() => setOpenGroup(open ? null : key)}
                      >
                        {open ? t('hideUnits') : t('showUnits')}
                      </Button>
                    )}
                  </div>
                  {open && (
                    <div className="space-y-2">
                      {list.map((u) => (
                        <div key={u.id} className="space-y-1 border-t pt-2">
                          <div className="flex items-center justify-between gap-3">
                            <div>
                              <div className="font-medium">{u.code}</div>
                              <div className="text-xs text-muted-foreground">
                                {gross(u) != null
                                  ? t('priceSuffix', { price: number(gross(u)!) }).replace(
                                      /^ · /,
                                      '',
                                    )
                                  : ''}
                              </div>
                              {u.heldUntil && (
                                <div className="text-xs font-medium text-amber-700 dark:text-amber-400">
                                  {t('held', {
                                    date: new Date(u.heldUntil).toLocaleString(
                                      intlLocaleForPortal(locale),
                                      {
                                        day: 'numeric',
                                        month: 'long',
                                        hour: '2-digit',
                                        minute: '2-digit',
                                      },
                                    ),
                                  })}
                                </div>
                              )}
                              {u.offer && (
                                <div className="text-xs font-medium text-emerald-700 dark:text-emerald-400">
                                  {t('offer', { months: u.offer.freeMonths })}
                                </div>
                              )}
                            </div>
                            <Button
                              size="sm"
                              onClick={() => {
                                // El cupón, los meses y la fecha eran del anterior.
                                setCouponCode(null);
                                setCouponInput('');
                                setMonths(1);
                                setStartDate(today());
                                setTarget(u);
                              }}
                            >
                              {t('bookNow')}
                            </Button>
                          </div>
                          <UnitPlanButton session={session} unitId={u.id} />
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        <div className="space-y-2 border-t pt-3">
          <p className="text-sm font-medium">{t('noMatchTitle')}</p>
          <Textarea
            placeholder={t('notePlaceholder')}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={2}
          />
          <Button
            variant="outline"
            size="sm"
            disabled={genericBusy || note.trim().length < 5}
            onClick={requestGeneric}
          >
            {t('sendRequest')}
          </Button>
        </div>

        {requests.length > 0 && (
          <div className="space-y-1 border-t pt-3">
            <p className="text-sm font-medium">{t('yourRequests')}</p>
            {requests.map((r) => (
              <div key={r.id} className="flex items-center justify-between gap-2 text-xs">
                <span className="text-muted-foreground">
                  {r.unitCode ?? r.unitTypeName ?? r.note?.slice(0, 40) ?? t('fallbackRequest')}
                  {r.resolutionNote ? ` — ${r.resolutionNote}` : ''}
                </span>
                <Badge variant={r.status === 'pending' ? 'secondary' : 'outline'}>
                  {statusLabel(r.status, t)}
                </Badge>
              </div>
            ))}
          </div>
        )}
      </CardContent>

      <Dialog open={target !== null} onOpenChange={(o) => !o && setTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('dialogTitle', { code: target?.code ?? '' })}</DialogTitle>
            <DialogDescription>
              {target?.facilityName}
              {target?.priceMonthly != null
                ? t('priceSuffix', {
                    price: priceWithIva(target.priceMonthly, target.taxRate ?? 21).toLocaleString(
                      intlLocaleForPortal(locale),
                      { minimumFractionDigits: 2, maximumFractionDigits: 2 },
                    ),
                  })
                : ''}
              {t('bookingGenerates')}
              {target?.offer && (
                <span className="mt-1 block font-medium text-emerald-700 dark:text-emerald-400">
                  {t('offer', { months: target.offer.freeMonths })}
                  {'. '}
                  {t(months > 1 || quote?.preOpening ? 'offerNoteLater' : 'offerNote', {
                    months: target.offer.freeMonths,
                  })}
                </span>
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {quote?.preOpening && (
              <p className="rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
                {t('preOpeningNotice')}
              </p>
            )}
            {!quote?.preOpening && (
              <div className="space-y-1">
                <Label htmlFor="extra-unit-start">{t('startLabel')}</Label>
                <Input
                  id="extra-unit-start"
                  type="date"
                  min={today()}
                  max={today(PORTAL_BOOKING_MAX_DAYS_AHEAD)}
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value || today())}
                />
              </div>
            )}
            {!quote?.preOpening && (
              <div className="space-y-1">
                <Label htmlFor="extra-unit-months">{t('monthsLabel')}</Label>
                <select
                  id="extra-unit-months"
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-base sm:text-sm"
                  value={months}
                  onChange={(e) => setMonths(Number(e.target.value) as FirstPaymentMonths)}
                >
                  {FIRST_PAYMENT_MONTHS.map((m) => (
                    <option key={m} value={m}>
                      {t('monthsOption', { count: m })}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {!target?.offer && (
              <div className="space-y-1">
                <Label htmlFor="extra-unit-coupon">{t('couponLabel')}</Label>
                <div className="flex gap-2">
                  <Input
                    id="extra-unit-coupon"
                    value={couponInput}
                    disabled={!!couponCode}
                    onChange={(e) => setCouponInput(e.target.value.toUpperCase())}
                  />
                  {couponCode ? (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        setCouponCode(null);
                        setCouponInput('');
                      }}
                    >
                      {t('couponRemove')}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={!couponInput.trim()}
                      onClick={() => setCouponCode(couponInput.trim().toUpperCase())}
                    >
                      {t('couponApply')}
                    </Button>
                  )}
                </div>
                {couponCode && quote?.coupon && (
                  <p
                    className={`text-xs ${quote.coupon.valid ? 'text-green-600' : 'text-destructive'}`}
                  >
                    {quote.coupon.valid
                      ? t('couponApplied', { code: quote.coupon.code })
                      : quote.coupon.message}
                  </p>
                )}
              </div>
            )}
            {!quote && !quoteError && (
              <Loader2 className="size-5 animate-spin text-muted-foreground" />
            )}
            {quoteError && <p className="text-sm text-destructive">{quoteError}</p>}
            {quote && (
              <div className="space-y-1 rounded-md border bg-muted/30 p-3 text-sm">
                {(() => {
                  const fm = quote.firstMonth;
                  if (quote.preOpening) {
                    return (
                      <div className="flex justify-between gap-3">
                        <span className="text-muted-foreground">{t('summaryPreOpeningRent')}</span>
                        <span className="tabular-nums">{money(quote.rentSubtotal)}</span>
                      </div>
                    );
                  }
                  if (!fm) {
                    return (
                      <div className="flex justify-between gap-3">
                        <span className="text-muted-foreground">
                          {t('summaryRent', { count: quote.months })}
                        </span>
                        <span className="tabular-nums">{money(quote.rentSubtotal)}</span>
                      </div>
                    );
                  }
                  const labels = firstMonthLabels(fm, intlLocaleForPortal(locale));
                  const free = (label: string) =>
                    fm.freeMonth ? `${label} (${t('summaryFree')})` : label;
                  return (
                    <>
                      <div className="flex justify-between gap-3">
                        <span className="text-muted-foreground">
                          {fm.days === fm.daysInMonth
                            ? free(t('summaryRent', { count: 1 }))
                            : t('summaryDays', {
                                from: labels.from,
                                to: labels.to,
                                count: fm.days,
                              })}
                        </span>
                        <span className="tabular-nums">{money(fm.firstMonthRent)}</span>
                      </div>
                      {fm.includesNextMonth && (
                        <div className="flex justify-between gap-3">
                          <span className="text-muted-foreground">
                            {free(t('summaryMonth', { month: labels.nextMonth }))}
                          </span>
                          <span className="tabular-nums">{money(fm.nextMonthRent)}</span>
                        </div>
                      )}
                    </>
                  );
                })()}
                {quote.discountAmount > 0 && (
                  <div className="flex justify-between gap-3">
                    <span className="text-muted-foreground">{t('summaryDiscount')}</span>
                    <span className="tabular-nums">−{money(quote.discountAmount)}</span>
                  </div>
                )}
                {quote.vatRate > 0 && (
                  <div className="flex justify-between gap-3">
                    <span className="text-muted-foreground">
                      {t('summaryVat')} ({quote.vatRate} %)
                    </span>
                    <span className="tabular-nums">
                      {money(quote.rentTotalWithVat - quote.rentTotal)}
                    </span>
                  </div>
                )}
                {quote.deposit > 0 && (
                  <div className="flex justify-between gap-3">
                    <span className="text-muted-foreground">{t('summaryDeposit')}</span>
                    <span className="tabular-nums">{money(quote.deposit)}</span>
                  </div>
                )}
                <div className="flex justify-between gap-3 border-t pt-1 font-medium">
                  <span>{t('summaryTotal')}</span>
                  <span className="tabular-nums">{money(quote.totalToPay)}</span>
                </div>
                <p className="text-xs text-muted-foreground">
                  {quote.preOpening
                    ? t('summaryPreOpeningNote')
                    : quote.firstMonth?.includesNextMonth
                      ? t('summaryNextMonthNote')
                      : quote.prorated && !quote.firstMonth
                        ? t('summaryProrated')
                        : t('summaryAfter')}
                </p>
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              {t('signNext')}
              {quote?.paymentHoldHours
                ? ` ${t('holdHours', { hours: quote.paymentHoldHours })}`
                : ''}
            </p>
          </div>
          <DialogFooter>
            {/* Sin ver el importe no se contrata. */}
            <Button onClick={confirmBooking} disabled={booking || !quote}>
              {booking ? <Loader2 className="mr-1 size-4 animate-spin" /> : null}
              {t('confirmButton')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
