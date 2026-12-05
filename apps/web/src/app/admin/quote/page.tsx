'use client';

import {
  QUOTE_OFFER_STATUS_LABELS,
  quoteCouponDurationText,
  resolvePlanFeatures,
  type AdminQuoteDto,
  type PlatformQuoteOfferDto,
  type QuoteOfferStatus,
  type SendAdminQuoteInput,
  type TenantFeature,
} from '@storageos/shared';
import { Loader2, Minus, Plus, Send } from 'lucide-react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import {
  useAdminAddons,
  useAdminQuote,
  useAdminQuoteStart,
  useAdminSubscriptionPlans,
  useAdminTenants,
  useCreateApproval,
  useQuoteOffers,
  useSendAdminQuote,
  useSetQuoteOfferStatus,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDate, formatEur } from '@/lib/format';

const eur = (n: number) => formatEur(n);
/** Tope de la pantalla cuando el extra no tiene cantidad máxima. */
const QTY_CAP = 50;

/**
 * Simulador de cuota: elige plan, extras, ciclo y cupón y ve el importe con
 * el IVA (el mismo cálculo que el cobro). Con un tenant elegido (`?tenantId=` o
 * con el buscador) parte de lo que tiene hoy —plan, ciclo, trasteros, extras con
 * su precio y cupón— y la vista previa es exactamente lo que se le enviará.
 * `&plan=<slug>` cambia el plan por el que se le quiere proponer.
 */
export default function QuotePage() {
  return (
    <Suspense fallback={null}>
      <QuoteSimulator />
    </Suspense>
  );
}

function QuoteSimulator() {
  const params = useSearchParams();
  const initialTenantId = params.get('tenantId');
  // `?plan=<slug>` (desde los candidatos de Adopción) propone ese plan.
  const initialPlanSlug = params.get('plan');
  const plans = useAdminSubscriptionPlans({ assignable: true });
  const catalog = useAdminAddons();
  const calc = useAdminQuote();
  const send = useSendAdminQuote();
  const canEdit = useIsSuperadmin();

  const [planId, setPlanId] = useState('');
  const [cycle, setCycle] = useState<'monthly' | 'yearly'>('monthly');
  const [qty, setQty] = useState<Record<string, number>>({});
  const [coupon, setCoupon] = useState('');
  const [units, setUnits] = useState('');
  /** Clientes domiciliados (mandatos SEPA activos): el tramo de la domiciliación. */
  const [mandates, setMandates] = useState('');
  const [quote, setQuote] = useState<AdminQuoteDto | null>(null);
  const [calcError, setCalcError] = useState<string | null>(null);
  const [tenant, setTenant] = useState<{ id: string; name: string } | null>(
    initialTenantId ? { id: initialTenantId, name: '' } : null,
  );
  const [tenantSearch, setTenantSearch] = useState('');
  const [message, setMessage] = useState('');
  const [followup, setFollowup] = useState('7');

  // Con un tenant (de la URL o del buscador): su cuota de hoy como punto de partida.
  const start = useAdminQuoteStart(tenant?.id ?? null);
  const [prefilledFor, setPrefilledFor] = useState<string | null>(null);
  const [firstPrefill, setFirstPrefill] = useState(true);
  useEffect(() => {
    const s = start.data;
    if (!s || !plans.data || prefilledFor === s.tenantId) return;
    // El plan de `?plan=` solo en el primer arranque; después, el suyo.
    const wanted =
      firstPrefill && initialPlanSlug
        ? plans.data.find((p) => p.slug === initialPlanSlug)?.id
        : null;
    setPlanId(wanted ?? s.planId ?? '');
    setCycle(s.cycle);
    setQty(Object.fromEntries(s.addons.map((a) => [a.addonId, a.quantity])));
    setUnits(String(s.units));
    setMandates(s.sepaMandates != null ? String(s.sepaMandates) : '');
    setCoupon('');
    setTenant({ id: s.tenantId, name: s.tenantName });
    setPrefilledFor(s.tenantId);
    setFirstPrefill(false);
  }, [start.data, plans.data, prefilledFor, firstPrefill, initialPlanSlug]);

  // Plan por defecto: el primero de pago.
  useEffect(() => {
    if (!planId && !tenant && plans.data?.length) {
      setPlanId((plans.data.find((p) => p.priceMonthly > 0) ?? plans.data[0])!.id);
    }
  }, [planId, tenant, plans.data]);

  const selectedPlan = (plans.data ?? []).find((p) => p.id === planId);
  const perUnitPlan = selectedPlan?.includedUnits != null;
  const noYearly = !!selectedPlan && (perUnitPlan || !(selectedPlan.priceYearly > 0));
  // Los suyos que ya no están en el catálogo se siguen ofreciendo (los paga).
  const ownedList = useMemo(() => start.data?.addons ?? [], [start.data]);
  const owned = new Map(ownedList.map((a) => [a.addonId, a]));
  const addons = (catalog.data ?? []).filter(
    (a) =>
      !a.isSystem &&
      (a.isActive || owned.has(a.id)) &&
      (a.planSlugs.length === 0 || (!!selectedPlan && a.planSlugs.includes(selectedPlan.slug))),
  );
  const dropped = ownedList.filter((o) => !addons.some((a) => a.id === o.addonId));
  // Clave estable (la lista se recalcula en cada render).
  const allowedKey = addons
    .map((a) => a.id)
    .sort()
    .join(',');
  // Sin precio anual (o por trastero) solo se paga cada mes.
  useEffect(() => {
    if (noYearly && cycle === 'yearly') setCycle('monthly');
  }, [noYearly, cycle]);

  const input = useMemo(
    () => ({
      planId,
      cycle,
      // Solo los extras que se pueden tener en el plan elegido.
      addons: Object.entries(qty)
        .filter(([id, n]) => n > 0 && allowedKey.split(',').includes(id))
        .map(([addonId, quantity]) => ({ addonId, quantity })),
      ...(coupon.trim() ? { couponCode: coupon.trim() } : {}),
      ...(units.trim() !== '' && Number(units) >= 0 ? { units: Math.floor(Number(units)) } : {}),
      ...(mandates.trim() !== '' && Number(mandates) >= 0
        ? { sepaMandates: Math.floor(Number(mandates)) }
        : {}),
      ...(tenant ? { tenantId: tenant.id } : {}),
    }),
    [planId, cycle, qty, coupon, units, mandates, allowedKey, tenant],
  );

  // Recalcula al cambiar algo (con una pequeña espera por el cupón).
  const { mutateAsync } = calc;
  useEffect(() => {
    if (!planId) return;
    const t = setTimeout(() => {
      mutateAsync(input)
        .then((q) => {
          setQuote(q);
          setCalcError(null);
        })
        .catch((err: unknown) => {
          setQuote(null);
          setCalcError(
            err instanceof ApiError ? err.body.message : 'No se pudo calcular. Inténtalo de nuevo.',
          );
        });
    }, 250);
    return () => clearTimeout(t);
  }, [input, planId, mutateAsync]);

  const [debounced, setDebounced] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setDebounced(tenantSearch.trim()), 250);
    return () => clearTimeout(t);
  }, [tenantSearch]);
  const search = useAdminTenants(debounced.length >= 2 ? { search: debounced } : {});
  const found = debounced.length >= 2 ? (search.data?.pages[0]?.items ?? []).slice(0, 6) : [];
  const planFeatures = selectedPlan ? resolvePlanFeatures(selectedPlan) : [];
  const vatMode = plans.data?.[0]?.pricesIncludeVat === false ? '+ IVA' : 'IVA incl.';

  async function doSend() {
    if (!tenant || send.isPending) return;
    try {
      const res = await send.mutateAsync({
        tenantId: tenant.id,
        input: {
          ...input,
          ...(message.trim() ? { message: message.trim() } : {}),
          followupDays: Number(followup),
        },
      });
      toast.success(
        `Propuesta enviada a ${res.recipients} ${res.recipients === 1 ? 'persona' : 'personas'}.`,
      );
      setMessage('');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo enviar.');
    }
  }

  if (plans.isError || catalog.isError) {
    return (
      <div className="px-4 py-4 sm:px-6 sm:py-6">
        <AdminError
          message="No se pudieron cargar los planes o los extras."
          onRetry={() => {
            void plans.refetch();
            void catalog.refetch();
          }}
        />
      </div>
    );
  }

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Simulador de cuota</h1>
        <p className="text-sm text-muted-foreground">
          Plan, extras, ciclo y cupón: el importe al momento, calculado igual que el cobro. Con un
          tenant elegido parte de lo que tiene hoy y se le puede enviar como propuesta.
        </p>
      </div>

      <div className="grid gap-4 lg:grid-cols-[1fr_380px]">
        <Card>
          <CardContent className="space-y-5 p-4 sm:p-6">
            {start.isError && (
              <p className="text-sm text-destructive">
                No se pudo cargar la cuota de este tenant.{' '}
                <button type="button" className="underline" onClick={() => void start.refetch()}>
                  Reintentar
                </button>
              </p>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label>Plan</Label>
                <Select value={planId} onValueChange={setPlanId}>
                  <SelectTrigger>
                    <SelectValue placeholder={plans.isLoading ? 'Cargando…' : 'Elige un plan'} />
                  </SelectTrigger>
                  <SelectContent>
                    {(plans.data ?? []).map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.name} · {eur(p.priceMonthly)}/mes
                        {p.priceYearly > 0 ? ` · ${eur(p.priceYearly)}/año` : ''} · {vatMode}
                        {!p.isPublic ? ' · oculto' : ''}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label>Ciclo</Label>
                <div className="flex gap-1 rounded-md border p-1">
                  {(['monthly', 'yearly'] as const).map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setCycle(c)}
                      disabled={c === 'yearly' && noYearly}
                      aria-pressed={cycle === c}
                      title={
                        c === 'yearly' && noYearly
                          ? perUnitPlan
                            ? 'Este plan se paga por trastero cada mes'
                            : 'Este plan no tiene precio anual'
                          : undefined
                      }
                      className={`flex-1 rounded px-3 py-1.5 text-sm disabled:cursor-not-allowed disabled:opacity-50 ${
                        cycle === c
                          ? 'bg-primary text-primary-foreground'
                          : 'text-muted-foreground hover:bg-accent'
                      }`}
                    >
                      {c === 'monthly' ? 'Mensual' : 'Anual'}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="space-y-1">
              <Label htmlFor="quote-mandates">Clientes domiciliados (SEPA)</Label>
              <Input
                id="quote-mandates"
                type="number"
                min={0}
                className="w-32"
                value={mandates}
                onChange={(e) => setMandates(e.target.value)}
                placeholder="0"
              />
              <p className="text-xs text-muted-foreground">
                Mandatos SEPA activos de sus inquilinos. Cuenta si el plan incluye la domiciliación
                o eliges el extra: calcula su tramo (no se cobra por remesa ni por recibo).
              </p>
            </div>

            {selectedPlan?.includedUnits != null && (
              <div className="space-y-1">
                <Label htmlFor="quote-units">Trasteros</Label>
                <Input
                  id="quote-units"
                  type="number"
                  min={0}
                  max={selectedPlan.maxUnits ?? undefined}
                  className="w-32"
                  value={units}
                  onChange={(e) => setUnits(e.target.value)}
                  placeholder="0"
                />
                <p className="text-xs text-muted-foreground">
                  Incluye {selectedPlan.includedUnits}; cada uno más,{' '}
                  {eur(selectedPlan.extraUnitPrice ?? 0)} al mes
                  {selectedPlan.maxUnits != null
                    ? `; hasta ${selectedPlan.maxUnits.toLocaleString('es-ES')}`
                    : ''}
                  . Solo pago mensual.
                </p>
              </div>
            )}

            <div className="space-y-2">
              <Label>Extras</Label>
              {catalog.isLoading ? (
                <Loader2 className="size-4 animate-spin text-muted-foreground" />
              ) : addons.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No hay extras que se puedan añadir a este plan.
                </p>
              ) : (
                <ul className="divide-y rounded-md border">
                  {addons.map((a) => {
                    const n = qty[a.id] ?? 0;
                    const inPlan = !!a.feature && planFeatures.includes(a.feature as TenantFeature);
                    const max = Math.min(a.maxQuantity ?? QTY_CAP, QTY_CAP);
                    const mine = owned.get(a.id);
                    const set = (v: number) =>
                      setQty((q) => ({ ...q, [a.id]: Math.max(0, Math.min(max, v)) }));
                    return (
                      <li
                        key={a.id}
                        className="flex items-center justify-between gap-3 px-3 py-2 text-sm"
                      >
                        <span className="min-w-0">
                          <span className={n > 0 ? 'font-medium' : ''}>{a.name}</span>{' '}
                          <span className="text-xs text-muted-foreground">
                            {eur(mine?.unitPrice ?? a.priceMonthly)}/mes
                            {mine ? ' (el suyo)' : ''}
                          </span>
                          {!a.isActive && (
                            <span className="block text-xs text-muted-foreground">
                              Retirado del catálogo: lo conserva a su precio.
                            </span>
                          )}
                          {inPlan && (
                            <span className="block text-xs text-amber-700 dark:text-amber-400">
                              Ya lo incluye el plan elegido: no se cobra ni se contrata.
                            </span>
                          )}
                        </span>
                        <span className="flex items-center gap-1">
                          <Button
                            variant="outline"
                            size="icon"
                            className="size-7"
                            onClick={() => set(n - 1)}
                            aria-label={`Quitar ${a.name}`}
                            disabled={n === 0}
                          >
                            <Minus className="size-3.5" />
                          </Button>
                          <span className="w-6 text-center tabular-nums">{n}</span>
                          <Button
                            variant="outline"
                            size="icon"
                            className="size-7"
                            onClick={() => set(n + 1)}
                            disabled={(inPlan && n === 0) || n >= max}
                            aria-label={`Añadir ${a.name}`}
                            title={n >= max ? `Como mucho ${max}` : undefined}
                          >
                            <Plus className="size-3.5" />
                          </Button>
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
              {dropped.length > 0 && (
                <p className="text-xs text-amber-700 dark:text-amber-400">
                  {dropped.map((d) => d.name).join(', ')}: no se pueden tener en el plan elegido; se
                  le darían de baja.
                </p>
              )}
            </div>

            <div className="space-y-1 sm:max-w-xs">
              <Label htmlFor="quote-coupon">Cupón (opcional)</Label>
              <Input
                id="quote-coupon"
                value={coupon}
                onChange={(e) => setCoupon(e.target.value.toUpperCase())}
                placeholder={start.data?.couponCode ?? 'FUNDADOR40'}
                className="font-mono"
              />
              {quote?.couponError && (
                <p className="text-xs text-destructive">{quote.couponError}</p>
              )}
              {start.data?.couponCode && !coupon.trim() && (
                <p className="text-xs text-muted-foreground">
                  Tiene asignado {start.data.couponCode}: se tiene en cuenta si vale para el plan
                  elegido (lo conserva al aceptar).
                </p>
              )}
            </div>
          </CardContent>
        </Card>

        <div className="space-y-4">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center justify-between text-base">
                Resultado
                {calc.isPending && (
                  <Loader2 className="size-4 animate-spin text-muted-foreground" />
                )}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 text-sm">
              {calcError ? (
                <p className="text-destructive">{calcError}</p>
              ) : !quote ? (
                <p className="text-muted-foreground">{planId ? 'Calculando…' : 'Elige un plan.'}</p>
              ) : (
                <QuoteResult quote={quote} />
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">Enviar como propuesta</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3 text-sm">
              {tenant ? (
                <div className="flex items-center justify-between gap-2 rounded-md border px-3 py-2">
                  <Link
                    href={`/admin/tenants/${tenant.id}`}
                    className="font-medium hover:underline"
                  >
                    {tenant.name || 'Cargando…'}
                  </Link>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setTenant(null);
                      setPrefilledFor(null);
                    }}
                  >
                    Cambiar
                  </Button>
                </div>
              ) : (
                <div className="space-y-1">
                  <Input
                    value={tenantSearch}
                    onChange={(e) => setTenantSearch(e.target.value)}
                    placeholder="Busca el tenant…"
                    aria-label="Buscar el tenant"
                  />
                  {found.length > 0 && (
                    <ul className="divide-y rounded-md border">
                      {found.map((t) => (
                        <li key={t.id}>
                          <button
                            type="button"
                            className="w-full px-3 py-2 text-left hover:bg-accent"
                            onClick={() => {
                              setTenant({ id: t.id, name: t.name });
                              setTenantSearch('');
                            }}
                          >
                            {t.name} <span className="text-xs text-muted-foreground">{t.slug}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  <p className="text-xs text-muted-foreground">
                    Al elegirlo, el simulador parte de lo que tiene hoy.
                  </p>
                </div>
              )}
              <Textarea
                rows={3}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder="Mensaje (opcional, va al principio del correo)"
                aria-label="Mensaje de la propuesta"
              />
              <Select value={followup} onValueChange={setFollowup}>
                <SelectTrigger aria-label="Seguimiento">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="0">Sin seguimiento</SelectItem>
                  <SelectItem value="3">Seguimiento a los 3 días</SelectItem>
                  <SelectItem value="7">Seguimiento a los 7 días</SelectItem>
                  <SelectItem value="14">Seguimiento a los 14 días</SelectItem>
                </SelectContent>
              </Select>
              <Button
                className="w-full"
                onClick={() => void doSend()}
                disabled={
                  !tenant ||
                  !quote ||
                  !!quote.couponError ||
                  !!calcError ||
                  calc.isPending ||
                  send.isPending ||
                  !canEdit
                }
              >
                {send.isPending ? (
                  <Loader2 className="mr-1.5 size-4 animate-spin" />
                ) : (
                  <Send className="mr-1.5 size-4" />
                )}
                Enviar propuesta
              </Button>
              {!canEdit && (
                <RequestOfferApproval
                  tenantId={tenant?.id ?? null}
                  disabled={
                    !tenant || !quote || !!quote.couponError || !!calcError || calc.isPending
                  }
                  input={{
                    ...input,
                    ...(message.trim() ? { message: message.trim() } : {}),
                    followupDays: Number(followup),
                  }}
                />
              )}
            </CardContent>
          </Card>
        </div>
      </div>
      <QuoteOffersCard tenantId={tenant?.id ?? null} />
    </div>
  );
}

/**
 * El rol soporte no envía propuestas: pide aprobación (mejora 3). Un super
 * admin la aprueba en «Hoy» o en la ficha del tenant y sale en su nombre.
 */
function RequestOfferApproval({
  tenantId,
  input,
  disabled,
}: {
  tenantId: string | null;
  input: SendAdminQuoteInput;
  disabled: boolean;
}) {
  const create = useCreateApproval();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">
        Con el rol de soporte puedes simular; para enviarla, pide aprobación a un superadmin (sale
        en su nombre cuando la apruebe).
      </p>
      {open ? (
        <div className="space-y-2">
          <Textarea
            rows={2}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Por qué hace falta (lo lee quien aprueba)"
            aria-label="Motivo de la solicitud"
          />
          <div className="flex gap-2">
            <Button
              size="sm"
              disabled={!tenantId || reason.trim().length < 3 || create.isPending}
              onClick={async () => {
                if (!tenantId) return;
                try {
                  await create.mutateAsync({
                    tenantId,
                    reason: reason.trim(),
                    request: { action: 'send_quote_offer', payload: input },
                  });
                  toast.success('Solicitud enviada: un superadmin la revisará.');
                  setOpen(false);
                  setReason('');
                } catch (err) {
                  toast.error(err instanceof ApiError ? err.body.message : 'No se pudo pedir.');
                }
              }}
            >
              Pedir aprobación
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
              Cancelar
            </Button>
          </div>
        </div>
      ) : (
        <Button
          variant="outline"
          className="w-full"
          disabled={disabled}
          onClick={() => setOpen(true)}
        >
          Pedir aprobación para enviarla
        </Button>
      )}
    </div>
  );
}

/** Desglose del resultado (lo mismo que llega en el correo). */
function QuoteResult({ quote }: { quote: AdminQuoteDto }) {
  return (
    <>
      <ul className="space-y-1">
        {quote.lines.map((l) => (
          <li
            key={l.label}
            className={`flex justify-between gap-2 ${l.kind === 'included' ? 'text-muted-foreground' : ''}`}
          >
            <span>{l.label}</span>
            <span className="tabular-nums">{eur(l.amount)}</span>
          </li>
        ))}
        {quote.discount > 0 && (
          <li className="flex justify-between gap-2 text-emerald-700 dark:text-emerald-400">
            <span>
              Cupón {quote.couponCode}
              {quote.couponAssigned ? ' (el suyo)' : ''} ·{' '}
              {quoteCouponDurationText(quote.couponMonths)}
            </span>
            <span className="tabular-nums">−{eur(quote.discount)}</span>
          </li>
        )}
      </ul>
      <div className="space-y-1 border-t pt-2 text-muted-foreground">
        <div className="flex justify-between">
          <span>Base</span>
          <span className="tabular-nums">{eur(quote.base)}</span>
        </div>
        <div className="flex justify-between">
          <span>IVA ({quote.taxRate} %)</span>
          <span className="tabular-nums">{eur(quote.vat)}</span>
        </div>
      </div>
      <div className="flex items-baseline justify-between border-t pt-2">
        <span className="font-medium">Total {quote.cycle === 'yearly' ? 'al año' : 'al mes'}</span>
        <span className="text-xl font-semibold tabular-nums">{eur(quote.total)}</span>
      </div>
      {quote.cycle === 'yearly' && (
        <p className="text-xs text-muted-foreground">
          {eur(quote.monthlyEquivalent)} al mes
          {quote.yearlySaving ? ` · ahorra ${eur(quote.yearlySaving)} frente a mensual` : ''}
        </p>
      )}
      {quote.totalAfterCoupon != null && (
        <p className="text-xs text-muted-foreground">
          Cuando se acabe el descuento: {eur(quote.totalAfterCoupon)}{' '}
          {quote.cycle === 'yearly' ? 'al año' : 'al mes'}.
        </p>
      )}
      {quote.units != null && (
        <p className="text-xs text-muted-foreground">
          Calculado con {quote.units.toLocaleString('es-ES')} trasteros.
        </p>
      )}
      {quote.sepaMandates && (
        <div className="space-y-0.5 text-xs text-muted-foreground">
          <p>
            Domiciliación SEPA: {quote.sepaMandates.summary}
            {quote.sepaMandates.amount > 0
              ? ` · suplemento ${eur(quote.sepaMandates.amount)} al mes`
              : ''}
            .
          </p>
          <p>{quote.sepaMandates.note}</p>
        </div>
      )}
      {quote.warnings.map((w) => (
        <p key={w} className="text-xs text-amber-700 dark:text-amber-400">
          {w}
        </p>
      ))}
      <p className="text-xs text-muted-foreground">
        Precios de la plataforma {quote.pricesIncludeVat ? 'con IVA incluido' : '+ IVA'}.
      </p>
    </>
  );
}

const STATUS_FILTERS: { value: 'all' | QuoteOfferStatus; label: string }[] = [
  { value: 'all', label: 'Todas' },
  { value: 'sent', label: 'Enviadas' },
  { value: 'accepted', label: 'Aceptadas' },
  { value: 'rejected', label: 'Rechazadas' },
  { value: 'expired', label: 'Caducadas' },
  { value: 'superseded', label: 'Sustituidas' },
];
const PAGE = 50;

/** Propuestas enviadas: estado, apertura, conversión y marcar aceptada o rechazada. */
function QuoteOffersCard({ tenantId }: { tenantId: string | null }) {
  const offers = useQuoteOffers(tenantId ?? undefined);
  const setStatus = useSetQuoteOfferStatus();
  const canEdit = useIsSuperadmin();
  const [filter, setFilter] = useState<'all' | QuoteOfferStatus>('all');
  const [shown, setShown] = useState(PAGE);

  if (offers.isError) {
    return (
      <Card>
        <CardContent className="p-0">
          <AdminError
            message="No se pudieron cargar las propuestas."
            onRetry={() => void offers.refetch()}
          />
        </CardContent>
      </Card>
    );
  }
  const data = offers.data;
  if (!data || (data.items.length === 0 && data.stats.sent === 0)) return null;
  const items = data.items.filter((o) => filter === 'all' || o.status === filter);

  async function mark(id: string, status: 'sent' | 'accepted' | 'rejected') {
    try {
      await setStatus.mutateAsync({ id, status });
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  return (
    <Card>
      <CardHeader className="space-y-2 pb-2">
        <CardTitle className="text-base">
          Propuestas enviadas{tenantId ? ' a este tenant' : ''}
        </CardTitle>
        <p className="text-xs text-muted-foreground">
          Últimos 90 días: {data.stats.sent} enviadas · {data.stats.accepted} aceptadas ·{' '}
          {data.stats.rejected} rechazadas · {data.stats.expired} caducadas
          {data.stats.conversionPct != null && ` · conversión ${data.stats.conversionPct} %`}. Se
          aceptan cuando el tenant pulsa «Aceptar la propuesta» en Suscripción o contrata
          exactamente lo propuesto; al enviar otra al mismo tenant, la anterior queda sustituida.
        </p>
        <div className="flex flex-wrap gap-1">
          {STATUS_FILTERS.map((f) => (
            <Button
              key={f.value}
              size="sm"
              variant={filter === f.value ? 'default' : 'outline'}
              className="h-7 text-xs"
              aria-pressed={filter === f.value}
              onClick={() => {
                setFilter(f.value);
                setShown(PAGE);
              }}
            >
              {f.label}
            </Button>
          ))}
        </div>
      </CardHeader>
      <CardContent className="divide-y p-0">
        {items.length === 0 && (
          <p className="px-4 py-3 text-sm text-muted-foreground">Ninguna con este estado.</p>
        )}
        {items.slice(0, shown).map((o) => (
          <OfferRow
            key={o.id}
            o={o}
            canEdit={canEdit}
            busy={setStatus.isPending}
            onMark={(s) => void mark(o.id, s)}
          />
        ))}
        {items.length > shown && (
          <div className="p-3 text-center">
            <Button size="sm" variant="outline" onClick={() => setShown((n) => n + PAGE)}>
              Ver más ({items.length - shown})
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function OfferRow({
  o,
  canEdit,
  busy,
  onMark,
}: {
  o: PlatformQuoteOfferDto;
  canEdit: boolean;
  busy: boolean;
  onMark: (s: 'sent' | 'accepted' | 'rejected') => void;
}) {
  const open = o.status === 'sent';
  return (
    <div className="flex flex-col gap-2 px-4 py-2 text-sm sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        {o.tenantId ? (
          <Link href={`/admin/tenants/${o.tenantId}`} className="font-medium hover:underline">
            {o.tenantName}
          </Link>
        ) : (
          <Link href={`/admin/leads?lead=${o.leadId}`} className="font-medium hover:underline">
            {o.leadName ?? 'Lead'} <span className="font-normal">(lead, sin cuenta)</span>
          </Link>
        )}
        <span className="ml-2 text-muted-foreground">
          {o.planName} · {o.cycle === 'yearly' ? 'anual' : 'mensual'}
          {o.couponCode
            ? ` · ${o.couponCode} (${quoteCouponDurationText(o.couponMonths)})`
            : ''} · {eur(o.total)}
        </span>
        <p className="text-xs text-muted-foreground">
          {formatDate(o.createdAt)}
          {o.superAdminName ? ` · ${o.superAdminName}` : ''}
          {o.openedAt
            ? ` · abierta ${o.openCount} ${o.openCount === 1 ? 'vez' : 'veces'} (última ${formatDate(o.lastOpenedAt ?? o.openedAt)})`
            : ' · sin abrir'}
          {open && o.expiresAt ? ` · vale hasta el ${formatDate(o.expiresAt)}` : ''}
          {open && o.reminderSentAt ? ' · recordada' : ''}
        </p>
        {open && o.invalidLabel && (
          <p className="text-xs text-amber-700 dark:text-amber-400">
            Ya no se puede aceptar: {o.invalidLabel.charAt(0).toLowerCase()}
            {o.invalidLabel.slice(1)}. Envíale otra.
          </p>
        )}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <Badge
          variant="outline"
          className={
            o.status === 'accepted'
              ? 'text-emerald-700 dark:text-emerald-400'
              : o.status === 'sent'
                ? ''
                : 'text-muted-foreground'
          }
        >
          {QUOTE_OFFER_STATUS_LABELS[o.status]}
        </Badge>
        {open && (
          <Button
            size="sm"
            variant="ghost"
            className="h-7 text-xs"
            onClick={() => {
              void navigator.clipboard.writeText(o.acceptUrl);
              toast.success('Enlace copiado.');
            }}
          >
            Copiar enlace
          </Button>
        )}
        {canEdit && open && (
          <Button
            size="sm"
            variant="outline"
            className="h-7 text-xs"
            disabled={busy}
            onClick={() => onMark('rejected')}
          >
            Rechazada
          </Button>
        )}
        {canEdit && (o.status === 'accepted' || o.status === 'rejected') && (
          <Button
            size="sm"
            variant="ghost"
            className="h-7 text-xs"
            disabled={busy}
            onClick={() => onMark('sent')}
          >
            Deshacer
          </Button>
        )}
      </div>
    </div>
  );
}
