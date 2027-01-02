'use client';

import {
  facilityItem,
  facilityItems,
  FIRST_PAYMENT_MONTHS,
  tenantFacilityId,
  areaM2Label,
  bookCentroFromPath,
  parseUnitSizeKey,
  roundAreaM2,
  sameAreaM2,
  trafficSourceToUtm,
  unitSizeKey,
  type FirstPaymentMonths,
} from '@storageos/shared';
import { Loader2, MailCheck } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import type {
  BookingAvailabilityDto,
  BookingResultDto,
  FirstPaymentQuoteDto,
  PublicWaitlistOptionsDto,
} from '@storageos/shared';

import { FirstPaymentSummary } from '@/app/(public)/s/[slug]/first-payment-summary';
import { FunnelSteps } from '@/app/(public)/s/[slug]/funnel-steps';
import { trackEvent } from '@/app/(public)/s/[slug]/google-analytics';
import {
  intlLocaleFor,
  legalHref,
  signHref,
  type PublicWebLocale,
} from '@/app/(public)/s/[slug]/i18n/messages';
import { grossPrice } from '@/app/(public)/s/[slug]/price-format';
import { formatPrice } from '@/app/(public)/s/[slug]/templates';
import { EmailTypoHint } from '@/components/email-typo-hint';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { tenantGa4Context } from '@/lib/analytics/ga4-context';
import { currentClickIds, currentTrafficSource, trackWebEvent, visitorId } from '@/lib/attribution';
import { ApiError, apiFetch } from '@/lib/auth/api';
import { pendingBooking, rememberBooking } from '@/lib/payments/booking-resume';

/**
 * Formulario de reserva self-service (`/book/[slug]` y `/book/[slug]/l/[locale]`).
 * El marco `TenantWebChrome` lo pone el `page.tsx` (Server Component) — este
 * componente ya no lo envuelve, solo el contenido interno del formulario.
 * `initialData`/`initialError` los precarga el servidor (`get-availability.ts`)
 * para no repetir el fetch en cliente al montar.
 */
/** Hoy en hora de España (`AAAA-MM-DD`); en UTC, entre las 00:00 y las 02:00 salía el día anterior. */
/** `2026-12-01` → «1 de diciembre de 2026» en el idioma de la web. */
function longDate(day: string, locale: PublicWebLocale): string {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString(intlLocaleFor(locale), {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function todayInSpain(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(new Date());
}

export function BookPageBody({
  slug,
  locale,
  initialData = null,
  initialError = null,
}: {
  slug: string;
  locale: PublicWebLocale;
  initialData?: BookingAvailabilityDto | null;
  initialError?: string | null;
}) {
  const t = useTranslations('publicWeb.book');
  const tFunnel = useTranslations('publicWeb.funnel');
  const [data, setData] = useState<BookingAvailabilityDto | null>(initialData);
  const [loadError, setLoadError] = useState<string | null>(initialError);
  const [facilityId, setFacilityId] = useState('');
  // Tamaño elegido: tipo + m² (un tipo puede tener trasteros de distintos m²).
  const [sizeKey, setSizeKey] = useState('');
  const { unitTypeId, areaM2 } = parseUnitSizeKey(sizeKey);
  const [startDate, setStartDate] = useState(todayInSpain());
  const [form, setForm] = useState({
    firstName: '',
    lastName: '',
    email: '',
    phone: '',
    documentNumber: '',
  });
  const [website, setWebsite] = useState(''); // honeypot
  const [referralCode, setReferralCode] = useState('');
  // El que se manda al resumen: al salir del campo o al llegar por un enlace.
  const [referralApplied, setReferralApplied] = useState('');
  const [months, setMonths] = useState<FirstPaymentMonths>(1);
  const [couponInput, setCouponInput] = useState('');
  const [couponCode, setCouponCode] = useState<string | null>(null);
  const [quote, setQuote] = useState<FirstPaymentQuoteDto | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [resumeHref, setResumeHref] = useState<string | null>(null);
  useEffect(() => {
    setResumeHref(pendingBooking(slug));
    // Al volver atrás desde la firma el navegador restaura la página tal cual.
    const onShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      setSubmitting(false);
      setResumeHref(pendingBooking(slug));
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, [slug]);
  // Email que ya era de un inquilino: el enlace de firma se le envía por correo.
  const [linkSentTo, setLinkSentTo] = useState<string | null | undefined>(undefined);
  // Origen de la visita (utm del enlace, anuncio o web de la que viene, aunque
  // entrara por la portada): se reenvía en el lead y en la reserva para que el
  // rendimiento de marketing pueda atribuir la conversión.
  const [utm, setUtm] = useState<{
    utmSource?: string;
    utmMedium?: string;
    utmCampaign?: string;
    utmContent?: string;
  }>({});

  // Enlace del aviso de la lista de espera: el trastero guardado cuenta como libre.
  const [holdToken, setHoldToken] = useState<string | null>(null);
  const [holdReady, setHoldReady] = useState(false);
  useEffect(() => {
    const hold = new URLSearchParams(window.location.search).get('hold');
    // Ya resuelto en servidor (caso normal) — no repetir el fetch en cliente.
    if ((initialData || initialError) && !hold) {
      setHoldReady(true);
      return;
    }
    if (hold) setHoldToken(hold);
    apiFetch<BookingAvailabilityDto>(
      `/public/move-in/book/${slug}/availability${hold ? `?hold=${encodeURIComponent(hold)}` : ''}`,
      { requiresAuth: false },
    )
      .then((d) => {
        setData(d);
        setHoldReady(true);
      })
      .catch((err) =>
        setLoadError(err instanceof ApiError ? err.body.message : t('notAvailableFallback')),
      );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug]);

  // Preselecciona el local/tipo que el visitante ya eligió en la calculadora,
  // la ficha de un local o el listado (evita que lo repita aquí), solo si sigue
  // siendo una elección válida. Va aparte del fetch porque normalmente los
  // datos llegan precargados del servidor (`initialData`) y el fetch no corre.
  const preselected = useRef(false);
  /** Local y tamaño con los que se llegó desde la web. */
  const preselectedKey = useRef<string | null>(null);
  useEffect(() => {
    if (!data || !holdReady || preselected.current) return;
    preselected.current = true;
    const sp = new URLSearchParams(window.location.search);
    if (sp.get('waitlist') === '1') return; // la elección va a la lista de espera
    const facility = findFacilityFromUrl(data.facilities, sp);
    if (facility) {
      setFacilityId(facility.id);
      const utid = sp.get('unitTypeId');
      const area = roundAreaM2(sp.get('areaM2'));
      // Con los m² del enlace, ese tamaño; sin ellos, el primero del tipo con plazas.
      const options = facility.unitTypes.filter((t) => t.id === utid);
      const picked =
        options.find((t) => area != null && sameAreaM2(t.areaM2, area)) ??
        options.find((t) => t.available > 0) ??
        options[0];
      if (picked) {
        preselectedKey.current = `${facility.id}|${unitSizeKey(picked)}`;
        setSizeKey(unitSizeKey(picked));
      }
    }
  }, [data, holdReady]);

  useEffect(() => {
    const sp = new URLSearchParams(window.location.search);
    // `utm_content`: la landing de promoción de la que viene (cuenta en sus resultados).
    const content = sp.get('utm_content')?.trim();
    setUtm({
      ...trafficSourceToUtm(currentTrafficSource(slug)),
      ...(content && /^[0-9a-f-]{36}$/i.test(content) ? { utmContent: content } : {}),
    });
    // Desde una landing de promoción: cupón ya aplicado y meses que pide.
    const coupon = sp.get('coupon')?.trim().toUpperCase();
    if (coupon) {
      setCouponInput(coupon);
      setCouponCode(coupon);
    }
    const m = Number(sp.get('months'));
    if (m === 3 || m === 6 || m === 12) setMonths(m);
    // Enlace de un inquilino que recomienda: su código ya puesto.
    const ref = sp.get('ref')?.trim().toUpperCase();
    if (ref && /^[A-Z0-9-]{4,20}$/.test(ref)) {
      setReferralCode(ref);
      setReferralApplied(ref);
    }
  }, [slug]);

  // Con un solo local no hace falta elegirlo: se selecciona solo.
  const onlyFacility = data?.facilities.length === 1 ? data.facilities[0]! : null;
  useEffect(() => {
    if (onlyFacility && !facilityId) setFacilityId(onlyFacility.id);
  }, [onlyFacility, facilityId]);

  const facility = data?.facilities.find((f) => f.id === facilityId);
  const selectedType = facility?.unitTypes.find((ut) => unitSizeKey(ut) === sizeKey);
  // Local por abrir: se reserva ya y el alquiler empieza el día de apertura
  // (sin meses por adelantado, cupón ni fecha de entrada).
  const preOpening = !!facility?.preOpening;

  // Resumen de lo que se paga (meses elegidos, cupón, IVA y fianza).
  useEffect(() => {
    if (!facilityId || !unitTypeId) {
      setQuote(null);
      return;
    }
    let cancelled = false;
    apiFetch<FirstPaymentQuoteDto>(`/public/move-in/book/${slug}/quote`, {
      method: 'POST',
      requiresAuth: false,
      json: {
        facilityId,
        unitTypeId,
        ...(areaM2 ? { areaM2 } : {}),
        months: preOpening ? 1 : months,
        ...(couponCode ? { couponCode } : {}),
        ...(data?.referralEnabled && referralApplied ? { referralCode: referralApplied } : {}),
        ...(holdToken ? { holdToken } : {}),
        ...(!preOpening && /^\d{4}-\d{2}-\d{2}$/.test(startDate) ? { startDate } : {}),
      },
    })
      .then((q) => {
        if (!cancelled) setQuote(q);
      })
      .catch(() => {
        if (!cancelled) setQuote(null);
      });
    return () => {
      cancelled = true;
    };
  }, [
    slug,
    facilityId,
    unitTypeId,
    areaM2,
    months,
    couponCode,
    startDate,
    preOpening,
    holdToken,
    referralApplied,
    data?.referralEnabled,
  ]);
  const couponValid = !!(couponCode && quote?.coupon?.valid);
  const couponRejected = quote?.coupon?.valid === false && quote.coupon.code === couponCode;
  const [showErrors, setShowErrors] = useState(false);
  const [leadCaptured, setLeadCaptured] = useState(false);
  const checkoutSent = useRef(false);

  // Reserva empezada: local y tamaño elegidos (una vez por combinación), para
  // el embudo de la reserva y el interés por local y tamaño.
  const startedRef = useRef(new Set<string>());
  useEffect(() => {
    if (!facilityId || !unitTypeId) return;
    const k = `${facilityId}|${sizeKey}`;
    if (startedRef.current.has(k)) return;
    startedRef.current.add(k);
    trackWebEvent(slug, 'booking_start', undefined, { facilityId, unitTypeId });
    // En Google Analytics: el tamaño con su precio y, la primera vez, la reserva
    // empezada. Si viene ya elegido de la web (`preselectedKey`), elegirlo ya se
    // contó allí. Se espera a que cargue GA4.
    const at = data?.facilities.find((f) => f.id === facilityId);
    const size = at?.unitTypes.find((ut) => unitSizeKey(ut) === sizeKey);
    if (!at || !size) return;
    const item = facilityItem(at, size);
    const facilityParam = { facility_id: tenantFacilityId(at) };
    const opts = { wait: true, items: [item] };
    if (preselectedKey.current !== k) {
      trackEvent('select_item', { item_list_id: 'booking', ...facilityParam }, opts);
    }
    trackEvent('view_item', { value: size.priceMonthly, currency: 'EUR', ...facilityParam }, opts);
    if (startedRef.current.size === 1) {
      trackEvent('reservation_started', facilityParam, { wait: true });
    }
  }, [slug, facilityId, unitTypeId, sizeKey, data]);

  // Tamaños y precios a la vista: una vez por página (espera a que cargue GA4).
  const availabilitySent = useRef(false);
  useEffect(() => {
    if (!data || availabilitySent.current) return;
    availabilitySent.current = true;
    trackEvent(
      'view_item_list',
      { item_list_id: 'booking' },
      { wait: true, items: facilityItems(data.facilities) },
    );
  }, [data]);

  /** Tamaño, meses e importe (sin IVA ni fianza) de lo que se está reservando. */
  function trackBooking(name: 'begin_checkout' | 'reservation_completed') {
    if (!facility || !selectedType) return;
    const free = quote?.freeMonths ?? 0;
    const period = preOpening ? 1 : months;
    // Prorrateado (un mes sin cupón): el importe exacto sale en la factura.
    const exact = !!quote && !quote.prorated;
    const paid = Math.max(1, period - free);
    // Por meses solo si reparte exacto: precio × cantidad debe sumar el importe.
    const cents = exact ? Math.round(quote.rentTotal * 100) : 0;
    const quantity = exact && cents % paid === 0 ? paid : 1;
    const item = facilityItem(facility, selectedType);
    trackEvent(
      name,
      {
        facility_id: tenantFacilityId(facility),
        currency: 'EUR',
        value: exact ? quote.rentTotal : selectedType.priceMonthly,
        coupon: couponValid ? couponCode : null,
        monthly_rental_price: selectedType.priceMonthly,
        rental_period_months: period,
        prepaid_months: paid,
        free_months: free,
      },
      {
        items: [exact ? { ...item, price: cents / quantity / 100, quantity } : item],
      },
    );
  }

  // Email-first: en cuanto el visitante deja un email válido, guardamos un lead
  // (best-effort, sin bloquear) para no perderlo si abandona antes de completar.
  async function captureLead() {
    if (leadCaptured || !/.+@.+\..+/.test(form.email)) return;
    setLeadCaptured(true);
    // Empieza a dar sus datos: inicio de la contratación (una vez).
    if (!checkoutSent.current && selectedType) {
      checkoutSent.current = true;
      trackBooking('begin_checkout');
    }
    try {
      await apiFetch(`/public/move-in/book/${slug}/lead`, {
        method: 'POST',
        requiresAuth: false,
        json: {
          email: form.email.trim().toLowerCase(),
          ...(form.firstName.trim() ? { firstName: form.firstName.trim() } : {}),
          ...(facilityId ? { facilityId } : {}),
          ...(unitTypeId ? { unitTypeId } : {}),
          website,
          ...utm,
          ...(currentClickIds(slug) ? { clickIds: currentClickIds(slug) } : {}),
        },
      });
    } catch {
      // best-effort: si falla, no molestamos al visitante.
      setLeadCaptured(false);
    }
  }

  async function submit() {
    setSubmitting(true);
    // Con «Aceptar todas»: el servidor manda el primer pago a su Google Analytics.
    const ga4 = tenantGa4Context(data?.tenantSlug ?? slug, data?.googleAnalyticsId);
    try {
      const res = await apiFetch<BookingResultDto>(`/public/move-in/book/${slug}`, {
        method: 'POST',
        requiresAuth: false,
        json: {
          facilityId,
          unitTypeId,
          ...(areaM2 ? { areaM2 } : {}),
          startDate: preOpening ? todayInSpain() : startDate,
          customer: form,
          ...(data?.referralEnabled && referralCode.trim()
            ? { referralCode: referralCode.trim() }
            : {}),
          months: preOpening ? 1 : months,
          // Si el resumen aún no ha llegado (o falló), el servidor lo comprueba.
          ...(couponCode && !couponRejected ? { couponCode } : {}),
          ...(holdToken ? { holdToken } : {}),
          website,
          // Enlaza la reserva con la conversación del chat de la web (si chateó).
          visitorId: visitorId(),
          ...utm,
          ...(currentClickIds(slug) ? { clickIds: currentClickIds(slug) } : {}),
          ...(ga4 ? { ga4 } : {}),
        },
      });
      // La reserva existe y el trastero queda guardado.
      trackBooking('reservation_completed');
      if (res.signingToken) {
        // Carga completa (no navegación dentro de la web): así el Google Analytics
        // de esta página no ve la dirección de la firma, que lleva el enlace secreto.
        const href = signHref(res.signingToken, locale);
        rememberBooking(slug, href);
        window.location.assign(href);
      } else {
        setLinkSentTo(res.signingLinkSentTo);
        setSubmitting(false);
      }
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : t('submitError'));
      setSubmitting(false);
    }
  }

  if (loadError) {
    return (
      <Centered>
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle>{t('notAvailableTitle')}</CardTitle>
          </CardHeader>
          <CardContent className="text-sm text-muted-foreground">{loadError}</CardContent>
        </Card>
      </Centered>
    );
  }
  if (linkSentTo !== undefined) {
    return (
      <Centered>
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <MailCheck className="size-5" /> {t('linkSentTitle')}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-sm text-muted-foreground">
            <p>
              {linkSentTo ? t('linkSentText', { email: linkSentTo }) : t('linkSentTextNoEmail')}
            </p>
            <p>{t('linkSentHold')}</p>
          </CardContent>
        </Card>
      </Centered>
    );
  }
  if (!data) {
    return (
      <Centered>
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </Centered>
    );
  }

  // Todos los datos son obligatorios (salvo el código de referido): se avisa
  // de los que faltan al intentar reservar, junto a cada campo.
  const errors: Partial<Record<BookingField, string>> = {};
  if (!facilityId) errors.facility = t('errorRequired');
  if (!unitTypeId) errors.unitType = t('errorRequired');
  if (!startDate) errors.startDate = t('errorRequired');
  if (!form.firstName.trim()) errors.firstName = t('errorRequired');
  if (!form.lastName.trim()) errors.lastName = t('errorRequired');
  if (!form.email.trim()) errors.email = t('errorRequired');
  else if (!EMAIL_RE.test(form.email.trim())) errors.email = t('errorEmail');
  if (!form.phone.trim()) errors.phone = t('errorRequired');
  else if (!PHONE_RE.test(form.phone.trim())) errors.phone = t('errorPhone');
  if (!form.documentNumber.trim()) errors.documentNumber = t('errorRequired');
  else if (form.documentNumber.trim().length < 5) errors.documentNumber = t('errorDocument');
  const err = (field: BookingField) => (showErrors ? errors[field] : undefined);

  function onSubmitClick() {
    const first = BOOKING_FIELDS.find((f) => errors[f]);
    if (first) {
      setShowErrors(true);
      toast.error(t('errorFix'));
      document.getElementById(BOOKING_FIELD_IDS[first])?.focus();
      return;
    }
    void submit();
  }

  const brand = data.brandColor ?? '#2563EB';

  return (
    <div className="mx-auto w-full max-w-lg space-y-4 px-4 py-10">
      <FunnelSteps
        current={1}
        total={2}
        label={tFunnel('stepDetails')}
        stepOfLabel={tFunnel('stepOf', { current: 1, total: 2 })}
      />
      <Card className="w-full">
        <CardHeader>
          <CardTitle>
            <h1>{t('title', { tenantName: data.tenantName })}</h1>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {data.facilities.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('noAvailability')}</p>
          ) : (
            <>
              <p className="text-xs text-muted-foreground">{t('requiredNote')}</p>
              {onlyFacility ? (
                <p className="text-sm text-muted-foreground">
                  {t('singleFacility', { name: onlyFacility.name })}
                </p>
              ) : (
                <div className="space-y-1">
                  <Label htmlFor="book-facility">{t('facilityLabel')}</Label>
                  <select
                    id="book-facility"
                    className={selectClass(err('facility'))}
                    aria-invalid={!!err('facility')}
                    value={facilityId}
                    onChange={(e) => {
                      setFacilityId(e.target.value);
                      setSizeKey('');
                    }}
                  >
                    <option value="">{t('facilityPlaceholder')}</option>
                    {data.facilities.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.name}
                      </option>
                    ))}
                  </select>
                  <FieldError message={err('facility')} />
                </div>
              )}

              {facility && (
                <div className="space-y-1">
                  <Label htmlFor="book-unit-type">{t('unitTypeLabel')}</Label>
                  <select
                    id="book-unit-type"
                    className={selectClass(err('unitType'))}
                    aria-invalid={!!err('unitType')}
                    value={sizeKey}
                    onChange={(e) => setSizeKey(e.target.value)}
                  >
                    <option value="">{t('unitTypePlaceholder')}</option>
                    {facility.unitTypes.map((ut) => (
                      <option key={unitSizeKey(ut)} value={unitSizeKey(ut)}>
                        {t('unitTypeOption', {
                          name: ut.areaM2
                            ? `${ut.name} · ${areaM2Label(ut.areaM2, intlLocaleFor(locale))}`
                            : ut.name,
                          price: formatPrice(grossPrice(ut), locale),
                          count: ut.available,
                        })}
                      </option>
                    ))}
                  </select>
                  <FieldError message={err('unitType')} />
                  {selectedType && (
                    <p className="text-sm text-muted-foreground">
                      {t('quoteLabel')}{' '}
                      <span className="font-semibold text-foreground">
                        {formatPrice(grossPrice(selectedType), locale)}
                        {t('quotePerMonth')}
                      </span>{' '}
                      {t('quoteNote')}
                    </p>
                  )}
                </div>
              )}

              {preOpening && facility && (
                <div className="rounded-md border border-sky-200 bg-sky-50 p-3 text-sm text-sky-900 dark:border-sky-900 dark:bg-sky-950/40 dark:text-sky-100">
                  <p className="font-medium">
                    {facility.openingDate
                      ? t('preOpeningTitleDate', { date: longDate(facility.openingDate, locale) })
                      : t('preOpeningTitle')}
                  </p>
                  <p className="mt-1">{t('preOpeningText')}</p>
                </div>
              )}

              <div className={preOpening ? '' : 'grid grid-cols-1 gap-3 sm:grid-cols-2'}>
                {!preOpening && (
                  <div className="space-y-1">
                    <Label htmlFor="book-months">{t('monthsLabel')}</Label>
                    <select
                      id="book-months"
                      className={selectClass()}
                      value={months}
                      onChange={(e) => setMonths(Number(e.target.value) as FirstPaymentMonths)}
                    >
                      {FIRST_PAYMENT_MONTHS.map((m) => (
                        <option key={m} value={m}>
                          {t('monthsOption', { count: m })}
                        </option>
                      ))}
                    </select>
                    <p className="text-xs text-muted-foreground">{t('monthsHint')}</p>
                  </div>
                )}
                <div className="space-y-1">
                  <Label htmlFor="book-coupon">{t('couponLabel')}</Label>
                  <div className="flex gap-2">
                    <Input
                      id="book-coupon"
                      value={couponInput}
                      onChange={(e) => setCouponInput(e.target.value.toUpperCase())}
                      placeholder={t('couponPlaceholder')}
                      disabled={!!couponCode}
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
              </div>
              {quote && <FirstPaymentSummary quote={quote} locale={locale} />}

              {!preOpening && (
                <div className="space-y-1">
                  <Label htmlFor="book-start-date">{t('startDateLabel')}</Label>
                  <Input
                    id="book-start-date"
                    type="date"
                    min={todayInSpain()}
                    value={startDate}
                    aria-invalid={!!err('startDate')}
                    className={inputErrorClass(err('startDate'))}
                    onChange={(e) => setStartDate(e.target.value)}
                  />
                  <FieldError message={err('startDate')} />
                </div>
              )}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="book-first-name">{t('firstNameLabel')}</Label>
                  <Input
                    id="book-first-name"
                    aria-invalid={!!err('firstName')}
                    className={inputErrorClass(err('firstName'))}
                    autoComplete="given-name"
                    value={form.firstName}
                    onChange={(e) => setForm({ ...form, firstName: e.target.value })}
                  />
                  <FieldError message={err('firstName')} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="book-last-name">{t('lastNameLabel')}</Label>
                  <Input
                    id="book-last-name"
                    aria-invalid={!!err('lastName')}
                    className={inputErrorClass(err('lastName'))}
                    autoComplete="family-name"
                    value={form.lastName}
                    onChange={(e) => setForm({ ...form, lastName: e.target.value })}
                  />
                  <FieldError message={err('lastName')} />
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor="book-email">{t('emailLabel')}</Label>
                <Input
                  id="book-email"
                  aria-invalid={!!err('email')}
                  className={inputErrorClass(err('email'))}
                  type="email"
                  autoComplete="email"
                  value={form.email}
                  onChange={(e) => setForm({ ...form, email: e.target.value })}
                  onBlur={() => void captureLead()}
                />
                <EmailTypoHint
                  value={form.email}
                  locale={locale}
                  onAccept={(email) => setForm({ ...form, email })}
                />
                <FieldError message={err('email')} />
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="book-phone">{t('phoneLabel')}</Label>
                  <Input
                    id="book-phone"
                    aria-invalid={!!err('phone')}
                    className={inputErrorClass(err('phone'))}
                    type="tel"
                    autoComplete="tel"
                    value={form.phone}
                    onChange={(e) => setForm({ ...form, phone: e.target.value })}
                  />
                  <FieldError message={err('phone')} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="book-document">{t('documentLabel')}</Label>
                  <Input
                    id="book-document"
                    aria-invalid={!!err('documentNumber')}
                    className={inputErrorClass(err('documentNumber'))}
                    value={form.documentNumber}
                    onChange={(e) => setForm({ ...form, documentNumber: e.target.value })}
                  />
                  <FieldError message={err('documentNumber')} />
                </div>
                {data.referralEnabled && (
                  <div className="space-y-1">
                    <Label htmlFor="book-referral">{t('referralLabel')}</Label>
                    <Input
                      id="book-referral"
                      value={referralCode}
                      onChange={(e) => setReferralCode(e.target.value.toUpperCase())}
                      onBlur={() => setReferralApplied(referralCode.trim())}
                      placeholder={t('referralPlaceholder')}
                    />
                    {quote?.referralFriend && (
                      <p className="text-xs text-green-600">{t('referralApplied')}</p>
                    )}
                  </div>
                )}
              </div>

              {/* Honeypot anti-bot: oculto para humanos. */}
              <input
                type="text"
                tabIndex={-1}
                autoComplete="off"
                value={website}
                onChange={(e) => setWebsite(e.target.value)}
                className="hidden"
                aria-hidden="true"
              />

              {resumeHref && (
                <p className="rounded-md border p-3 text-center text-sm">
                  <a href={resumeHref} className="font-medium underline">
                    {t('resumeBooking')}
                  </a>
                </p>
              )}

              <Button
                onClick={onSubmitClick}
                disabled={submitting}
                className="w-full text-white"
                style={{ backgroundColor: brand }}
              >
                {submitting && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
                {t('submit')}
              </Button>
              <p className="text-center text-xs text-muted-foreground">{t('submitNote')}</p>
              <p className="text-center text-xs text-muted-foreground">
                {t.rich('privacyNotice', {
                  link: (chunks) => (
                    <a
                      href={legalHref(slug, 'privacidad', data.customDomain)}
                      className="underline"
                    >
                      {chunks}
                    </a>
                  ),
                })}
              </p>
              <p className="text-center text-xs text-muted-foreground">
                {t.rich('termsNotice', {
                  link: (chunks) => (
                    <a
                      href={legalHref(slug, 'condiciones-contratacion', data.customDomain)}
                      className="underline"
                      target="_blank"
                      rel="noreferrer"
                    >
                      {chunks}
                    </a>
                  ),
                })}
              </p>
            </>
          )}
        </CardContent>
      </Card>

      <WaitlistSection slug={slug} />
    </div>
  );
}

/**
 * Lista de espera self-service: si no hay stock del tamaño que busca el
 * visitante (o quiere reservar sitio para un tipo concreto), se apunta y le
 * avisamos cuando se libere uno. Usa el catálogo COMPLETO (incluye agotados),
 * a diferencia del formulario de reserva de arriba (que solo muestra los libres).
 */
function WaitlistSection({ slug }: { slug: string }) {
  const t = useTranslations('publicWeb.book');
  const locale = useLocale();
  const [options, setOptions] = useState<PublicWaitlistOptionsDto | null>(null);
  const [facilityId, setFacilityId] = useState('');
  const [unitTypeId, setUnitTypeId] = useState('');
  const [form, setForm] = useState({ contactName: '', contactEmail: '', contactPhone: '' });
  const [website, setWebsite] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState(false);

  const cardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    apiFetch<PublicWaitlistOptionsDto>(`/public/waitlist/${slug}/options`, { requiresAuth: false })
      .then((res) => {
        setOptions(res);
        // Llegada desde «Avísame» de un tipo agotado (?waitlist=1): preselecciona
        // local y tipo y lleva al visitante directamente al formulario.
        const sp = new URLSearchParams(window.location.search);
        if (sp.get('waitlist') !== '1') return;
        const f = findFacilityFromUrl(res.facilities, sp);
        if (!f) return;
        setFacilityId(f.id);
        const utid = sp.get('unitTypeId');
        if (utid && f.unitTypes.some((ut) => ut.id === utid)) setUnitTypeId(utid);
        requestAnimationFrame(() =>
          cardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }),
        );
      })
      .catch(() => setOptions(null));
  }, [slug]);

  // Con un solo local no hace falta elegirlo: se selecciona solo.
  const onlyFacility = options?.facilities.length === 1 ? options.facilities[0]! : null;
  useEffect(() => {
    if (onlyFacility && !facilityId) setFacilityId(onlyFacility.id);
  }, [onlyFacility, facilityId]);

  const facility = options?.facilities.find((f) => f.id === facilityId);
  const [showErrors, setShowErrors] = useState(false);
  const errors: Partial<Record<'facility' | 'unitType' | 'name' | 'email' | 'phone', string>> = {};
  if (!facilityId) errors.facility = t('errorRequired');
  if (!unitTypeId) errors.unitType = t('errorRequired');
  if (!form.contactName.trim()) errors.name = t('errorRequired');
  if (!form.contactEmail.trim()) errors.email = t('errorRequired');
  else if (!EMAIL_RE.test(form.contactEmail.trim())) errors.email = t('errorEmail');
  if (form.contactPhone.trim() && !PHONE_RE.test(form.contactPhone.trim()))
    errors.phone = t('errorPhone');
  const err = (field: keyof typeof errors) => (showErrors ? errors[field] : undefined);

  function onJoinClick() {
    if (Object.keys(errors).length > 0) {
      setShowErrors(true);
      toast.error(t('errorFix'));
      return;
    }
    void join();
  }

  async function join() {
    setSubmitting(true);
    try {
      await apiFetch(`/public/waitlist/${slug}`, {
        method: 'POST',
        requiresAuth: false,
        json: {
          facilityId,
          unitTypeId,
          contactName: form.contactName.trim(),
          contactEmail: form.contactEmail.trim().toLowerCase(),
          ...(form.contactPhone.trim() ? { contactPhone: form.contactPhone.trim() } : {}),
          website,
          // De dónde vino y su primera página (las de Google cuentan en SEO Avanzado).
          ...trafficSourceToUtm(currentTrafficSource(slug)),
        },
      });
      setDone(true);
      toast.success(t('waitlistSuccessToast'));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : t('waitlistError'));
    } finally {
      setSubmitting(false);
    }
  }

  if (!options || options.facilities.length === 0) return null;

  return (
    <Card ref={cardRef} id="waitlist" className="w-full scroll-mt-20">
      <CardHeader>
        <CardTitle className="text-base">{t('waitlistTitle')}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {done ? (
          <p className="text-sm text-muted-foreground">{t('waitlistDone')}</p>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">{t('waitlistIntro')}</p>
            {onlyFacility ? (
              <p className="text-sm text-muted-foreground">
                {t('singleFacility', { name: onlyFacility.name })}
              </p>
            ) : (
              <div className="space-y-1">
                <Label htmlFor="waitlist-facility">{t('facilityLabel')}</Label>
                <select
                  id="waitlist-facility"
                  className={selectClass(err('facility'))}
                  aria-invalid={!!err('facility')}
                  value={facilityId}
                  onChange={(e) => {
                    setFacilityId(e.target.value);
                    setUnitTypeId('');
                  }}
                >
                  <option value="">{t('facilityPlaceholder')}</option>
                  {options.facilities.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                </select>
                <FieldError message={err('facility')} />
              </div>
            )}
            {facility && (
              <div className="space-y-1">
                <Label htmlFor="waitlist-unit-type">{t('unitTypeLabel')}</Label>
                <select
                  id="waitlist-unit-type"
                  className={selectClass(err('unitType'))}
                  aria-invalid={!!err('unitType')}
                  value={unitTypeId}
                  onChange={(e) => setUnitTypeId(e.target.value)}
                >
                  <option value="">{t('unitTypePlaceholder')}</option>
                  {facility.unitTypes.map((ut) => (
                    <option key={ut.id} value={ut.id}>
                      {ut.name} —{' '}
                      {ut.available > 0
                        ? t('waitlistAvailableNow', { count: ut.available })
                        : t('waitlistNoAvailability')}
                    </option>
                  ))}
                </select>
                <FieldError message={err('unitType')} />
              </div>
            )}
            <div className="space-y-1">
              <Label htmlFor="waitlist-first-name">{t('firstNameLabel')}</Label>
              <Input
                id="waitlist-first-name"
                aria-invalid={!!err('name')}
                className={inputErrorClass(err('name'))}
                autoComplete="given-name"
                value={form.contactName}
                onChange={(e) => setForm({ ...form, contactName: e.target.value })}
              />
              <FieldError message={err('name')} />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="waitlist-email">{t('emailLabel')}</Label>
                <Input
                  id="waitlist-email"
                  aria-invalid={!!err('email')}
                  className={inputErrorClass(err('email'))}
                  type="email"
                  autoComplete="email"
                  value={form.contactEmail}
                  onChange={(e) => setForm({ ...form, contactEmail: e.target.value })}
                />
                <EmailTypoHint
                  value={form.contactEmail}
                  locale={locale}
                  onAccept={(contactEmail) => setForm({ ...form, contactEmail })}
                />
                <FieldError message={err('email')} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="waitlist-phone">{t('waitlistPhoneOptional')}</Label>
                <Input
                  id="waitlist-phone"
                  aria-invalid={!!err('phone')}
                  className={inputErrorClass(err('phone'))}
                  type="tel"
                  autoComplete="tel"
                  value={form.contactPhone}
                  onChange={(e) => setForm({ ...form, contactPhone: e.target.value })}
                />
                <FieldError message={err('phone')} />
              </div>
            </div>
            {/* Honeypot anti-bot. */}
            <input
              type="text"
              tabIndex={-1}
              autoComplete="off"
              value={website}
              onChange={(e) => setWebsite(e.target.value)}
              className="hidden"
              aria-hidden="true"
            />
            <Button
              onClick={onJoinClick}
              disabled={submitting}
              variant="outline"
              className="w-full"
            >
              {submitting && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              {t('waitlistSubmit')}
            </Button>
          </>
        )}
      </CardContent>
    </Card>
  );
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^\+?[\d\s().-]{9,20}$/;

type BookingField =
  | 'facility'
  | 'unitType'
  | 'startDate'
  | 'firstName'
  | 'lastName'
  | 'email'
  | 'phone'
  | 'documentNumber';
/** Orden en pantalla (para llevar el foco al primer error). */
const BOOKING_FIELDS: BookingField[] = [
  'facility',
  'unitType',
  'startDate',
  'firstName',
  'lastName',
  'email',
  'phone',
  'documentNumber',
];
const BOOKING_FIELD_IDS: Record<BookingField, string> = {
  facility: 'book-facility',
  unitType: 'book-unit-type',
  startDate: 'book-start-date',
  firstName: 'book-first-name',
  lastName: 'book-last-name',
  email: 'book-email',
  phone: 'book-phone',
  documentNumber: 'book-document',
};

const selectClass = (error?: string) =>
  `h-10 w-full rounded-md border bg-background px-3 text-base sm:text-sm ${
    error ? 'border-destructive' : ''
  }`;
const inputErrorClass = (error?: string) =>
  error ? 'border-destructive focus-visible:ring-destructive' : undefined;

function FieldError({ message }: { message?: string | undefined }) {
  if (!message) return null;
  return (
    <p className="text-xs text-destructive" role="alert">
      {message}
    </p>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="flex min-h-screen items-center justify-center p-4">{children}</div>;
}

/**
 * Local elegido antes de llegar a la reserva: `?facilityId=` o, en el dominio
 * propio, el centro de la ruta (`/reservar/<centro>`, que el middleware sirve
 * con esta página sin cambiar la URL del navegador).
 */
function findFacilityFromUrl<F extends { id: string; publicSlug: string | null }>(
  facilities: F[],
  sp: URLSearchParams,
): F | undefined {
  const fid = sp.get('facilityId');
  if (fid) return facilities.find((f) => f.id === fid);
  const centro = bookCentroFromPath(window.location.pathname);
  return centro ? facilities.find((f) => f.publicSlug === centro) : undefined;
}
