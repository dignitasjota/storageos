'use client';

import {
  FEATURE_LABELS,
  addonUnitPrice,
  expandIncludedFeatures,
  sepaPlanFeatureLine,
} from '@storageos/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Check, Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import { AddonPayActions, useAddonPayReturn } from './addon-pay-actions';
import { BillingDetailsSection } from './billing-details-section';
import { CancelRequestSection } from './cancel-request-section';
import { CouponPreviewNote } from './coupon-preview-note';
import { useFiscalDataGate } from './fiscal-data-gate';
import { PlanChangeDialog } from './plan-change-dialog';
import { QuoteOffersSection } from './quote-offers-section';
import { RedsysPaySection } from './redsys-pay-section';
import { ScheduledPlanChangeNotice } from './scheduled-plan-change';
import { SepaMandateSection } from './sepa-mandate-section';

import type { SaasAddonDto, TenantSelfAddonsDto } from '@storageos/shared';

import { SalesRepCard } from '@/components/billing/sales-rep-card';
import { SepaTierStatus } from '@/components/billing/sepa-tier-status';
import { useConfirm } from '@/components/confirm-provider';
import { SectionError } from '@/components/dashboard/section-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { ApiError } from '@/lib/auth/api';
import { formatDate, formatEur } from '@/lib/format';
import {
  useCancelAddon,
  useKeepAddon,
  useApplySaasCoupon,
  useChangePlan,
  useContractAddon,
  useCreateCheckoutSession,
  useCreatePortalSession,
  useSaasInvoicePdf,
  useSaasInvoices,
  useSaasPayments,
  useSaasSubscription,
  useSelfAddonTrial,
  useSelfAddons,
  useSubscriptionPlans,
} from '@/lib/saas-billing/hooks';

/** Estado de la suscripción (valores de la base de datos). */
const STATUS_LABELS: Record<string, string> = {
  trial: 'En prueba',
  active: 'Activa',
  past_due: 'Pago pendiente',
  cancelled: 'Cancelada',
  expired: 'Caducada',
};
const statusLabel = (s: string) => STATUS_LABELS[s] ?? s;

/** Estado de un cobro de la suscripción. */
const PAYMENT_STATUS_LABELS: Record<string, string> = {
  paid: 'Pagado',
  failed: 'Fallido',
  pending: 'Pendiente',
  refunded: 'Devuelto',
  partially_refunded: 'Devuelto en parte',
  voided: 'Anulado',
};

/**
 * Pantalla de la suscripcion SaaS del propio tenant a TrasterOS.
 * Solo accesible para owner (el backend ya lo aplica con `billing:configure`).
 *
 * - Trial: muestra plan actual + CTA "Suscribirse" → Stripe Checkout.
 * - Active con stripeCustomerId: CTA "Gestionar suscripción" → Stripe portal.
 */
export default function SaasBillingPage() {
  const subscription = useSaasSubscription();
  const plans = useSubscriptionPlans();
  const checkout = useCreateCheckoutSession();
  const gate = useFiscalDataGate();
  const portal = useCreatePortalSession();
  const changePlan = useChangePlan();
  const selfAddons = useSelfAddons();
  const sepaTiers = selfAddons.data?.sepaTiers ?? null;
  const confirm = useConfirm();
  const [pendingPlanId, setPendingPlanId] = useState<string | null>(null);
  // Cambio de plan o de periodicidad sin Stripe (con su vista previa).
  const [selfChange, setSelfChange] = useState<{
    planId: string;
    billingCycle: 'monthly' | 'yearly';
  } | null>(null);
  const [cycle, setCycleState] = useState<'monthly' | 'yearly'>('monthly');
  // La periodicidad empieza en la que paga hoy, salvo que la elija él o una propuesta.
  const cycleChosen = useRef(false);
  const setCycle = (c: 'monthly' | 'yearly') => {
    cycleChosen.current = true;
    setCycleState(c);
  };
  const [coupon, setCoupon] = useState('');
  const [offeredPlanId, setOfferedPlanId] = useState<string | null>(null);
  const [offerId, setOfferId] = useState<string | null>(null);
  // Enlace de una propuesta (`?offer=&plan=&cycle=&coupon=`): deja elegidos el
  // plan, la periodicidad y el cupón.
  const qc = useQueryClient();
  // Vuelta del pago con tarjeta: el webhook ya pudo cambiar la suscripción.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const status = q.get('status');
    if (status !== 'success' && status !== 'cancel') return;
    // Se quita de la dirección para que el aviso no se repita al recargar.
    q.delete('status');
    const rest = q.toString();
    window.history.replaceState(null, '', `${window.location.pathname}${rest ? `?${rest}` : ''}`);
    if (status === 'cancel') return;
    toast.success('Pago recibido. En unos segundos tu cuenta queda al día.');
    const refresh = () => {
      void qc.invalidateQueries({ queryKey: ['saas-billing'] });
      void qc.invalidateQueries({ queryKey: ['billing-status'] });
      void qc.invalidateQueries({ queryKey: ['auth', 'me'] });
    };
    refresh();
    // El aviso de Stripe puede tardar un poco.
    const t = setTimeout(refresh, 8_000);
    return () => clearTimeout(t);
  }, [qc]);
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (!q.get('offer') && !q.get('plan')) return;
    const c = q.get('cycle');
    if (c === 'yearly' || c === 'monthly') setCycle(c);
    const code = q.get('coupon');
    if (code) setCoupon(code.toUpperCase());
    const plan = q.get('plan');
    if (plan) setOfferedPlanId(plan);
    const offer = q.get('offer');
    if (offer) setOfferId(offer);
  }, []);
  const couponCode = coupon.trim() || undefined;
  const applyCoupon = useApplySaasCoupon();
  const currentCycle = subscription.data?.billingCycle ?? null;
  useEffect(() => {
    if (!cycleChosen.current && currentCycle) setCycleState(currentCycle);
  }, [currentCycle]);

  if (subscription.isLoading) {
    return (
      <div className="flex h-[40vh] items-center justify-center">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (!subscription.data) {
    return <SectionError onRetry={() => void subscription.refetch()} />;
  }

  const sub = subscription.data;
  const exempt = sub.billingExempt;
  const canOpenPortal = sub.stripeCustomerId !== null;
  // Con suscripción Stripe viva puede cambiar de plan in-app; si no (pago
  // manual) el cambio lo gestiona soporte.
  const hasStripeSub = sub.stripeSubscriptionId !== null;
  // En prueba, cancelada, caducada o en el plan gratuito (prueba vencida o
  // suscripción terminada) y sin Stripe: puede suscribirse él mismo.
  const canSubscribe =
    !hasStripeSub &&
    sub.billingMode !== 'sepa' &&
    (sub.status === 'trial' ||
      sub.status === 'cancelled' ||
      sub.status === 'expired' ||
      sub.plan.slug === 'free');

  // El plan del catálogo trae el precio anual y si lleva IVA (el de la suscripción no).
  const catalogPlan = plans.data?.find((p) => p.id === sub.plan.id);
  const vatSuffix = catalogPlan?.pricesIncludeVat === false ? ' + IVA' : ' IVA incl.';
  const money = (n: number) =>
    n.toLocaleString('es-ES', { style: 'currency', currency: sub.plan.currency });
  const currentPriceLabel =
    sub.plan.priceMonthly === 0 && sub.plan.includedUnits == null
      ? 'Gratis'
      : sub.billingCycle === 'yearly' && sub.plan.priceYearly > 0
        ? `${money(sub.plan.priceYearly)} al año${vatSuffix}`
        : sub.plan.includedUnits != null
          ? `${money(sub.plan.priceMonthly)} al mes${vatSuffix} (incluye ${sub.plan.includedUnits} trasteros; los demás, en «Extras»)`
          : `${money(sub.plan.priceMonthly)} al mes${vatSuffix}`;
  // Cómo paga hoy, cuando no es por Stripe.
  const payingNote =
    sub.billingMode === 'sepa'
      ? 'Tu cuota se cobra por domiciliación SEPA en tu cuenta (más abajo, en «Domiciliación SEPA»).'
      : sub.billingMode === 'redsys'
        ? 'Tu cuota se cobra sola con tu tarjeta guardada (más abajo, en «Cobro automático con tarjeta»).'
        : canSubscribe
          ? 'Aún no tienes método de pago. Elige un plan abajo para suscribirte, o paga con tarjeta o domiciliación más abajo.'
          : 'Pagas tu cuota a mano (tarjeta o transferencia). Puedes cambiar de plan tú mismo abajo; para cambiar de forma de pago, escríbenos desde Soporte.';

  function originUrl() {
    if (typeof window === 'undefined') return '';
    return window.location.origin;
  }

  async function onCheckout(planId: string) {
    // Antes de pagar, los datos de facturación (van en la factura).
    await gate.run(() => checkoutNow(planId));
  }

  async function checkoutNow(planId: string) {
    setPendingPlanId(planId);
    try {
      const session = await checkout.mutateAsync({
        planId,
        billingCycle: cycle,
        ...(couponCode ? { couponCode } : {}),
        successUrl: `${originUrl()}/settings/saas-billing?status=success`,
        cancelUrl: `${originUrl()}/settings/saas-billing?status=cancel`,
      });
      window.location.href = session.url;
    } catch (err) {
      setPendingPlanId(null);
      if (gate.handleError(err, () => checkoutNow(planId))) return;
      if (err instanceof ApiError) toast.error(err.body.message);
      else toast.error('Error iniciando el checkout.');
    }
  }

  async function onPortal() {
    try {
      const session = await portal.mutateAsync({
        returnUrl: `${originUrl()}/settings/saas-billing`,
      });
      window.location.href = session.url;
    } catch (err) {
      if (err instanceof ApiError) toast.error(err.body.message);
      else toast.error('Error abriendo el portal.');
    }
  }

  /** Pasa el plan actual de mensual a anual (o al revés), con Stripe. */
  async function onChangeCycle(to: 'monthly' | 'yearly') {
    const p = catalogPlan;
    if (!p) return;
    const yearlyTotal = p.priceYearly;
    const monthlyTotal = p.priceMonthly * 12;
    const savings = monthlyTotal - yearlyTotal;
    const ok = await confirm({
      title: to === 'yearly' ? 'Pasar a pago anual' : 'Pasar a pago mensual',
      description:
        to === 'yearly' ? (
          <span className="block space-y-2">
            <span className="block">
              Pagarás {money(yearlyTotal)} al año{vatSuffix} en lugar de {money(p.priceMonthly)} al
              mes ({money(monthlyTotal)} al año).
              {savings > 0 ? ` Ahorras ${money(savings)} al año.` : ''}
            </span>
            <span className="block">
              Stripe te cobra ahora el año completo y descuenta la parte del mes que ya habías
              pagado. Tu plan y tus extras no cambian.
            </span>
          </span>
        ) : (
          <span className="block space-y-2">
            <span className="block">
              Pagarás {money(p.priceMonthly)} al mes{vatSuffix} ({money(monthlyTotal)} al año) en
              lugar de {money(yearlyTotal)} al año
              {savings > 0 ? `: dejas de ahorrar ${money(savings)} al año` : ''}.
            </span>
            <span className="block">
              Lo que queda del año que ya pagaste se descuenta de tus próximas facturas. Tu plan y
              tus extras no cambian.
            </span>
          </span>
        ),
      confirmLabel: to === 'yearly' ? 'Pasar a anual' : 'Pasar a mensual',
    });
    if (!ok) return;
    setPendingPlanId(sub.plan.id);
    try {
      await changePlan.mutateAsync({ planId: sub.plan.id, billingCycle: to });
      toast.success(
        to === 'yearly'
          ? 'Ya pagas por año. Stripe te enviará la factura con el ajuste.'
          : 'Ya pagas por mes. Stripe ajustará lo que queda del año en tus próximas facturas.',
      );
    } catch (err) {
      toast.error(
        err instanceof ApiError ? err.body.message : 'No se pudo cambiar la forma de pago.',
      );
    } finally {
      setPendingPlanId(null);
    }
  }

  async function onChangePlan(planId: string) {
    const target = plans.data?.find((p) => p.id === planId);
    const ok = await confirm({
      title: `Cambiar al plan ${target?.name ?? ''}`.trim(),
      description:
        'El cambio es inmediato. Stripe calcula la diferencia por los días que quedan del periodo y la suma o la descuenta en tu próxima factura.',
      confirmLabel: 'Cambiar de plan',
    });
    if (!ok) return;
    setPendingPlanId(planId);
    try {
      const changed = await changePlan.mutateAsync({
        planId,
        billingCycle: cycle,
        ...(couponCode ? { couponCode } : {}),
      });
      toast.success('Plan cambiado. Stripe ajustará la diferencia en tu próxima factura.');
      if (changed.couponApplied === false) {
        toast.warning(
          'El plan se ha cambiado, pero el cupón no se ha podido aplicar. Escríbenos desde Soporte.',
          { duration: 12_000 },
        );
      }
      // El servidor da de baja los extras que el plan nuevo ya incluye o no
      // admite: se comparan los contratados antes y después.
      const before = (selfAddons.data?.summary.addons ?? []).filter(
        (a) => !a.isSystem && !a.cancelled,
      );
      const after = (await selfAddons.refetch()).data?.summary.addons ?? [];
      const removed = before.filter((b) => !after.some((x) => x.id === b.id && !x.cancelled));
      if (removed.length > 0) {
        toast.info(
          `Con tu plan nuevo ya no pagas aparte ${removed.map((a) => a.name).join(', ')}: ${
            removed.length > 1 ? 'esos extras se han dado' : 'ese extra se ha dado'
          } de baja.`,
          { duration: 12_000 },
        );
      }
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo cambiar el plan.');
    } finally {
      setPendingPlanId(null);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Suscripción a TrasterOS</h1>
        <p className="text-sm text-muted-foreground">
          Gestiona el plan que tienes contratado con nosotros.
        </p>
      </div>

      <SalesRepCard />

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-2">
          <CardTitle className="text-base">Plan actual</CardTitle>
          <Badge variant={exempt || sub.status === 'active' ? 'default' : 'secondary'}>
            {exempt ? 'Exenta' : statusLabel(sub.status)}
          </Badge>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          <Row label="Plan" value={sub.plan.name} />
          {exempt ? (
            <>
              <Row label="Precio" value="Sin coste (cuenta exenta)" />
              <Row label="Vencimiento" value="Sin vencimiento" />
            </>
          ) : (
            <>
              <Row label="Precio" value={currentPriceLabel} />
              {sub.billingCycle && (
                <CycleNote
                  sub={sub}
                  catalogPlan={
                    catalogPlan && {
                      ...catalogPlan,
                      priceMonthly: sub.plan.priceMonthly,
                      priceYearly: sub.plan.priceYearly,
                    }
                  }
                  money={money}
                />
              )}
              <Row
                label="Periodo actual"
                value={`${formatDate(sub.currentPeriodStart)} → ${formatDate(sub.currentPeriodEnd)}`}
              />
            </>
          )}
          {!exempt && <ScheduledPlanChangeNotice sub={sub} canManage />}
          {sub.cancelAtPeriodEnd && (
            <p className="rounded-md border border-yellow-300 bg-yellow-50 px-3 py-2 text-xs text-yellow-900 dark:border-yellow-900/50 dark:bg-yellow-900/10 dark:text-yellow-200">
              Tu suscripción se cancelará al final del periodo actual.
            </p>
          )}

          <div className="pt-3">
            {exempt ? (
              <p className="text-xs text-muted-foreground">
                Tu cuenta está exenta de cuota: no pagas ni vence. Para cambiar de plan, contacta
                con soporte.
              </p>
            ) : canOpenPortal ? (
              <Button onClick={onPortal} disabled={portal.isPending}>
                {portal.isPending ? 'Abriendo portal...' : 'Gestionar suscripción'}
              </Button>
            ) : (
              <p className="text-xs text-muted-foreground">{payingNote}</p>
            )}
          </div>
        </CardContent>
      </Card>

      <QuoteOffersSection
        highlightId={offerId}
        billingMode={sub.billingMode}
        hasStripe={hasStripeSub}
      />

      {exempt ? null : <CancelRequestSection sub={sub} />}

      {exempt ? null : <RedsysPaySection />}

      <section className="space-y-3">
        <div>
          <h2 className="text-base font-medium">Planes disponibles</h2>
          <p className="text-sm text-muted-foreground">
            {hasStripeSub
              ? 'Compara los planes y cambia cuando quieras. Al cambiar, Stripe ajusta la diferencia en tu próxima factura.'
              : 'Compara los planes y cambia cuando quieras: el cambio es inmediato y el precio nuevo se cobra desde tu siguiente cuota.'}
          </p>
        </div>

        <div className="inline-flex rounded-lg border p-1 text-sm">
          <button
            type="button"
            onClick={() => setCycle('monthly')}
            className={`rounded-md px-3 py-1 ${cycle === 'monthly' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground'}`}
          >
            Mensual
          </button>
          <button
            type="button"
            onClick={() => setCycle('yearly')}
            className={`rounded-md px-3 py-1 ${cycle === 'yearly' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground'}`}
          >
            Anual
          </button>
        </div>

        <p className="text-xs text-muted-foreground">
          {hasStripeSub
            ? 'Tu cuota se cobra con Stripe: al cambiar de plan, Stripe ajusta la diferencia.'
            : canSubscribe
              ? 'Puedes suscribirte con tarjeta (Stripe), pagar con tarjeta o Bizum más arriba, o domiciliar tu cuota más abajo en «Domiciliación SEPA». También puedes elegir otro plan ahora y pagarlo después.'
              : exempt
                ? 'Tu cuenta está exenta: para cambiar de plan, escríbenos desde Soporte.'
                : 'Antes de cambiar verás lo que pagas hoy y lo que pagarás. Lo ya pagado no cambia.'}
        </p>

        {!exempt && (
          <div className="flex max-w-md flex-col gap-1">
            <label htmlFor="saas-coupon" className="text-sm font-medium">
              Cupón de descuento
            </label>
            {sub.coupon && (
              <p className="text-xs">
                Tienes el cupón <span className="font-medium">{sub.coupon.code}</span>:{' '}
                {sub.coupon.discountType === 'percentage'
                  ? `${sub.coupon.discountValue} %`
                  : `${money(sub.coupon.discountValue)} al mes`}{' '}
                de la cuota de tu plan
                {sub.coupon.months == null
                  ? ''
                  : sub.coupon.endsAt
                    ? ` hasta el ${formatDate(sub.coupon.endsAt)}`
                    : ` durante ${sub.coupon.months} ${sub.coupon.months === 1 ? 'mes' : 'meses'}`}
                .
              </p>
            )}
            <div className="flex gap-2">
              <Input
                id="saas-coupon"
                value={coupon}
                onChange={(e) => setCoupon(e.target.value.toUpperCase())}
                placeholder="Si tienes uno"
              />
              <Button
                type="button"
                variant="outline"
                disabled={!couponCode || applyCoupon.isPending}
                onClick={async () => {
                  if (!couponCode) return;
                  try {
                    await applyCoupon.mutateAsync(couponCode);
                    toast.success('Cupón aplicado a tu suscripción.');
                  } catch (err) {
                    if (err instanceof ApiError) toast.error(err.body.message);
                  }
                }}
              >
                Aplicar
              </Button>
            </div>
            <CouponPreviewNote code={couponCode} />
            <p className="text-xs text-muted-foreground">
              Queda en tu suscripción y descuenta la cuota de tu plan (no los extras), pagues con
              tarjeta, por domiciliación o por transferencia.
            </p>
          </div>
        )}

        {plans.isLoading ? (
          <div className="flex h-32 items-center justify-center">
            <Loader2 className="size-5 animate-spin text-muted-foreground" />
          </div>
        ) : plans.isError ? (
          <SectionError onRetry={() => void plans.refetch()} />
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            {(plans.data ?? [])
              .filter((p) => p.isActive || p.id === sub.plan.id)
              .map((p) => {
                const pending = pendingPlanId === p.id;
                const isCurrent = sub.plan.id === p.id;
                const offered = offeredPlanId === p.id && !isCurrent;
                return (
                  <Card
                    key={p.id}
                    className={
                      isCurrent
                        ? 'border-primary'
                        : offered
                          ? 'border-primary ring-2 ring-primary/30'
                          : undefined
                    }
                  >
                    <CardHeader>
                      <div className="flex items-center justify-between gap-2">
                        <CardTitle className="text-base">{p.name}</CardTitle>
                        {isCurrent && <Badge>Tu plan</Badge>}
                        {offered && <Badge variant="outline">Tu propuesta</Badge>}
                      </div>
                      {p.description && (
                        <p className="text-xs text-muted-foreground">{p.description}</p>
                      )}
                    </CardHeader>
                    <CardContent className="space-y-3">
                      {p.includedUnits != null && p.extraUnitPrice != null ? (
                        <div>
                          <div className="text-2xl font-semibold">
                            {p.extraUnitPrice.toLocaleString('es-ES', {
                              style: 'currency',
                              currency: p.currency,
                            })}
                            <span className="ml-1 text-xs font-normal text-muted-foreground">
                              /trastero al mes
                              {p.pricesIncludeVat === false ? ' + IVA' : ' IVA incl.'}
                            </span>
                          </div>
                          <p className="text-xs text-muted-foreground">
                            Mínimo{' '}
                            {p.priceMonthly.toLocaleString('es-ES', {
                              style: 'currency',
                              currency: p.currency,
                            })}{' '}
                            al mes. Solo pago mensual.
                          </p>
                        </div>
                      ) : cycle === 'yearly' && p.priceYearly > 0 ? (
                        <div>
                          <div className="text-2xl font-semibold">
                            {p.priceYearly.toLocaleString('es-ES', {
                              style: 'currency',
                              currency: p.currency,
                            })}
                            <span className="ml-1 text-xs font-normal text-muted-foreground">
                              /año{p.pricesIncludeVat === false ? ' + IVA' : ' IVA incl.'}
                            </span>
                          </div>
                          {p.priceMonthly > 0 && p.priceYearly < p.priceMonthly * 12 && (
                            <p className="text-xs font-medium text-green-600 dark:text-green-400">
                              Ahorras{' '}
                              {Math.round((1 - p.priceYearly / (p.priceMonthly * 12)) * 100)}% vs
                              mensual
                            </p>
                          )}
                        </div>
                      ) : (
                        <div>
                          <div className="text-2xl font-semibold">
                            {p.priceMonthly.toLocaleString('es-ES', {
                              style: 'currency',
                              currency: p.currency,
                            })}
                            <span className="ml-1 text-xs font-normal text-muted-foreground">
                              /mes{p.pricesIncludeVat === false ? ' + IVA' : ' IVA incl.'}
                            </span>
                          </div>
                          {/* Con «Anual» elegido, un plan sin precio anual pintaba «0,00 €/año». */}
                          {cycle === 'yearly' && (
                            <p className="text-xs text-muted-foreground">Solo pago mensual.</p>
                          )}
                        </div>
                      )}

                      {(p.maxUnits != null || p.maxFacilities != null || p.maxUsers != null) && (
                        <p className="text-xs text-muted-foreground">
                          {[
                            p.maxUnits != null
                              ? `Hasta ${String(p.maxUnits).replace(/\B(?=(\d{3})+(?!\d))/g, '.')} trasteros`
                              : 'Trasteros sin límite',
                            p.maxFacilities != null
                              ? `${p.maxFacilities} ${p.maxFacilities === 1 ? 'local' : 'locales'}`
                              : 'locales sin límite',
                            p.maxUsers != null
                              ? `${p.maxUsers} ${p.maxUsers === 1 ? 'usuario' : 'usuarios'}`
                              : 'usuarios sin límite',
                          ].join(' · ')}
                        </p>
                      )}
                      {p.tenantFeatures.length > 0 ? (
                        <ul className="space-y-1 text-xs text-muted-foreground">
                          {p.tenantFeatures
                            .filter((f) => f !== 'sepa')
                            .map((f) => (
                              <li key={f} className="flex items-center gap-1.5">
                                <Check className="size-3.5 shrink-0 text-green-600 dark:text-green-400" />
                                {FEATURE_LABELS[f] ?? f}
                              </li>
                            ))}
                        </ul>
                      ) : (
                        <p className="text-xs text-muted-foreground">Funciones básicas.</p>
                      )}
                      {sepaTiers && (
                        <SepaPlanNote
                          included={expandIncludedFeatures(p.tenantFeatures).includes('sepa')}
                          tiers={sepaTiers}
                        />
                      )}

                      {sub.scheduledPlanChange?.planId === p.id && (
                        <p className="text-xs font-medium text-sky-700 dark:text-sky-300">
                          Pasas a este plan el {formatDate(sub.scheduledPlanChange.appliesAt)}.
                        </p>
                      )}
                      <PlanCta
                        // Sin pagar todavía (prueba, solo lectura), su propio plan también
                        // se puede pagar.
                        isCurrent={isCurrent && !canSubscribe}
                        isCurrentFree={isCurrent}
                        isFree={p.priceMonthly === 0 && p.includedUnits == null}
                        monthlyOnly={cycle === 'yearly' && p.includedUnits != null}
                        hasStripePrice={
                          cycle === 'yearly'
                            ? p.stripePriceIdYearly !== null
                            : p.stripePriceId !== null
                        }
                        pending={pending}
                        cycleSwitch={
                          isCurrent && !exempt && cycle !== (currentCycle ?? 'monthly')
                            ? hasStripeSub
                              ? { to: cycle, onClick: () => void onChangeCycle(cycle) }
                              : {
                                  to: cycle,
                                  onClick: () =>
                                    setSelfChange({ planId: p.id, billingCycle: cycle }),
                                }
                            : null
                        }
                        mode={
                          exempt
                            ? 'manual'
                            : hasStripeSub
                              ? 'change'
                              : canSubscribe
                                ? 'subscribe'
                                : 'self'
                        }
                        inTrial={sub.status === 'trial'}
                        onSubscribe={() => onCheckout(p.id)}
                        onChange={() => onChangePlan(p.id)}
                        onSelfChange={() => setSelfChange({ planId: p.id, billingCycle: cycle })}
                      />
                    </CardContent>
                  </Card>
                );
              })}
          </div>
        )}
      </section>

      <PlanChangeDialog target={selfChange} onClose={() => setSelfChange(null)} />
      <BillingDetailsSection />
      {gate.dialog}
      {!exempt && (
        <SepaMandateSection
          billingMode={sub.billingMode}
          subscriptionStatus={sub.status}
          hasStripeSubscription={hasStripeSub}
        />
      )}
      <SelfAddonsSection />
      <SaasInvoicesSection />
    </div>
  );
}

/**
 * Cómo paga hoy (mensual o anual) y, si paga por mes, lo que ahorraría al año.
 * El cambio se hace con el selector «Mensual / Anual» de los planes.
 */
function CycleNote({
  sub,
  catalogPlan,
  money,
}: {
  sub: { billingCycle: 'monthly' | 'yearly' | null; plan: { priceMonthly: number } };
  catalogPlan:
    | { priceYearly: number; priceMonthly: number; includedUnits: number | null }
    | undefined;
  money: (n: number) => string;
}) {
  const yearly = sub.billingCycle === 'yearly';
  const savings =
    catalogPlan && catalogPlan.includedUnits == null && catalogPlan.priceYearly > 0
      ? catalogPlan.priceMonthly * 12 - catalogPlan.priceYearly
      : 0;
  return (
    <>
      <Row label="Forma de pago" value={yearly ? 'Anual' : 'Mensual'} />
      {!yearly && savings > 0 && (
        <p className="text-xs text-muted-foreground">
          Con pago anual ahorrarías {money(savings)} al año. Elige «Anual» en los planes de abajo
          para cambiarlo.
        </p>
      )}
    </>
  );
}

/** Botón de un plan según el estado del tenant. */
function PlanCta({
  isCurrent,
  isCurrentFree,
  isFree,
  monthlyOnly,
  hasStripePrice,
  pending,
  cycleSwitch,
  mode,
  inTrial,
  onSubscribe,
  onChange,
  onSelfChange,
}: {
  isCurrent: boolean;
  /** Es su plan (para el plan gratuito, que no se paga). */
  isCurrentFree: boolean;
  /** Plan gratuito: no se contrata con tarjeta. */
  isFree: boolean;
  monthlyOnly: boolean;
  hasStripePrice: boolean;
  pending: boolean;
  /** Su plan con otra periodicidad elegida: pasar a anual o mensual. */
  cycleSwitch: {
    to: 'monthly' | 'yearly';
    onClick?: () => void;
    /** Sin Stripe: lo gestiona soporte. */
    support?: boolean;
  } | null;
  /** `self`: sin Stripe, el tenant cambia él solo (con vista previa). */
  mode: 'subscribe' | 'change' | 'manual' | 'self';
  inTrial: boolean;
  onSubscribe: () => void;
  onChange: () => void;
  onSelfChange: () => void;
}) {
  if (cycleSwitch && !isFree && !monthlyOnly) {
    const label = cycleSwitch.to === 'yearly' ? 'Pasar a pago anual' : 'Pasar a pago mensual';
    if (cycleSwitch.support) {
      return (
        <div className="space-y-1">
          <Button asChild className="w-full" variant="outline">
            <Link href="/support">{label}: escríbenos</Link>
          </Button>
          <p className="text-xs text-muted-foreground">
            Tu cuota no se cobra con Stripe: el cambio de periodicidad lo hace soporte.
          </p>
        </div>
      );
    }
    if (!hasStripePrice && mode === 'change') {
      return (
        <Button className="w-full" variant="outline" disabled>
          {cycleSwitch.to === 'yearly' ? 'Sin pago anual por ahora' : 'Sin pago mensual por ahora'}
        </Button>
      );
    }
    return (
      <Button className="w-full" disabled={pending} onClick={cycleSwitch.onClick}>
        {pending ? 'Procesando...' : label}
      </Button>
    );
  }
  if (isCurrent || (isFree && isCurrentFree)) {
    return (
      <Button className="w-full" variant="outline" disabled>
        Plan actual
      </Button>
    );
  }
  if (isFree) {
    // Es el plan al que se pasa al acabar la prueba sin pagar; no se contrata.
    return (
      <Button className="w-full" variant="outline" disabled>
        Sin coste
      </Button>
    );
  }
  if (monthlyOnly) {
    return (
      <Button className="w-full" variant="outline" disabled>
        Solo pago mensual
      </Button>
    );
  }
  if (mode === 'manual') {
    // Cuenta exenta: el plan lo cambia soporte.
    return (
      <Button asChild className="w-full" variant="outline">
        <Link href="/support">Pedir este plan</Link>
      </Button>
    );
  }
  if (mode === 'self') {
    // Sin Stripe (a mano, domiciliación, tarjeta guardada): lo cambia él solo.
    return (
      <Button className="w-full" disabled={pending} onClick={onSelfChange}>
        Cambiar a este plan
      </Button>
    );
  }
  if (mode === 'subscribe') {
    // En prueba o sin pagar: suscribirse con Stripe (si el plan tiene Price) o
    // elegir el plan ahora y pagarlo después con otra forma de pago.
    const choose = inTrial ? 'Cambiar el plan de la prueba' : 'Elegir este plan';
    // Su propio plan: solo pagarlo (no hay nada que cambiar).
    if (isCurrentFree) {
      return hasStripePrice ? (
        <Button className="w-full" disabled={pending} onClick={onSubscribe}>
          {pending ? 'Procesando...' : 'Suscribirse ahora'}
        </Button>
      ) : (
        <Button className="w-full" variant="outline" disabled>
          Plan actual
        </Button>
      );
    }
    if (!hasStripePrice) {
      return (
        <Button className="w-full" disabled={pending} onClick={onSelfChange}>
          {choose}
        </Button>
      );
    }
    return (
      <div className="space-y-1.5">
        <Button className="w-full" disabled={pending} onClick={onSubscribe}>
          {pending ? 'Procesando...' : 'Suscribirse ahora'}
        </Button>
        <Button className="w-full" variant="outline" disabled={pending} onClick={onSelfChange}>
          {choose}
        </Button>
      </div>
    );
  }
  if (!hasStripePrice) {
    return (
      <Button asChild className="w-full" variant="outline">
        <Link href="/support">Pedir este plan</Link>
      </Button>
    );
  }
  return (
    <Button className="w-full" disabled={pending} onClick={onChange}>
      {pending ? 'Procesando...' : 'Cambiar a este plan'}
    </Button>
  );
}

function SaasInvoicesSection() {
  const invoices = useSaasInvoices();
  const payments = useSaasPayments();
  const pdf = useSaasInvoicePdf();

  // Siempre en euros y con separador de miles («1.490,00 €»).
  const eur = (n: number) => formatEur(n);
  const date = (s: string | null) => (s ? formatDate(s) : '—');

  async function openPdf(invoiceId: string) {
    try {
      const { url } = await pdf.mutateAsync(invoiceId);
      window.open(url, '_blank', 'noopener');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo abrir el PDF.');
    }
  }

  const inv = invoices.data ?? [];
  const pays = payments.data ?? [];

  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">Facturas y pagos</h2>
        <p className="text-sm text-muted-foreground">
          Las facturas que TrasterOS te emite por tu suscripción y tu historial de pagos. (No
          confundir con las facturas que tú emites a tus inquilinos, en Ajustes → Facturación.)
        </p>
      </div>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Tus facturas</CardTitle>
        </CardHeader>
        <CardContent>
          {invoices.isLoading ? (
            <Loader2 className="size-4 animate-spin text-muted-foreground" />
          ) : invoices.isError ? (
            <SectionError onRetry={() => void invoices.refetch()} />
          ) : inv.length === 0 ? (
            <p className="text-sm text-muted-foreground">Aún no tienes facturas.</p>
          ) : (
            <ul className="divide-y">
              {inv.map((f) => (
                <li key={f.id} className="py-2 text-sm">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <span className="font-medium">{f.fullNumber}</span>
                      <span className="ml-2 text-muted-foreground">{date(f.issuedAt)}</span>
                      {f.invoiceType !== 'F1' && f.rectifies ? (
                        <div className="text-xs text-muted-foreground">
                          Factura rectificativa de {f.rectifies.fullNumber}
                          {f.rectificationReason ? ` — ${f.rectificationReason}` : ''}
                        </div>
                      ) : (
                        f.lines.length <= 1 &&
                        f.concept && (
                          <div className="text-xs text-muted-foreground">{f.concept}</div>
                        )
                      )}
                      {f.status === 'rectified' && (
                        <div className="text-xs text-amber-700 dark:text-amber-400">
                          Sustituida por{' '}
                          {f.rectifiedBy.find((r) => r.correctionMethod === 'substitution')
                            ?.fullNumber ?? 'una rectificativa'}{' '}
                          (la que vale)
                        </div>
                      )}
                      {f.status === 'cancelled' && (
                        <div className="text-xs text-red-700 dark:text-red-400">Abonada</div>
                      )}
                    </div>
                    <div className="flex items-center gap-3">
                      <span>{eur(Number(f.total))}</span>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => openPdf(f.id)}
                        disabled={pdf.isPending}
                      >
                        PDF
                      </Button>
                    </div>
                  </div>
                  {f.lines.length > 1 && (
                    <ul className="mt-1 space-y-0.5 border-l pl-3 text-xs text-muted-foreground">
                      {f.lines.map((l) => (
                        <li key={l.id} className="flex justify-between gap-2">
                          <span>
                            {l.description}
                            {l.quantity > 1 && ` ×${l.quantity}`}
                          </span>
                          <span className="tabular-nums">{eur(Number(l.total))}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Historial de pagos</CardTitle>
        </CardHeader>
        <CardContent>
          {payments.isLoading ? (
            <Loader2 className="size-4 animate-spin text-muted-foreground" />
          ) : payments.isError ? (
            <SectionError onRetry={() => void payments.refetch()} />
          ) : pays.length === 0 ? (
            <p className="text-sm text-muted-foreground">Aún no hay pagos registrados.</p>
          ) : (
            <ul className="divide-y">
              {pays.map((p) => (
                <li key={p.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                  <div>
                    <span>{date(p.paidAt)}</span>
                    <span className="ml-2 text-muted-foreground">{p.planName ?? p.provider}</span>
                  </div>
                  <div className="flex items-center gap-3">
                    <span>{eur(Number(p.amount))}</span>
                    <Badge variant={p.status === 'paid' ? 'secondary' : 'outline'}>
                      {PAYMENT_STATUS_LABELS[p.status] ?? p.status}
                    </Badge>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </section>
  );
}

/** Paquete de IA: suma consultas o respuestas al mes y admite varias unidades. */
function packOf(a: SaasAddonDto): { amount: number; unit: string } | null {
  if ((a.grantsWhatsappReplies ?? 0) > 0) {
    return { amount: a.grantsWhatsappReplies ?? 0, unit: 'respuestas de WhatsApp' };
  }
  if ((a.grantsWebChatReplies ?? 0) > 0) {
    return { amount: a.grantsWebChatReplies ?? 0, unit: 'respuestas del chat de la web' };
  }
  if ((a.grantsAiQueries ?? 0) > 0) {
    return { amount: a.grantsAiQueries ?? 0, unit: 'consultas del asistente' };
  }
  return null;
}

function SelfAddonsSection() {
  const data = useSelfAddons();
  const contract = useContractAddon();
  // Unidades elegidas de cada paquete (por defecto, una).
  const [units, setUnits] = useState<Record<string, number>>({});
  // `?extra=<slug>`: el extra al que lleva un botón «Ampliar» o un aviso.
  const [wanted, setWanted] = useState<string | null>(null);
  const wantedRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    setWanted(new URLSearchParams(window.location.search).get('extra'));
  }, []);
  const loaded = !!data.data;
  useEffect(() => {
    if (wanted && loaded) wantedRef.current?.scrollIntoView({ block: 'center' });
  }, [wanted, loaded]);
  const cancel = useCancelAddon();
  const keep = useKeepAddon();
  const trial = useSelfAddonTrial();
  const ask = useConfirm();
  useAddonPayReturn();
  const charging = data.data?.addonCharging ?? 'separately';
  const withPlan = charging === 'with_plan';
  const onStripe = charging === 'stripe';
  const vat = data.data?.summary.pricesIncludeVat === false ? ' + IVA' : ' (IVA incluido)';

  async function doContract(base: SaasAddonDto) {
    const pack = packOf(base);
    // De un paquete se pueden contratar varias unidades a la vez.
    const quantity = pack ? Math.max(1, units[base.id] ?? 1) : 1;
    const addon = {
      ...base,
      name: quantity > 1 ? `${quantity} × ${base.name}` : base.name,
      priceMonthly: pack
        ? addonUnitPrice(base.priceMonthly, base.priceTiers, quantity) * quantity
        : base.priceMonthly,
    };
    const exemptNow = data.data?.billingExempt ?? false;
    const sepa = addon.slug === 'addon-sepa' ? data.data?.sepaContract : null;
    if (!exemptNow) {
      const ok = await ask({
        title: `¿Contratar ${addon.name}?`,
        description: sepa
          ? `Tienes ${sepa.summary.replace(/ · /, ' (').replace(/ · .*/, ')')}: pagarías ${sepa.priceText}${vat}, ${
              withPlan
                ? 'en el mismo cargo que tu cuota'
                : onStripe
                  ? 'en tu suscripción de Stripe'
                  : 'aparte de la cuota, mes a mes'
            }. ${sepa.note.replace(/^\* /, '')} Se cuenta antes de cada cobro.`
          : `${
              pack
                ? `Suma ${(pack.amount * quantity).toLocaleString('es-ES')} ${pack.unit} al mes mientras lo tengas. `
                : ''
            }${
              withPlan
                ? `${eur(addon.priceMonthly)} al mes${vat}. Se activa ya y se cobra en el mismo cargo que tu cuota.`
                : onStripe
                  ? `${eur(addon.priceMonthly)} al mes${vat}. Se activa ya y se añade a tu suscripción: la parte de este mes va en tu próxima factura.`
                  : `${eur(addon.priceMonthly)} al mes${vat}. Se activa ya; el primer mes se paga ahora, aparte de la cuota: te enviamos por correo el importe y cómo pagarlo (también lo puedes pagar aquí).`
            }`,
        confirmLabel: 'Contratar',
      });
      if (!ok) return;
    }
    try {
      await contract.mutateAsync({ addonId: addon.id, quantity });
      toast.success(
        exemptNow
          ? 'Extra activado.'
          : withPlan
            ? 'Extra contratado. Va en el próximo cargo de tu cuota.'
            : onStripe
              ? 'Extra contratado. Se añade a tu suscripción.'
              : 'Extra contratado. Puedes pagar este mes aquí mismo.',
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo contratar.');
    }
  }
  async function doCancel(a: { id: string; name: string; pendingAmount?: number }) {
    const owes = (a.pendingAmount ?? 0) > 0;
    const ok = await ask({
      title: `¿Cancelar ${a.name}?`,
      description: owes
        ? `Sigue activo hasta el final del mes empezado, que se paga. Tienes ${eur(a.pendingAmount ?? 0)} pendientes de este extra: no se borran al cancelarlo.`
        : 'Sigue activo hasta el final del mes pagado y después se da de baja; no se te cobra más. Si te arrepientes antes, pulsa «Mantener».',
      confirmLabel: 'Cancelar el extra',
      destructive: true,
    });
    if (!ok) return;
    try {
      const view = await cancel.mutateAsync(a.id);
      const until = view.summary.addons.find((x) => x.id === a.id)?.cancelAt;
      toast.success(
        until
          ? `Se da de baja el ${formatDate(until)}. Hasta entonces sigue activo.`
          : owes
            ? 'Extra cancelado. Queda pendiente lo que debías.'
            : 'Extra cancelado.',
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo cancelar.');
    }
  }
  async function doKeep(a: { id: string; name: string }) {
    try {
      await keep.mutateAsync(a.id);
      toast.success(`Sigues con ${a.name}.`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo mantener el extra.');
    }
  }
  async function doTrial(addon: { id: string; name: string; slug?: string }) {
    const sepa = addon.slug === 'addon-sepa' ? data.data?.sepaContract : null;
    const ok = await ask({
      title: `¿Probar ${addon.name} gratis?`,
      description: `Unos días sin coste. Al terminar se desactiva sola si no lo contratas.${
        sepa ? ` Si la contratas: ${sepa.note.replace(/^\* /, '')}` : ''
      }`,
      confirmLabel: 'Probar gratis',
    });
    if (!ok) return;
    try {
      const res = await trial.mutateAsync(addon.id);
      toast.success(`Prueba activada hasta el ${formatDate(res.expiresAt)}.`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo activar la prueba.');
    }
  }

  const eur = formatEur;
  const owned = data.data?.summary.addons ?? [];
  const tried = new Set(data.data?.triedAddonIds ?? []);
  const canContract = data.data?.canContract ?? true;
  const available = data.data?.available ?? [];
  const trials = data.data?.trials ?? [];
  const trialUntil = (addonId: string) => {
    const t = trials.find((x) => x.addonId === addonId);
    return t ? formatDate(t.expiresAt) : null;
  };
  const includedInPlan = data.data?.includedInPlan ?? [];
  const exempt = data.data?.billingExempt ?? false;
  const price = (n: number) => (exempt ? 'Sin coste' : `${eur(n)}/mes`);

  return (
    <Card id="extras" className="scroll-mt-20">
      <CardHeader>
        <CardTitle>Extras de tu cuenta</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {data.isLoading ? (
          <Loader2 className="mx-auto size-5 animate-spin text-muted-foreground" />
        ) : data.isError ? (
          <SectionError onRetry={() => void data.refetch()} />
        ) : (
          <>
            {data.data?.summary.sepaMandates && !exempt && (
              <SepaTierStatus status={data.data.summary.sepaMandates} />
            )}
            {owned.length > 0 && (
              <div className="space-y-2">
                <p className="text-sm font-medium">Contratados</p>
                {owned.map((a) => (
                  <div
                    key={a.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-2 text-sm"
                  >
                    <span
                      className={a.suspended ? 'font-medium text-muted-foreground' : 'font-medium'}
                    >
                      {a.name}
                      {a.quantity > 1 && !a.isSystem ? ` × ${a.quantity}` : ''}
                      {a.suspended && (
                        <span className="ml-2 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-950 dark:text-amber-300">
                          {a.cancelled ? 'Cancelado' : 'Suspendido por un pago pendiente'}
                        </span>
                      )}
                      {(a.pendingAmount ?? 0) > 0 && (
                        <span className="block text-xs font-normal text-red-600 dark:text-red-400">
                          Pendiente de pago: {eur(a.pendingAmount ?? 0)}
                        </span>
                      )}
                      {a.cancelAt && !a.cancelled && (
                        <span className="block text-xs font-normal text-amber-700 dark:text-amber-300">
                          Se da de baja el {formatDate(a.cancelAt)}
                        </span>
                      )}
                      {!a.suspended && !a.isSystem && a.billingMode === 'stripe' && (
                        <span className="block text-xs font-normal text-muted-foreground">
                          En tu suscripción de Stripe
                        </span>
                      )}
                      {a.isSystem && a.slug === 'addon-sepa-mandates' && (
                        <span className="block text-xs font-normal text-muted-foreground">
                          Por el tramo de clientes domiciliados, contados antes de cada cobro
                        </span>
                      )}
                      {a.isSystem && a.slug !== 'addon-sepa-mandates' && (
                        <span className="block text-xs font-normal text-muted-foreground">
                          {a.quantity} {a.quantity === 1 ? 'trastero' : 'trasteros'} por encima de
                          los incluidos, contados antes de cada cobro
                        </span>
                      )}
                    </span>
                    <div className="flex items-center gap-2">
                      <span
                        className={
                          a.suspended ? 'text-muted-foreground line-through' : 'font-semibold'
                        }
                      >
                        {price(a.lineTotal)}
                      </span>
                      {!a.isSystem && !a.suspended && !a.cancelAt && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => void doCancel(a)}
                          disabled={cancel.isPending}
                        >
                          Cancelar
                        </Button>
                      )}
                      {!a.isSystem && !a.suspended && a.cancelAt && (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => void doKeep(a)}
                          disabled={keep.isPending}
                        >
                          Mantener
                        </Button>
                      )}
                    </div>
                    {!exempt && !a.isSystem && (a.pendingAmount ?? 0) > 0 && (
                      <AddonPayActions
                        assignmentId={a.id}
                        amount={a.pendingAmount ?? 0}
                        payment={data.data?.addonPayment}
                      />
                    )}
                  </div>
                ))}
                {!exempt && data.data && <MonthlyTotal summary={data.data.summary} />}
              </div>
            )}

            {/* Sin extras pero con cupón: el total de la cuota con el descuento. */}
            {owned.length === 0 && !exempt && data.data?.summary.coupon && (
              <MonthlyTotal summary={data.data.summary} />
            )}

            {available.length > 0 && (
              <div className="space-y-2">
                <p className="text-sm font-medium">Disponibles</p>
                {available.map((a) => (
                  <div
                    key={a.id}
                    ref={a.slug === wanted ? wantedRef : undefined}
                    className={`flex flex-wrap items-center justify-between gap-2 rounded-md border p-2 text-sm ${
                      a.slug === wanted ? 'border-primary ring-2 ring-primary/30' : ''
                    }`}
                  >
                    <div>
                      <span className="font-medium">{a.name}</span>
                      {trialUntil(a.id) && (
                        <span className="ml-2 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-950 dark:text-amber-300">
                          En prueba hasta el {trialUntil(a.id)}
                        </span>
                      )}
                      {a.description && (
                        <p className="text-xs text-muted-foreground">{a.description}</p>
                      )}
                      {a.slug === 'addon-sepa' && data.data?.sepaContract && (
                        <p className="mt-1 text-xs text-muted-foreground">
                          {data.data.sepaContract.summary} → {data.data.sepaContract.priceText}
                          <br />
                          {data.data.sepaContract.note}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      {packOf(a) && (
                        <label className="flex items-center gap-1 text-xs text-muted-foreground">
                          Unidades
                          <Input
                            type="number"
                            inputMode="numeric"
                            min={1}
                            max={a.maxQuantity ?? 20}
                            value={units[a.id] ?? 1}
                            onChange={(e) => {
                              const n = Math.floor(Number(e.target.value));
                              const max = a.maxQuantity ?? 20;
                              setUnits((u) => ({
                                ...u,
                                [a.id]: Number.isFinite(n) ? Math.min(max, Math.max(1, n)) : 1,
                              }));
                            }}
                            className="h-8 w-16 text-base sm:text-sm"
                          />
                        </label>
                      )}
                      <span className="font-semibold">
                        {price(
                          packOf(a)
                            ? addonUnitPrice(a.priceMonthly, a.priceTiers, units[a.id] ?? 1) *
                                (units[a.id] ?? 1)
                            : a.priceMonthly,
                        )}
                        {a.slug === 'addon-sepa' && !exempt ? '*' : ''}
                      </span>
                      {a.feature && !exempt && !tried.has(a.id) && !trialUntil(a.id) && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => void doTrial(a)}
                          disabled={trial.isPending || !canContract}
                        >
                          Probar gratis
                        </Button>
                      )}
                      <Button
                        size="sm"
                        onClick={() => void doContract(a)}
                        disabled={contract.isPending || !canContract}
                      >
                        {trialUntil(a.id) ? 'Contratar y quedármelo' : 'Contratar'}
                      </Button>
                    </div>
                  </div>
                ))}
                <p className="text-xs text-muted-foreground">
                  {!canContract
                    ? 'Para contratar extras, primero paga tu plan.'
                    : exempt
                      ? 'Tu cuenta está exenta: los extras no se te cobran. Se activan al instante.'
                      : withPlan
                        ? `Precios al mes${vat}. Se activan al instante y se cobran en el mismo cargo que tu cuota.`
                        : onStripe
                          ? `Precios al mes${vat}. Se activan al instante y se añaden a tu suscripción de Stripe.`
                          : `Precios al mes${vat}. Se activan al instante y se pagan aparte de la cuota, mes a mes (con tarjeta, Bizum o transferencia). Al cancelarlos siguen hasta el final del mes pagado.`}
                </p>
              </div>
            )}

            {includedInPlan.length > 0 && (
              <div className="space-y-2">
                <p className="text-sm font-medium">Incluidos en tu plan</p>
                {includedInPlan.map((a) => (
                  <div
                    key={a.id}
                    className="flex items-center justify-between gap-2 rounded-md border bg-muted/30 p-2 text-sm"
                  >
                    <div>
                      <span className="font-medium">{a.name}</span>
                      {a.description && (
                        <p className="text-xs text-muted-foreground">{a.description}</p>
                      )}
                    </div>
                    <Badge variant="secondary">Incluido</Badge>
                  </div>
                ))}
              </div>
            )}

            {owned.length === 0 && available.length === 0 && includedInPlan.length === 0 && (
              <p className="text-sm text-muted-foreground">No hay extras disponibles.</p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * «Total mensual»: el plan (al precio de su suscripción), los extras y el
 * cupón asignado restado (solo descuenta la cuota del plan, no los extras).
 */
function MonthlyTotal({ summary }: { summary: TenantSelfAddonsDto['summary'] }) {
  const plusVat = summary.pricesIncludeVat === false;
  const coupon = summary.coupon ?? null;
  const total = summary.totalMonthly ?? summary.effectiveMonthly;
  return (
    <div className="space-y-1 border-t pt-2 text-sm">
      <div className="flex justify-between gap-2 text-muted-foreground">
        <span>Plan {summary.planName ?? ''}</span>
        <span className="shrink-0 whitespace-nowrap tabular-nums">
          {formatEur(summary.planMonthly)}
        </span>
      </div>
      {summary.addonsMonthly > 0 && (
        <div className="flex justify-between gap-2 text-muted-foreground">
          <span>Extras</span>
          <span className="shrink-0 whitespace-nowrap tabular-nums">
            {formatEur(summary.addonsMonthly)}
          </span>
        </div>
      )}
      {coupon && (
        <div className="flex justify-between gap-2 text-green-700 dark:text-green-400">
          <span>
            Cupón {coupon.code}
            {coupon.endsAt ? ` (hasta el ${formatDate(coupon.endsAt)})` : ''}
          </span>
          <span className="shrink-0 whitespace-nowrap tabular-nums">
            −{formatEur(coupon.discountMonthly)}
          </span>
        </div>
      )}
      <div className="flex justify-between gap-2 font-semibold">
        <span>
          Total mensual{coupon ? ' (con el cupón)' : ' (plan + extras)'}
          {plusVat ? ' + IVA' : ', IVA incl.'}
        </span>
        <span className="shrink-0 whitespace-nowrap tabular-nums">{formatEur(total)}</span>
      </div>
      {plusVat && summary.totalMonthlyToCharge != null && (
        <p className="text-right text-xs text-muted-foreground">
          Con IVA: {formatEur(summary.totalMonthlyToCharge)} al mes
        </p>
      )}
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-3">
      <span className="text-muted-foreground">{label}</span>
      <span>{value}</span>
    </div>
  );
}

/** La domiciliación SEPA de un plan, con su asterisco y la nota de los tramos. */
function SepaPlanNote({
  included,
  tiers,
}: {
  included: boolean;
  tiers: NonNullable<TenantSelfAddonsDto['sepaTiers']>;
}) {
  return (
    <div className="space-y-1 text-xs text-muted-foreground">
      <p className="flex items-center gap-1.5">
        <Check className="size-3.5 shrink-0 text-green-600 dark:text-green-400" />
        {sepaPlanFeatureLine(included ? 'included' : 'addon', tiers.bands)}
      </p>
      <p className="leading-relaxed">{included ? tiers.noteIncluded : tiers.noteAddon}</p>
    </div>
  );
}
