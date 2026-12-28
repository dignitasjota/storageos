'use client';

import {
  buildFirstPaymentQuote,
  DEFAULT_FIRST_PAYMENT_NEXT_MONTH_FROM_DAY,
  FIRST_PAYMENT_MONTHS,
  firstMonthCents,
  firstMonthPlan,
  rentTax,
  type CouponQuoteDto,
  type CreateContractInput,
  type CustomerDto,
  type FirstPaymentMonths,
  type UnitDto,
} from '@storageos/shared';
import { ArrowLeft, Check, ChevronRight, Loader2, Plus } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { QuickCustomerDialog } from '@/components/customers/quick-customer-dialog';
import { StatusBadge } from '@/components/status-badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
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
import { ApiError } from '@/lib/auth/api';
import { useHasPermission } from '@/lib/auth/hooks';
import { useValidateCoupon } from '@/lib/coupons/hooks';
import { useCreateContract, useCustomer, useReservation } from '@/lib/customers/hooks';
import { localDateString } from '@/lib/dates';
import { useFacilities, useUnit, useUnitTypes, useUnits } from '@/lib/facilities/hooks';
import { formatDate, formatEur, formatNumber } from '@/lib/format';
import { useInsurancePlans } from '@/lib/insurance/hooks';
import { useDebouncedSearch, usePagedList } from '@/lib/pagination';
import { useUnitOffers, useValidatePromotion } from '@/lib/promotions/hooks';
import { useTenantBillingSettings } from '@/lib/tenant-settings/hooks';

type Step = 1 | 2 | 3 | 4;

/** Por qué no vale un código promocional, en palabras. */
const PROMOTION_REJECT: Record<string, string> = {
  not_found: 'No hay ninguna promoción con ese código.',
  inactive: 'Esa promoción está desactivada.',
  expired: 'Esa promoción ha caducado.',
  not_started: 'Esa promoción aún no ha empezado.',
  max_uses_reached: 'Esa promoción ya no tiene usos disponibles.',
  not_for_unit: 'Esa oferta es de otro trastero.',
  not_with_prepay: 'Los meses gratis no se pueden combinar con el pago semestral o anual.',
  duration_too_short:
    'Esa promoción dura menos meses de los que se pagan por adelantado: no se pueden combinar.',
  unit_type: 'Esa promoción no vale para este tipo de trastero.',
  facility: 'Esa promoción no vale en este local.',
  new_customers_only: 'Esa promoción es solo para clientes nuevos.',
  already_used: 'Este inquilino ya ha usado esa promoción.',
};

export default function NewContractWizardPage() {
  const router = useRouter();
  const [step, setStep] = useState<Step>(1);
  const [customer, setCustomer] = useState<CustomerDto | null>(null);
  const [unit, setUnit] = useState<UnitDto | null>(null);
  const [startDate, setStartDate] = useState(localDateString());
  const [endDate, setEndDate] = useState('');
  const [priceMonthly, setPriceMonthly] = useState(0);
  const [discountAmount, setDiscountAmount] = useState(0);
  const [discountReason, setDiscountReason] = useState('');
  const [promotionCode, setPromotionCode] = useState('');
  const [promotionFreeMonths, setPromotionFreeMonths] = useState(0);
  const [depositAmount, setDepositAmount] = useState(0);
  const [depositPaymentMethod, setDepositPaymentMethod] = useState<'online' | 'cash'>('online');
  const [insurancePlanId, setInsurancePlanId] = useState('');
  const [billingIntervalMonths, setBillingIntervalMonths] = useState<1 | 6 | 12>(1);
  const [firstPaymentMonths, setFirstPaymentMonths] = useState<FirstPaymentMonths>(1);
  const [coupon, setCoupon] = useState<CouponQuoteDto | null>(null);
  const [prepayDiscountPct, setPrepayDiscountPct] = useState(0);
  const [autoRenew, setAutoRenew] = useState(true);
  const [cancellationNoticeDays, setCancellationNoticeDays] = useState(15);
  const [irpfRetentionPct, setIrpfRetentionPct] = useState(0);
  const [notes, setNotes] = useState('');
  const [specificConditions, setSpecificConditions] = useState('');

  const create = useCreateContract();
  const unitTypes = useUnitTypes();
  const facilities = useFacilities();
  const insurancePlans = useInsurancePlans(true);

  // Entrada con datos: desde el plano, un inquilino o una reserva a convertir.
  const [prefill, setPrefill] = useState<{
    customerId?: string;
    unitId?: string;
    reservationId?: string;
    facilityId?: string;
    unitTypeId?: string;
    waitlistEntryId?: string;
    unitRequestId?: string;
    /** Fianza que el propietario ya tiene de la cesión que pasa a contrato. */
    cessionDeposit?: number;
    cessionDepositOn?: string;
  }>({});
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    setPrefill({
      ...(q.get('customerId') ? { customerId: q.get('customerId')! } : {}),
      ...(q.get('unitId') ? { unitId: q.get('unitId')! } : {}),
      ...(q.get('reservationId') ? { reservationId: q.get('reservationId')! } : {}),
      ...(q.get('facilityId') ? { facilityId: q.get('facilityId')! } : {}),
      ...(q.get('unitTypeId') ? { unitTypeId: q.get('unitTypeId')! } : {}),
      ...(q.get('waitlistEntryId') ? { waitlistEntryId: q.get('waitlistEntryId')! } : {}),
      ...(q.get('unitRequestId') ? { unitRequestId: q.get('unitRequestId')! } : {}),
      ...(Number(q.get('cessionDeposit')) > 0
        ? { cessionDeposit: Number(q.get('cessionDeposit')) }
        : {}),
      ...(/^\d{4}-\d{2}-\d{2}$/.test(q.get('cessionDepositOn') ?? '')
        ? { cessionDepositOn: q.get('cessionDepositOn')! }
        : {}),
    });
  }, []);
  const reservation = useReservation(prefill.reservationId);
  const prefillCustomer = useCustomer(
    prefill.customerId ?? reservation.data?.customerId ?? undefined,
  );
  const prefillUnit = useUnit(prefill.unitId ?? reservation.data?.unitId);

  function applyUnit(u: UnitDto) {
    setUnit(u);
    setPriceMonthly(u.basePriceMonthly);
    // Fianza del tipo de trastero (como en la reserva online); se puede cambiar.
    setDepositAmount(unitTypes.data?.find((t) => t.id === u.unitTypeId)?.defaultDepositAmount ?? 0);
  }

  useEffect(() => {
    if (prefillCustomer.data && !customer) {
      setCustomer(prefillCustomer.data);
      setStep((s) => (s === 1 ? 2 : s));
    }
  }, [prefillCustomer.data, customer]);
  useEffect(() => {
    if (!prefillUnit.data || unit || !unitTypes.data) return;
    applyUnit(prefillUnit.data);
    const r = reservation.data;
    if (r) {
      setStartDate(localDateString(new Date(r.validFrom)));
      // Una señal sin facturar se trata como la fianza; facturada, se descuenta del alquiler.
      if (r.depositAmount > 0 && !r.depositInvoiceId) setDepositAmount(r.depositAmount);
    }
    // Viene de una cesión con la fianza recibida: se propone como fianza y se
    // deja constancia en las notas (no se marca como cobrada).
    if (prefill.cessionDeposit) {
      setDepositAmount(prefill.cessionDeposit);
      setNotes(
        `Fianza de la cesión: ${formatEur(prefill.cessionDeposit)}${
          prefill.cessionDepositOn ? ` recibida el ${formatDate(prefill.cessionDepositOn)}` : ''
        }.`,
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefillUnit.data, unit, unitTypes.data, reservation.data]);
  useEffect(() => {
    if (customer && unit) setStep((s) => (s === 2 ? 3 : s));
  }, [customer, unit]);
  const preOpeningFacility = unit
    ? facilities.data?.find((f) => f.id === unit.facilityId && f.preOpening)
    : undefined;

  async function submit() {
    if (!customer || !unit) return;
    const input: CreateContractInput = {
      customerId: customer.id,
      unitId: unit.id,
      startDate,
      ...(endDate ? { endDate } : {}),
      billingCycle: 'monthly',
      billingIntervalMonths,
      firstPaymentMonths: billingIntervalMonths === 1 ? firstPaymentMonths : 1,
      ...(coupon?.valid ? { couponCode: coupon.code } : {}),
      prepayDiscountPct: billingIntervalMonths > 1 ? prepayDiscountPct : 0,
      priceMonthly,
      discountAmount,
      ...(discountReason ? { discountReason } : {}),
      ...(promotionCode ? { promotionCode } : {}),
      depositAmount: customer.depositExempt ? 0 : depositAmount,
      depositPaymentMethod,
      ...(insurancePlanId ? { insurancePlanId } : {}),
      autoRenew,
      cancellationNoticeDays,
      ...(irpfRetentionPct > 0 ? { irpfRetentionPct } : {}),
      ...(notes.trim() ? { notes: notes.trim() } : {}),
      ...(specificConditions.trim() ? { specificConditions: specificConditions.trim() } : {}),
      ...(prefill.reservationId ? { reservationId: prefill.reservationId } : {}),
      ...(prefill.waitlistEntryId ? { waitlistEntryId: prefill.waitlistEntryId } : {}),
      ...(prefill.unitRequestId ? { unitRequestId: prefill.unitRequestId } : {}),
    };
    try {
      const created = await create.mutateAsync(input);
      toast.success(`Contrato ${created.contractNumber} creado en borrador.`);
      router.push(`/contracts/${created.id}`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  return (
    <div className="space-y-6 px-4 py-4 sm:px-6 sm:py-6">
      <Button variant="ghost" size="sm" asChild className="-ml-2">
        <Link href="/contracts">
          <ArrowLeft className="mr-1 h-4 w-4" /> Contratos
        </Link>
      </Button>
      <h1 className="text-2xl font-semibold tracking-tight">Nuevo contrato</h1>

      {/* Móvil: paso actual en texto (el stepper con etiquetas no cabe). */}
      <p className="text-sm font-medium sm:hidden">
        Paso {step} de 4 · {['Inquilino', 'Trastero', 'Datos económicos', 'Revisar'][step - 1]}
      </p>
      <div className="flex items-center gap-2 text-sm">
        {[1, 2, 3, 4].map((n) => (
          <div key={n} className="flex items-center gap-1">
            <span
              className={`inline-flex size-6 shrink-0 items-center justify-center rounded-full text-xs ${
                step === n
                  ? 'bg-foreground text-background'
                  : step > n
                    ? 'bg-primary/20 text-primary'
                    : 'bg-muted text-muted-foreground'
              }`}
            >
              {step > n ? <Check className="size-3" /> : n}
            </span>
            <span
              className={`hidden sm:inline ${step >= n ? 'font-medium' : 'text-muted-foreground'}`}
            >
              {['Inquilino', 'Trastero', 'Datos económicos', 'Revisar'][n - 1]}
            </span>
            {n < 4 && <ChevronRight className="size-4 shrink-0 text-muted-foreground sm:ml-2" />}
          </div>
        ))}
      </div>

      {step === 1 && (
        <StepCustomer
          onPick={(c) => {
            setCustomer(c);
            setStep(unit ? 3 : 2);
          }}
        />
      )}
      {step === 2 && customer && (
        <StepUnit
          initialFacilityId={prefill.facilityId}
          unitTypeId={prefill.unitTypeId}
          onBack={() => setStep(1)}
          onPick={(u) => {
            applyUnit(u);
            setStep(3);
          }}
        />
      )}
      {step === 3 && reservation.data && reservation.data.depositAmount > 0 && (
        <p className="rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
          {reservation.data.depositPaid
            ? `La señal de ${formatEur(reservation.data.depositAmount)} ya cobrada se descontará del alquiler de la primera factura.`
            : reservation.data.depositInvoiceId
              ? 'La señal aún no está cobrada: cuando se cobre, se descontará de la siguiente factura.'
              : `La señal de ${formatEur(reservation.data.depositAmount)} no se llegó a facturar: se propone como fianza.`}
        </p>
      )}
      {step === 3 && prefill.cessionDeposit !== undefined && (
        <p className="rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
          Viene de una cesión con una fianza de {formatEur(prefill.cessionDeposit)} que ya tienes
          {prefill.cessionDepositOn ? ` (recibida el ${formatDate(prefill.cessionDepositOn)})` : ''}
          : se propone como fianza del contrato. No se marca como cobrada; si no quieres cobrarla
          otra vez con el primer pago, elige que se paga en el local.
        </p>
      )}
      {step === 3 && preOpeningFacility && (
        <p className="rounded-md border border-sky-200 bg-sky-50 px-3 py-2 text-sm text-sky-900 dark:border-sky-900 dark:bg-sky-950 dark:text-sky-200">
          {preOpeningFacility.name} aún no ha abierto: será una reserva antes de la apertura. El
          alquiler empieza el día que abra, con independencia de la fecha que pongas aquí, y el pago
          por adelantado no se aplica.
        </p>
      )}
      {step === 3 && unit && (
        <StepEconomics
          unitId={unit.id}
          customerId={customer?.id ?? null}
          firstPaymentMonths={firstPaymentMonths}
          coupon={coupon}
          onCoupon={setCoupon}
          startDate={startDate}
          endDate={endDate}
          priceMonthly={priceMonthly}
          discountAmount={discountAmount}
          discountReason={discountReason}
          promotionCode={promotionCode}
          depositAmount={depositAmount}
          depositExempt={customer?.depositExempt ?? false}
          depositPaymentMethod={depositPaymentMethod}
          insurancePlanId={insurancePlanId}
          billingIntervalMonths={billingIntervalMonths}
          prepayDiscountPct={prepayDiscountPct}
          autoRenew={autoRenew}
          cancellationNoticeDays={cancellationNoticeDays}
          irpfRetentionPct={irpfRetentionPct}
          notes={notes}
          specificConditions={specificConditions}
          isBusiness={customer?.customerType === 'business'}
          onChange={(p) => {
            if (p.startDate !== undefined) setStartDate(p.startDate);
            if (p.endDate !== undefined) setEndDate(p.endDate);
            if (p.priceMonthly !== undefined) setPriceMonthly(p.priceMonthly);
            if (p.discountAmount !== undefined) setDiscountAmount(p.discountAmount);
            if (p.discountReason !== undefined) setDiscountReason(p.discountReason);
            if (p.promotionCode !== undefined) {
              setPromotionCode(p.promotionCode);
              setPromotionFreeMonths(p.promotionFreeMonths ?? 0);
            }
            if (p.depositAmount !== undefined) setDepositAmount(p.depositAmount);
            if (p.depositPaymentMethod !== undefined)
              setDepositPaymentMethod(p.depositPaymentMethod);
            if (p.insurancePlanId !== undefined) setInsurancePlanId(p.insurancePlanId);
            if (p.billingIntervalMonths !== undefined)
              setBillingIntervalMonths(p.billingIntervalMonths);
            if (p.prepayDiscountPct !== undefined) setPrepayDiscountPct(p.prepayDiscountPct);
            if (p.firstPaymentMonths !== undefined) setFirstPaymentMonths(p.firstPaymentMonths);
            if (p.autoRenew !== undefined) setAutoRenew(p.autoRenew);
            if (p.cancellationNoticeDays !== undefined)
              setCancellationNoticeDays(p.cancellationNoticeDays);
            if (p.irpfRetentionPct !== undefined) setIrpfRetentionPct(p.irpfRetentionPct);
            if (p.notes !== undefined) setNotes(p.notes);
            if (p.specificConditions !== undefined) setSpecificConditions(p.specificConditions);
          }}
          onBack={() => setStep(2)}
          onNext={() => setStep(4)}
        />
      )}
      {step === 4 && customer && unit && (
        <StepReview
          customer={customer}
          unit={unit}
          startDate={startDate}
          endDate={endDate || null}
          priceMonthly={priceMonthly}
          discountAmount={discountAmount}
          promotionFreeMonths={promotionCode ? promotionFreeMonths : 0}
          preOpening={facilities.data?.find((f) => f.id === unit.facilityId)?.preOpening ?? false}
          depositAmount={customer.depositExempt ? 0 : depositAmount}
          depositPaymentMethod={depositPaymentMethod}
          billingIntervalMonths={billingIntervalMonths}
          prepayDiscountPct={prepayDiscountPct}
          firstPaymentMonths={
            billingIntervalMonths === 1 ? firstPaymentMonths : billingIntervalMonths
          }
          coupon={coupon?.valid ? coupon : null}
          vatRate={
            rentTax(unitTypes.data?.find((t) => t.id === unit.unitTypeId)?.propertyKind).taxRate
          }
          insuranceMonthly={insurancePlans.data?.find((p) => p.id === insurancePlanId) ?? null}
          autoRenew={autoRenew}
          cancellationNoticeDays={cancellationNoticeDays}
          submitting={create.isPending}
          onBack={() => setStep(3)}
          onSubmit={submit}
        />
      )}
    </div>
  );
}

function StepCustomer({ onPick }: { onPick: (c: CustomerDto) => void }) {
  const [creating, setCreating] = useState(false);
  const [search, debounced, setSearch] = useDebouncedSearch();
  const customers = usePagedList<CustomerDto>('customers', '/customers', {
    search: debounced.length >= 2 ? debounced : undefined,
  });
  const list = customers.rows;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Paso 1 · Selecciona el inquilino</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap gap-2">
          <Input
            className="min-w-48 flex-1"
            placeholder="Buscar por nombre, email, documento..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <Button type="button" variant="outline" onClick={() => setCreating(true)}>
            <Plus className="mr-1 size-4" /> Nuevo inquilino
          </Button>
        </div>
        <QuickCustomerDialog open={creating} onOpenChange={setCreating} onCreated={onPick} />
        <ul className="max-h-96 divide-y overflow-y-auto rounded-md border">
          {list.length === 0 && (
            <li className="p-3 text-sm text-muted-foreground">
              {debounced
                ? 'Nadie coincide con la búsqueda.'
                : 'Aún no tienes inquilinos: crea el primero con «Nuevo inquilino».'}
            </li>
          )}
          {list.map((c) => (
            <li
              key={c.id}
              className="flex cursor-pointer items-center justify-between gap-3 p-3 hover:bg-accent"
              onClick={() => onPick(c)}
            >
              <div>
                <p className="font-medium">{c.displayName}</p>
                <p className="text-xs text-muted-foreground">
                  {c.email ?? 'Sin email'} · {c.documentNumber ?? 'Sin documento'}
                </p>
              </div>
              <ChevronRight className="size-4 text-muted-foreground" />
            </li>
          ))}
        </ul>
        {customers.loadMore.hasMore && (
          <Button
            variant="outline"
            size="sm"
            disabled={customers.loadMore.loading}
            onClick={customers.loadMore.onLoadMore}
          >
            {customers.loadMore.loading ? 'Cargando…' : 'Cargar más'}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}

function StepUnit({
  initialFacilityId,
  unitTypeId,
  onBack,
  onPick,
}: {
  initialFacilityId?: string | undefined;
  unitTypeId?: string | undefined;
  onBack: () => void;
  onPick: (u: UnitDto) => void;
}) {
  const facilities = useFacilities();
  const [facilityId, setFacilityId] = useState<string | undefined>(initialFacilityId);
  const units = useUnits({
    ...(facilityId ? { facilityId } : {}),
    ...(unitTypeId ? { unitTypeId } : {}),
    status: 'available',
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Paso 2 · Selecciona el trastero</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <div>
          <Label>Local</Label>
          <select
            className="mt-1 w-full rounded-md border px-3 py-2 text-sm"
            value={facilityId ?? ''}
            onChange={(e) => setFacilityId(e.target.value || undefined)}
          >
            <option value="">Todos los locales</option>
            {(facilities.data ?? []).map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        </div>
        <ul className="max-h-96 divide-y overflow-y-auto rounded-md border">
          {units.isLoading && <li className="p-3 text-sm text-muted-foreground">Cargando...</li>}
          {units.data?.items.length === 0 && (
            <li className="p-3 text-sm text-muted-foreground">
              No hay trasteros disponibles que coincidan.{' '}
              <Link href="/units" className="text-primary hover:underline">
                Ir a Trasteros
              </Link>
            </li>
          )}
          {units.data?.items.map((u) => (
            <li
              key={u.id}
              className="flex cursor-pointer items-center justify-between gap-3 p-3 hover:bg-accent"
              onClick={() => onPick(u)}
            >
              <div>
                <p className="font-medium">{u.code}</p>
                <p className="text-xs text-muted-foreground">
                  {u.facilityName} · {u.floorName} · {u.unitTypeName} · {formatNumber(u.areaM2)} m²
                </p>
              </div>
              <div className="flex items-center gap-3">
                <span className="text-sm tabular-nums">{formatEur(u.basePriceMonthly)}</span>
                <StatusBadge status={u.status} />
              </div>
            </li>
          ))}
        </ul>
        <Button variant="outline" onClick={onBack}>
          Atrás
        </Button>
      </CardContent>
    </Card>
  );
}

function StepEconomics(props: {
  unitId: string;
  customerId: string | null;
  firstPaymentMonths: FirstPaymentMonths;
  coupon: CouponQuoteDto | null;
  onCoupon: (c: CouponQuoteDto | null) => void;
  startDate: string;
  endDate: string;
  priceMonthly: number;
  discountAmount: number;
  discountReason: string;
  promotionCode: string;
  depositAmount: number;
  depositExempt: boolean;
  depositPaymentMethod: 'online' | 'cash';
  insurancePlanId: string;
  billingIntervalMonths: 1 | 6 | 12;
  prepayDiscountPct: number;
  autoRenew: boolean;
  cancellationNoticeDays: number;
  irpfRetentionPct: number;
  notes: string;
  specificConditions: string;
  isBusiness: boolean;
  onChange: (
    p: Partial<{
      specificConditions: string;
      autoRenew: boolean;
      cancellationNoticeDays: number;
      irpfRetentionPct: number;
      notes: string;
      startDate: string;
      endDate: string;
      priceMonthly: number;
      discountAmount: number;
      discountReason: string;
      promotionCode: string;
      /** Meses gratis del código (va siempre con `promotionCode`). */
      promotionFreeMonths: number;
      depositAmount: number;
      depositPaymentMethod: 'online' | 'cash';
      insurancePlanId: string;
      billingIntervalMonths: 1 | 6 | 12;
      prepayDiscountPct: number;
      firstPaymentMonths: FirstPaymentMonths;
    }>,
  ) => void;
  onBack: () => void;
  onNext: () => void;
}) {
  const validate = useValidatePromotion();
  const [codeInput, setCodeInput] = useState(props.promotionCode);
  // Oferta creada a mano para este trastero: se propone, el staff decide si la aplica.
  const offers = useUnitOffers(props.unitId);
  const offer = offers.data?.[0] ?? null;
  const validateCoupon = useValidateCoupon();
  const [couponInput, setCouponInput] = useState(props.coupon?.code ?? '');
  const months =
    props.billingIntervalMonths > 1 ? props.billingIntervalMonths : props.firstPaymentMonths;
  const monthly = Math.max(0, props.priceMonthly - props.discountAmount);

  async function applyCoupon(code: string) {
    const clean = code.trim().toUpperCase();
    if (!clean) {
      props.onCoupon(null);
      return;
    }
    try {
      const res = await validateCoupon.mutateAsync({
        code: clean,
        unitId: props.unitId,
        months,
        monthlyPrice: monthly,
        ...(props.customerId ? { customerId: props.customerId } : {}),
      });
      props.onCoupon(res);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  // Si cambian los meses o la cuota, el cupón se vuelve a comprobar.
  const appliedCode = props.coupon?.code ?? null;
  useEffect(() => {
    if (appliedCode) void applyCoupon(appliedCode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [months, monthly]);

  // Al pasar a pago semestral o anual, una promoción de meses gratis deja de valer.
  const appliedPromotion = props.promotionCode;
  useEffect(() => {
    if (appliedPromotion) void applyCode(appliedPromotion);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.billingIntervalMonths]);

  async function applyCode(override?: string) {
    const code = (override ?? codeInput).trim().toUpperCase();
    if (!code) return;
    if (props.priceMonthly <= 0) {
      toast.error('Indica primero la cuota mensual.');
      return;
    }
    try {
      const res = await validate.mutateAsync({
        code,
        monthlyPrice: props.priceMonthly,
        unitId: props.unitId,
        billingIntervalMonths: props.billingIntervalMonths,
        ...(props.customerId ? { customerId: props.customerId } : {}),
      });
      if (!res.valid) {
        toast.error(PROMOTION_REJECT[res.reason ?? ''] ?? 'Código no aplicable.');
        props.onChange({ promotionCode: '', discountAmount: 0, discountReason: '' });
        return;
      }
      props.onChange({
        promotionCode: code,
        promotionFreeMonths: res.freeMonths ?? 0,
        discountAmount: res.discountAmount,
        discountReason: `Promoción ${res.code}`,
      });
      if (res.durationMonths) {
        toast.success(
          `Descuento de ${formatEur(res.discountAmount)}/mes ${
            res.durationMonths === 1 ? 'el primer mes' : `los ${res.durationMonths} primeros meses`
          }; después vuelve solo a su precio.`,
        );
      } else if (res.freeMonths && res.freeMonths > 0) {
        toast.success(
          `${res.freeMonths === 1 ? 'El primer mes completo saldrá' : `Los ${res.freeMonths} primeros meses completos saldrán`} a 0 €; los días sueltos se cobran.`,
        );
      } else {
        toast.success(`Descuento aplicado: ${formatEur(res.discountAmount)}/mes.`);
      }
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
      props.onChange({ promotionCode: '' });
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Paso 3 · Fechas y precio</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <Label>Fecha de inicio</Label>
            <Input
              type="date"
              value={props.startDate}
              onChange={(e) => props.onChange({ startDate: e.target.value })}
            />
          </div>
          <div>
            <Label>Fecha de finalización (opcional)</Label>
            <Input
              type="date"
              value={props.endDate}
              onChange={(e) => props.onChange({ endDate: e.target.value })}
            />
          </div>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <Label>Cuota mensual (€)</Label>
            <Input
              type="number"
              step="0.01"
              value={props.priceMonthly}
              onChange={(e) => props.onChange({ priceMonthly: Number(e.target.value) })}
            />
          </div>
          <div>
            <Label>Descuento (€)</Label>
            <Input
              type="number"
              step="0.01"
              value={props.discountAmount}
              disabled={!!props.coupon?.valid}
              onChange={(e) => props.onChange({ discountAmount: Number(e.target.value) })}
            />
            {props.coupon?.valid && (
              <p className="mt-1 text-xs text-muted-foreground">
                No se combina con el cupón aplicado.
              </p>
            )}
          </div>
          <div>
            <Label>Fianza (€)</Label>
            <Input
              type="number"
              step="0.01"
              value={props.depositExempt ? 0 : props.depositAmount}
              disabled={props.depositExempt}
              onChange={(e) => props.onChange({ depositAmount: Number(e.target.value) })}
            />
            {props.depositExempt && (
              <p className="mt-1 text-xs text-muted-foreground">Inquilino sin fianza.</p>
            )}
          </div>
          {!props.depositExempt && props.depositAmount > 0 && (
            <div>
              <Label>Cobro de la fianza</Label>
              <Select
                value={props.depositPaymentMethod}
                onValueChange={(v) =>
                  props.onChange({ depositPaymentMethod: v as 'online' | 'cash' })
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="online">Con la 1ª factura (online)</SelectItem>
                  <SelectItem value="cash">En el local (efectivo o TPV)</SelectItem>
                </SelectContent>
              </Select>
              {props.depositPaymentMethod === 'cash' && (
                <p className="mt-1 text-xs text-muted-foreground">
                  El inquilino paga online solo el alquiler y recibe el acceso; la fianza queda
                  pendiente hasta que registres el cobro en la ficha del contrato.
                </p>
              )}
            </div>
          )}
        </div>
        <div>
          <Label>Motivo del descuento (opcional)</Label>
          <Input
            value={props.discountReason}
            onChange={(e) => props.onChange({ discountReason: e.target.value })}
          />
        </div>
        <div>
          <Label>Código promocional (opcional)</Label>
          <div className="flex gap-2">
            <Input
              placeholder="VERANO20"
              value={codeInput}
              disabled={!!props.coupon?.valid}
              onChange={(e) => setCodeInput(e.target.value.toUpperCase())}
            />
            <Button
              type="button"
              variant="outline"
              onClick={() => void applyCode()}
              disabled={validate.isPending || !codeInput.trim()}
            >
              {validate.isPending ? 'Aplicando...' : 'Aplicar'}
            </Button>
          </div>
          {props.promotionCode && (
            <p className="mt-1 text-xs text-green-600">Código {props.promotionCode} aplicado.</p>
          )}
          {offer && props.promotionCode !== offer.code && (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
              <span>
                Este trastero tiene una oferta: {offer.freeMonths}{' '}
                {offer.freeMonths === 1 ? 'mes gratis' : 'meses gratis'} (código {offer.code}, hasta
                el {formatDate(offer.validUntil)}).
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={validate.isPending}
                onClick={() => {
                  setCodeInput(offer.code);
                  void applyCode(offer.code);
                }}
              >
                Aplicar oferta
              </Button>
            </div>
          )}
        </div>
        <InsuranceSelect
          value={props.insurancePlanId}
          onChange={(v) => props.onChange({ insurancePlanId: v })}
        />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {props.billingIntervalMonths === 1 && (
            <div>
              <Label>Primer pago</Label>
              <Select
                value={String(props.firstPaymentMonths)}
                onValueChange={(v) =>
                  props.onChange({ firstPaymentMonths: Number(v) as FirstPaymentMonths })
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {FIRST_PAYMENT_MONTHS.map((m) => (
                    <SelectItem key={m} value={String(m)}>
                      {m === 1 ? '1 mes' : `${m} meses por adelantado`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="mt-1 text-xs text-muted-foreground">Después se factura cada mes.</p>
            </div>
          )}
          <div>
            <Label>Cupón (opcional)</Label>
            <div className="flex gap-2">
              <Input
                placeholder="TRESXDOS"
                value={couponInput}
                disabled={!!props.promotionCode}
                onChange={(e) => setCouponInput(e.target.value.toUpperCase())}
              />
              {props.coupon ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setCouponInput('');
                    props.onCoupon(null);
                  }}
                >
                  Quitar
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void applyCoupon(couponInput)}
                  disabled={
                    validateCoupon.isPending ||
                    !couponInput.trim() ||
                    !!props.promotionCode ||
                    props.discountAmount > 0
                  }
                >
                  {validateCoupon.isPending ? 'Comprobando...' : 'Aplicar'}
                </Button>
              )}
            </div>
            {props.promotionCode ? (
              <p className="mt-1 text-xs text-muted-foreground">
                No se combina con un código promocional.
              </p>
            ) : (
              props.discountAmount > 0 &&
              !props.coupon && (
                <p className="mt-1 text-xs text-muted-foreground">
                  No se combina con un descuento manual: déjalo a 0 para aplicar un cupón.
                </p>
              )
            )}
            {props.coupon &&
              (props.coupon.valid ? (
                <p className="mt-1 text-xs text-green-600">
                  Cupón {props.coupon.code}:{' '}
                  {props.coupon.freeMonths > 0
                    ? `${props.coupon.freeMonths} ${props.coupon.freeMonths === 1 ? 'mes gratis' : 'meses gratis'}`
                    : `−${formatEur(props.coupon.discountAmount)}`}{' '}
                  en el primer pago.
                </p>
              ) : (
                <p className="mt-1 text-xs text-destructive">{props.coupon.message}</p>
              ))}
          </div>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <Label>Preaviso de baja (días)</Label>
            <Input
              type="number"
              min={0}
              max={365}
              value={props.cancellationNoticeDays}
              onChange={(e) => props.onChange({ cancellationNoticeDays: Number(e.target.value) })}
            />
          </div>
          {props.isBusiness && (
            <div>
              <Label>Retención de IRPF (%)</Label>
              <Input
                type="number"
                min={0}
                max={50}
                value={props.irpfRetentionPct}
                onChange={(e) => props.onChange({ irpfRetentionPct: Number(e.target.value) })}
              />
            </div>
          )}
        </div>
        <label className="flex items-center gap-2 text-sm">
          <Checkbox
            checked={props.autoRenew}
            onCheckedChange={(v) => props.onChange({ autoRenew: v === true })}
          />
          Renovar solo al llegar a la fecha de fin, por el mismo plazo
        </label>
        <div>
          <Label htmlFor="new-specific-conditions">
            Condiciones específicas de este contrato (opcional)
          </Label>
          <Textarea
            id="new-specific-conditions"
            rows={3}
            maxLength={5000}
            value={props.specificConditions}
            onChange={(e) => props.onChange({ specificConditions: e.target.value })}
          />
          <p className="mt-1 text-xs text-muted-foreground">
            Van en el contrato que firma el inquilino, después de las condiciones generales. Por
            ejemplo: «Si el local no está abierto el 1 de marzo, el inquilino puede cancelar sin
            coste». Tras la firma ya no se cambian.
          </p>
        </div>
        <div>
          <Label>Notas internas</Label>
          <Textarea
            rows={2}
            value={props.notes}
            onChange={(e) => props.onChange({ notes: e.target.value })}
          />
        </div>
        {/* Prepago: facturar de una vez varios meses con descuento. */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <Label>Facturación</Label>
            <Select
              value={String(props.billingIntervalMonths)}
              onValueChange={(v) =>
                props.onChange({ billingIntervalMonths: Number(v) as 1 | 6 | 12 })
              }
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="1">Mensual</SelectItem>
                <SelectItem value="6">Semestral (prepago 6 meses)</SelectItem>
                <SelectItem value="12">Anual (prepago 12 meses)</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {props.billingIntervalMonths > 1 && (
            <div>
              <Label>Descuento por prepago (%)</Label>
              <Input
                type="number"
                step="1"
                min={0}
                max={90}
                value={props.prepayDiscountPct}
                onChange={(e) => props.onChange({ prepayDiscountPct: Number(e.target.value) })}
              />
            </div>
          )}
        </div>
        <div className="rounded-md bg-muted/40 px-3 py-2 text-sm">
          {props.billingIntervalMonths > 1 ? (
            (() => {
              const effMonthly = Math.max(0, props.priceMonthly - props.discountAmount);
              const months = props.billingIntervalMonths;
              const gross = effMonthly * months;
              const net = gross * (1 - props.prepayDiscountPct / 100);
              const saving = gross - net;
              return (
                <>
                  Prepago {months === 12 ? 'anual' : 'semestral'}: paga{' '}
                  <strong className="tabular-nums">{formatEur(net)}</strong> por adelantado
                  {saving > 0 && (
                    <span className="text-green-600">
                      {' '}
                      (ahorra {formatEur(saving)} vs {formatEur(gross)} mensual)
                    </span>
                  )}
                  <span className="text-muted-foreground"> · el seguro se prorratea aparte</span>
                </>
              );
            })()
          ) : props.firstPaymentMonths > 1 || props.coupon?.valid ? (
            (() => {
              const gross = monthly * props.firstPaymentMonths;
              const discount = props.coupon?.valid ? props.coupon.discountAmount : 0;
              return (
                <>
                  Primer pago ({props.firstPaymentMonths}{' '}
                  {props.firstPaymentMonths === 1 ? 'mes' : 'meses'}):{' '}
                  <strong className="tabular-nums">{formatEur(gross - discount)}</strong> sin IVA
                  {discount > 0 && (
                    <span className="text-green-600"> (−{formatEur(discount)} de cupón)</span>
                  )}
                  <span className="text-muted-foreground">
                    {' '}
                    · después {formatEur(monthly)}/mes · el seguro aparte
                  </span>
                </>
              );
            })()
          ) : (
            <>
              Cuota efectiva mensual:{' '}
              <strong className="tabular-nums">
                {formatEur(Math.max(0, props.priceMonthly - props.discountAmount))}
              </strong>
              <span className="text-muted-foreground">
                {' '}
                (el seguro se factura como línea aparte)
              </span>
            </>
          )}
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={props.onBack}>
            Atrás
          </Button>
          <Button
            onClick={props.onNext}
            disabled={
              props.priceMonthly <= 0 ||
              props.discountAmount > props.priceMonthly ||
              (!!props.endDate && props.endDate < props.startDate)
            }
          >
            Siguiente
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function StepReview(props: {
  customer: CustomerDto;
  unit: UnitDto;
  startDate: string;
  endDate: string | null;
  priceMonthly: number;
  discountAmount: number;
  promotionFreeMonths: number;
  preOpening: boolean;
  depositAmount: number;
  depositPaymentMethod: 'online' | 'cash';
  billingIntervalMonths: 1 | 6 | 12;
  prepayDiscountPct: number;
  firstPaymentMonths: number;
  coupon: CouponQuoteDto | null;
  vatRate: number;
  insuranceMonthly: { monthlyPrice: number; taxRate: number } | null;
  autoRenew: boolean;
  cancellationNoticeDays: number;
  submitting: boolean;
  onBack: () => void;
  onSubmit: () => void;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Paso 4 · Revisar y crear</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
          <div>
            <dt className="text-muted-foreground">Inquilino</dt>
            <dd className="font-medium">{props.customer.displayName}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Trastero</dt>
            <dd className="font-medium">
              {props.unit.facilityName} · {props.unit.code}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Inicio</dt>
            <dd>{formatDate(props.startDate)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Fin</dt>
            <dd>{props.endDate ? formatDate(props.endDate) : 'Sin fecha'}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Renovación y preaviso</dt>
            <dd>
              {props.autoRenew ? 'Se renueva sola' : 'Sin renovación automática'} ·{' '}
              {props.cancellationNoticeDays} días de preaviso
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Cuota mensual</dt>
            <dd className="tabular-nums">{formatEur(props.priceMonthly)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Descuento</dt>
            <dd className="tabular-nums">{formatEur(props.discountAmount)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Fianza</dt>
            <dd className="tabular-nums">
              {formatEur(props.depositAmount)}
              {props.depositAmount > 0 && props.depositPaymentMethod === 'cash' && (
                <span className="text-muted-foreground"> · en el local</span>
              )}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Facturación</dt>
            <dd>
              {props.billingIntervalMonths === 1
                ? 'Mensual'
                : `${props.billingIntervalMonths === 12 ? 'Anual' : 'Semestral'} (prepago${
                    props.prepayDiscountPct > 0 ? ` −${props.prepayDiscountPct}%` : ''
                  })`}
            </dd>
          </div>
          {props.billingIntervalMonths === 1 && props.firstPaymentMonths > 1 && (
            <div>
              <dt className="text-muted-foreground">Primer pago</dt>
              <dd>{props.firstPaymentMonths} meses por adelantado (después, mensual)</dd>
            </div>
          )}
          {props.coupon?.valid && (
            <div>
              <dt className="text-muted-foreground">Cupón</dt>
              <dd>
                {props.coupon.code} ·{' '}
                {props.coupon.freeMonths > 0
                  ? `${props.coupon.freeMonths} ${props.coupon.freeMonths === 1 ? 'mes gratis' : 'meses gratis'}`
                  : `−${formatEur(props.coupon.discountAmount)} en el primer pago`}
              </dd>
            </div>
          )}
          <div>
            <dt className="text-muted-foreground">Cuota efectiva</dt>
            <dd className="text-lg font-semibold tabular-nums">
              {formatEur(Math.max(0, props.priceMonthly - props.discountAmount))}
            </dd>
          </div>
        </dl>
        <FirstPaymentBox {...props} />
        <div className="rounded-md border border-yellow-300/40 bg-yellow-50 p-3 text-sm dark:bg-yellow-950/30">
          El contrato se creará en estado <strong>borrador</strong>. El precio quedará{' '}
          <em>congelado</em> al firmar y solo se podrá cambiar con un evento dedicado.
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={props.onBack}>
            Atrás
          </Button>
          <Button onClick={props.onSubmit} disabled={props.submitting}>
            {props.submitting && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            Crear borrador
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function InsuranceSelect({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const plans = useInsurancePlans(true);
  if ((plans.data ?? []).length === 0) return null;
  return (
    <div>
      <Label>Seguro / protección (opcional)</Label>
      <Select value={value || 'none'} onValueChange={(v) => onChange(v === 'none' ? '' : v)}>
        <SelectTrigger>
          <SelectValue placeholder="Sin seguro" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="none">Sin seguro</SelectItem>
          {(plans.data ?? []).map((p) => (
            <SelectItem key={p.id} value={p.id}>
              {p.name} · {formatEur(p.monthlyPrice)}/mes
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/** Lo que paga el inquilino al empezar, con IVA (como en la reserva online). */
function FirstPaymentBox(props: {
  startDate: string;
  priceMonthly: number;
  discountAmount: number;
  promotionFreeMonths: number;
  preOpening: boolean;
  depositAmount: number;
  depositPaymentMethod: 'online' | 'cash';
  billingIntervalMonths: 1 | 6 | 12;
  prepayDiscountPct: number;
  firstPaymentMonths: number;
  coupon: CouponQuoteDto | null;
  vatRate: number;
  insuranceMonthly: { monthlyPrice: number; taxRate: number } | null;
}) {
  const canRead = useHasPermission('settings:read');
  const settings = useTenantBillingSettings(canRead);
  // El mismo cálculo que la primera factura: con un mes, los días que quedan del
  // de entrada y, desde el día que fije el negocio, también el mes siguiente.
  const nextMonthFromDay = settings.data
    ? settings.data.firstPaymentNextMonthFromDay
    : DEFAULT_FIRST_PAYMENT_NEXT_MONTH_FROM_DAY;
  const months = props.preOpening ? 1 : props.firstPaymentMonths;
  const prorated =
    !props.preOpening && !props.coupon?.valid && props.billingIntervalMonths === 1 && months === 1;
  const plan =
    prorated && props.startDate ? firstMonthPlan(props.startDate, nextMonthFromDay) : null;
  const monthly = Math.max(0, props.priceMonthly - props.discountAmount);
  const prepay =
    props.billingIntervalMonths > 1 ? (monthly * months * props.prepayDiscountPct) / 100 : 0;
  const insuranceCents = Math.round((props.insuranceMonthly?.monthlyPrice ?? 0) * 100);
  const insuranceBase = plan
    ? firstMonthCents(insuranceCents, plan).total
    : insuranceCents * months;
  const insuranceWithVat =
    Math.round(insuranceBase * (1 + (props.insuranceMonthly?.taxRate ?? 0) / 100)) / 100;
  const quote = buildFirstPaymentQuote({
    monthlyPrice: monthly,
    months,
    vatRate: props.vatRate,
    discountAmount: props.coupon?.valid ? props.coupon.discountAmount : prepay,
    freeMonths: props.coupon?.valid ? props.coupon.freeMonths : 0,
    deposit: props.depositPaymentMethod === 'online' ? props.depositAmount : 0,
    insuranceWithVat,
    prorated,
    preOpening: props.preOpening,
    firstMonth: plan,
    promotionFreeMonths: props.promotionFreeMonths,
    coupon: null,
  });
  const fm = quote.firstMonth;
  return (
    <div className="rounded-md border bg-muted/30 p-3 text-sm">
      <p className="font-medium">Primer pago</p>
      <dl className="mt-1 space-y-0.5">
        <div className="flex justify-between">
          <dt className="text-muted-foreground">
            {fm && fm.days < fm.daysInMonth
              ? `Alquiler del ${formatDate(fm.periodStart)} al ${formatDate(fm.periodEnd)} (IVA incl.)`
              : `Alquiler de ${months} ${months === 1 ? 'mes' : 'meses'} (IVA incl.)`}
          </dt>
          <dd className="tabular-nums">{formatEur(quote.rentTotalWithVat)}</dd>
        </div>
        {insuranceWithVat > 0 && (
          <div className="flex justify-between">
            <dt className="text-muted-foreground">Seguro (IVA incl.)</dt>
            <dd className="tabular-nums">{formatEur(insuranceWithVat)}</dd>
          </div>
        )}
        {props.depositAmount > 0 && (
          <div className="flex justify-between">
            <dt className="text-muted-foreground">
              Fianza{props.depositPaymentMethod === 'cash' ? ' (se paga en el local)' : ''}
            </dt>
            <dd className="tabular-nums">{formatEur(props.depositAmount)}</dd>
          </div>
        )}
        <div className="flex justify-between border-t pt-1 font-medium">
          <dt>Total al empezar</dt>
          <dd className="tabular-nums">{formatEur(quote.totalToPay)}</dd>
        </div>
      </dl>
      {fm && fm.days < fm.daysInMonth && (
        <p className="mt-1 text-xs text-muted-foreground">
          Los {fm.days} {fm.days === 1 ? 'día' : 'días'} que quedan del mes de entrada, en
          proporción{fm.includesNextMonth ? ', más el mes siguiente completo' : ''}.
        </p>
      )}
      {props.promotionFreeMonths > 0 && (
        <p className="mt-1 text-xs text-muted-foreground">
          {fm?.freeMonth
            ? 'El mes completo de este pago sale gratis por la promoción.'
            : `${
                props.promotionFreeMonths === 1
                  ? 'El primer mes completo'
                  : `Los ${props.promotionFreeMonths} primeros meses completos`
              }${fm ? '' : ' después de este pago'} (en las facturas siguientes), gratis.`}
        </p>
      )}
    </div>
  );
}
