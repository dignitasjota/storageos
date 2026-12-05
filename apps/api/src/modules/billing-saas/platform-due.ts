import {
  chargeCycleFor,
  computeSubscriptionCharge,
  type ChargeLineAddonInput,
  type ChargeExtraUnitsInput,
} from '@storageos/shared';

import { amountToCharge, type PlatformPricing } from './platform-pricing';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Tope de cuotas que se cuentan como deuda (tres años). */
const MAX_PERIODS = 36;

/**
 * Suma meses a una fecha en UTC sin desbordar el fin de mes (31 ene + 1 mes →
 * 28/29 feb, no 3 mar). Para series, calcular siempre desde la fecha inicial
 * (`addMonthsUtc(first, i * step)`) y no encadenar: 31 → 28 → 28.
 */
export function addMonthsUtc(date: Date, months: number): Date {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + months;
  const target = new Date(
    Date.UTC(
      y,
      m,
      1,
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
      date.getUTCMilliseconds(),
    ),
  );
  const lastDay = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(date.getUTCDate(), lastDay));
  return target;
}

/**
 * Desde cuándo debe el tenant. En pago manual, SEPA y tarjeta de Redsys, el
 * fin del periodo pagado. En Stripe, el periodo ya avanzó al del cobro que
 * falló: se debe desde su inicio (más el crédito de pagos manuales). Lo usan
 * el escalado de impagos y los cobros pendientes del panel admin, para que
 * los dos cuenten los mismos días.
 */
export function subscriptionDueDate(sub: {
  billingMode: string;
  stripeSubscriptionId: string | null;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  manualExtensionDays: number;
}): Date {
  if (sub.billingMode === 'stripe' && sub.stripeSubscriptionId) {
    return new Date(sub.currentPeriodStart.getTime() + sub.manualExtensionDays * DAY_MS);
  }
  return sub.currentPeriodEnd;
}

/**
 * Cuotas vencidas sin pagar desde `since`: una por cada inicio de periodo que
 * ya ha llegado. Con Stripe es siempre una (la factura que reintenta Stripe).
 */
export function periodsOwed(
  since: Date,
  now: Date,
  stepMonths: number,
  chargedByStripe: boolean,
): number {
  if (chargedByStripe || now < since) return 1;
  let n = 1;
  while (n < MAX_PERIODS && addMonthsUtc(since, n * stepMonths) <= now) n++;
  return n;
}

/**
 * Tenants suspendidos por impago (a mano con ese motivo, o por el escalado).
 * Solo esos los reactiva un cobro: una suspensión a mano por otro motivo la
 * levanta el super admin.
 */
export const SUSPENDED_FOR_NONPAYMENT = {
  status: 'suspended' as const,
  churnReason: 'nonpayment',
};

// ============================================================================
// Deuda y ciclo de una suscripción: una sola definición.
//
// La usan Cobros pendientes, el estado de cuenta de la ficha, «Hoy», «En
// riesgo», la lista de Tenants, el calendario, la previsión, el correo de
// impago, el pago con tarjeta (Redsys) y la remesa SEPA. Antes había tres
// cálculos distintos (y el ciclo se deducía de la duración del periodo, que con
// pago a mano no significa nada): las cifras no cuadraban entre pantallas.
// ============================================================================

export type SubscriptionCycle = 'monthly' | 'yearly';

/**
 * Ciclo de la cuota: el guardado en la suscripción. La remesa SEPA y el cobro
 * automático de Redsys cobran siempre la cuota mensual. Con el plan, un anual
 * de un plan sin precio anual (o por trastero) es mensual (decisión 8: antes
 * la cuota anual salía a 0 y la cuenta dejaba de deber).
 */
export function effectiveCycle(
  sub: {
    billingMode: string;
    billingCycle?: string | null;
  },
  plan?: { priceYearly: unknown; includedUnits?: number | null } | null,
): SubscriptionCycle {
  if (sub.billingMode === 'sepa' || sub.billingMode === 'redsys') return 'monthly';
  if (sub.billingCycle !== 'yearly') return 'monthly';
  if (!plan) return 'yearly';
  return chargeCycleFor(
    { priceYearly: Number(plan.priceYearly ?? 0), includedUnits: plan.includedUnits ?? null },
    'yearly',
  );
}

/** Meses que cubre una cuota de ese ciclo. */
export function cycleMonths(cycle: SubscriptionCycle): number {
  return cycle === 'yearly' ? 12 : 1;
}

/** Intentos del cobro automático con la tarjeta guardada por periodo. */
export const REDSYS_AUTO_CHARGE_MAX_ATTEMPTS = 3;

/**
 * Un cobro automático sin respuesta del banco pasado este tiempo se revisa a
 * mano (se avisa al super admin). Nunca se reintenta a ciegas: podría estar
 * cobrado.
 */
export const REDSYS_UNANSWERED_AFTER_MS = 48 * 3_600_000;

/**
 * Los intentos del cobro automático que cuentan para el cobro que toca: los
 * del periodo (desde un día antes del vencimiento) posteriores al último
 * cobro ya registrado. Con varias cuotas debidas, cada cobro registrado
 * empieza otra cuenta (antes los cobrados gastaban intentos y la tarea se
 * paraba con cuotas pendientes). Un cobro hecho pero aún sin registrar cuenta
 * como `paid_unregistered`: no se vuelve a cobrar, se reintenta el registro.
 */
export function currentRedsysAttempts<
  T extends { status: string; createdAt: Date; paymentId?: string | null },
>(orders: T[]): (T & { status: string })[] {
  const sorted = [...orders].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const registered = sorted.findIndex((o) => o.status === 'paid' && !!o.paymentId);
  const current = registered >= 0 ? sorted.slice(0, registered) : sorted;
  return current.map((o) =>
    o.status === 'paid' && !o.paymentId ? { ...o, status: 'paid_unregistered' } : o,
  );
}

export interface DueAddonInput {
  id: string;
  name: string;
  priceMonthly: unknown;
  quantity: number;
  billingMode: string | null;
  nextChargeAt: Date | null;
  suspendedAt: Date | null;
  /** Cancelado con meses sin pagar (la fila sigue hasta que se cobre o se condone). */
  cancelledAt?: Date | null;
  /**
   * Baja programada al final del mes pagado: ningún mes que empiece desde ese
   * día se cobra. En la cuota (SEPA o Redsys), si además tiene `nextChargeAt`
   * es lo que debe aparte (contratado después de la última cuota o pagado por
   * adelantado hasta antes de la baja): se cobra aparte hasta la baja y ya no
   * entra en la cuota.
   */
  cancelAt?: Date | null;
  /** Extra de la plataforma (trasteros de más, tramo de domiciliaciones SEPA): va siempre con la cuota. */
  isSystem: boolean;
  /**
   * Es el de los trasteros de más (lleva el cupón con el plan). false en el
   * tramo de domiciliaciones SEPA (un extra más: sin cupón). Sin indicar, el
   * extra de la plataforma es el de los trasteros de más.
   */
  extraUnits?: boolean;
}

/**
 * Cupón asignado a la suscripción (`tenant_subscriptions.coupon_*`). Descuenta
 * la cuota del plan durante `months` meses desde `startsAt` (null = desde la
 * primera cuota sin pagar; `months` null = siempre). Desactivarlo o que
 * caduque no lo quita a quien ya lo tiene (decisión 4).
 */
export interface DueCouponInput {
  code: string;
  couponId: string;
  discountType: string;
  discountValue: number;
  months: number | null;
  startsAt: Date | null;
}

export interface DueSepaItemInput {
  periodCovered: Date;
  itemStatus: string;
  /** Cuotas que cubre el adeudo (las vencidas van juntas). */
  periods?: number;
  /** Cuándo se generó su remesa (para saber qué pasó después de una devolución). */
  createdAt?: Date;
  bouncedAt?: Date | null;
}

export interface DueSepaInput {
  /** Mandato firmado y vigente. */
  mandateSigned: boolean;
  /** Fuera de las remesas (dos devoluciones seguidas): lo vencido es impago. */
  excluded?: boolean;
  /** Adeudos de las remesas: el periodo que cubren y su estado. */
  items: DueSepaItemInput[];
}

/**
 * Cuotas devueltas por el banco que aún no se han vuelto a presentar ni pagar:
 * las de cada devolución tras la que no se ha generado otro adeudo. Se decide
 * por lo que pasó después (no por la fecha de la cuota, que cambia si el cobro
 * empezó en otro día, como al salir de solo lectura).
 */
export function unresolvedBouncedPeriods(items: DueSepaItemInput[]): number {
  let n = 0;
  for (const b of items) {
    if (b.itemStatus !== 'bounced') continue;
    const at = (b.bouncedAt ?? b.createdAt ?? b.periodCovered).getTime();
    const later = items.some(
      (x) =>
        x !== b &&
        (x.itemStatus === 'pending' || x.itemStatus === 'collected') &&
        (x.createdAt ?? x.periodCovered).getTime() > at,
    );
    if (!later) n += Math.max(1, b.periods ?? 1);
  }
  return n;
}

export interface DueRedsysInput {
  /** Tiene la tarjeta guardada para el cobro automático. */
  hasCard: boolean;
  /**
   * Intentos automáticos que cuentan (`currentRedsysAttempts`): `charging`,
   * `failed` o `paid_unregistered` (cobrado y pendiente de registrar).
   */
  attempts: { status: string; createdAt: Date }[];
}

export interface SubscriptionDueInput {
  tenant: {
    status: string;
    billingExempt: boolean;
    deletedAt?: Date | null;
    /** Cuándo salió de la prueba (lo pone la base de datos). */
    trialEndedAt?: Date | null;
    /** Baja programada por el super admin. */
    cancelScheduledAt?: Date | null;
  };
  status: string;
  billingMode: string;
  billingCycle?: string | null;
  stripeSubscriptionId: string | null;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  manualExtensionDays: number;
  cancelAtPeriodEnd?: boolean;
  cancelRequestedAt?: Date | null;
  /**
   * Plan con el precio de ESTA suscripción (el congelado, decisión 6; si no hay,
   * el del catálogo).
   */
  plan: {
    name: string;
    priceMonthly: unknown;
    priceYearly: unknown;
    includedUnits?: number | null;
  };
  addons: DueAddonInput[];
  coupon?: DueCouponInput | null;
  sepa?: DueSepaInput | null;
  redsys?: DueRedsysInput | null;
}

export interface DueLine {
  label: string;
  /** Con IVA si los precios van «+IVA». Un descuento va en negativo. */
  amount: number;
  /**
   * Qué es (para el desglose de la factura): el plan (y los trasteros de más,
   * que van con la cuota) o un extra, con su nombre y cantidad.
   */
  kind?: 'plan' | 'addon';
  name?: string;
  quantity?: number;
}

/** Una cuota vencida sin pagar. */
export interface DueInstallment {
  /** Día en que vencía. */
  date: Date;
  /** Lo que se debe de ella (con el cupón, si le toca). */
  amount: number;
  discount: number;
  /** El adeudo SEPA de esta cuota está en el banco (remesa sin confirmar). */
  inBank: boolean;
  /** Domiciliada con el mandato firmado: espera remesa (no es impago). */
  awaitingRemittance: boolean;
}

/**
 * Cómo se está cobrando lo vencido (si se está cobrando):
 *  - `sepa_bank`: el adeudo está en una remesa sin confirmar.
 *  - `sepa_awaiting_remittance`: domiciliada con el mandato firmado; la
 *    plataforma aún no ha presentado la remesa de ese periodo. No es impago.
 *  - `redsys_charging`: un cobro con la tarjeta guardada esperando al banco
 *    (o cobrado y pendiente de registrar).
 *  - `redsys_unanswered`: ese cobro lleva 48 h sin respuesta; lo resuelve el
 *    super admin. Tampoco es impago.
 *  - `redsys_retrying`: la tarjeta guardada aún tiene intentos por delante.
 */
export type DueCollecting =
  | 'sepa_bank'
  | 'sepa_awaiting_remittance'
  | 'redsys_charging'
  | 'redsys_unanswered'
  | 'redsys_retrying'
  | null;

export interface SubscriptionOverdue {
  /** Desde cuándo debe (la primera cuota sin pagar). */
  since: Date;
  days: number;
  periods: number;
  /** Meses de cada cuota (12 en la anual). */
  periodMonths: number;
  /** Importe de una cuota sin cupón. */
  periodGross: number;
  /** Importe de la primera cuota (con el cupón, si le toca). */
  periodAmount: number;
  installments: DueInstallment[];
  /** Todo lo que debe de la cuota. */
  amount: number;
  /** Lo que es impago: sin lo que está en el banco ni lo que se está cobrando. */
  pendingAmount: number;
  collecting: DueCollecting;
  /** El último adeudo SEPA se devolvió. */
  sepaBounced: boolean;
  /** Intentos automáticos de Redsys de este periodo. */
  redsysAttempts: number;
}

export interface AddonDue {
  id: string;
  name: string;
  /** Importe de un mes. */
  monthly: number;
  nextChargeAt: Date | null;
  /** Meses vencidos sin cobrar (null si está al día). */
  overdue: { since: Date; days: number; periods: number; amount: number } | null;
  /**
   * Suspendido (o cancelado con deuda): su deuda se congeló el día de la
   * suspensión y no sigue sumando; no tiene próximos cobros.
   */
  frozen?: boolean;
  /** Cancelado con meses sin pagar (decisión 9). */
  cancelled?: boolean;
  /** Baja programada: no tiene cobros desde ese día. */
  cancelAt?: Date | null;
}

export interface SubscriptionDue {
  cycle: SubscriptionCycle;
  periodMonths: number;
  /** Se le cobra: ni exento, ni en prueba, ni en solo lectura, ni de baja. */
  charging: boolean;
  /** Lo que lleva una cuota (sin cupón). */
  periodLines: DueLine[];
  periodGross: number;
  /** El cupón asignado (si aún descuenta) y lo que descuenta en la primera cuota. */
  coupon: {
    code: string;
    couponId: string;
    /** Cuotas que aún llevan descuento (null = todas). */
    remainingPeriods: number | null;
    /** Meses de descuento que le quedan desde la primera cuota sin pagar (null = siempre). */
    monthsLeft: number | null;
    /** Cuándo acaba el descuento (null = nunca). */
    endsAt: Date | null;
    discountPerPeriod: number;
  } | null;
  /** Próxima cuota (null si no se le cobra o se va a dar de baja antes). */
  nextCharge: { date: Date; lines: DueLine[]; total: number } | null;
  /** Fecha de la baja pedida, programada o al acabar el periodo de Stripe. */
  cancelAt: Date | null;
  overdue: SubscriptionOverdue | null;
  /** Extras que se cobran aparte (pago a mano), con su deuda. */
  addons: AddonDue[];
  /** Impago total (cuota + extras aparte), sin lo que está en el banco ni en curso. */
  pendingTotal: number;
  /**
   * Las próximas cuotas a cobrar, desde la primera sin pagar (hasta 12). Una
   * cuota puede valer menos que `periodGross`: un extra pagado a mano por
   * adelantado no se vuelve a cobrar con la cuota de SEPA o Redsys hasta que
   * llega su fecha de cobro (`nextChargeAt`).
   */
  chargeSchedule: { date: Date; gross: number; discount: number }[];
}

const round2c = (n: number): number => Math.round(n * 100) / 100;

/**
 * Meses de descuento que quedan a una cuota que empieza en `date` si el cupón
 * acaba en `endsAt` (null = siempre). Medio día de margen por la hora.
 */
export function couponMonthsLeftAt(date: Date, endsAt: Date | null): number | null {
  if (!endsAt) return null;
  let k = 0;
  while (k < 1200 && addMonthsUtc(date, k).getTime() < endsAt.getTime() - DAY_MS / 2) k++;
  return k;
}

/** Fin del descuento de un cupón asignado (null = no acaba). */
export function couponEndsAt(
  coupon: Pick<DueCouponInput, 'months' | 'startsAt'>,
  firstUnpaid: Date,
): Date | null {
  if (coupon.months == null) return null;
  return addMonthsUtc(coupon.startsAt ?? firstUnpaid, coupon.months);
}

function sameDay(a: Date, b: Date): boolean {
  return a.toISOString().slice(0, 10) === b.toISOString().slice(0, 10);
}

/** El tenant está en un estado en el que se le cobra la cuota. */
function isCharging(input: SubscriptionDueInput): boolean {
  return (
    !input.tenant.billingExempt &&
    !input.tenant.deletedAt &&
    input.tenant.status !== 'trial' &&
    input.tenant.status !== 'cancelled' &&
    input.status !== 'trial' &&
    input.status !== 'expired' &&
    input.status !== 'cancelled'
  );
}

/** ¿Debe la cuota? (vencida en pago a mano/SEPA/Redsys o impagada en Stripe). */
function owesSubscription(input: SubscriptionDueInput, now: Date): boolean {
  if (!isCharging(input)) return false;
  if (input.status === 'past_due') return true;
  return (
    input.status === 'active' &&
    input.billingMode !== 'stripe' &&
    input.currentPeriodEnd.getTime() < now.getTime()
  );
}

/**
 * Lo que debe y lo que se le va a cobrar a una suscripción, con IVA según la
 * configuración de precios de la plataforma.
 *  - Ciclo: el guardado (SEPA y Redsys, mensual).
 *  - Cuota: el plan del ciclo y, con ella, los extras que van en el mismo cargo
 *    (Stripe: los de Stripe; SEPA y Redsys: los que no son de Stripe; pago a
 *    mano: los trasteros de más). El cupón vigente descuenta las cuotas que le
 *    quedan.
 *  - Deuda: una cuota por periodo vencido desde el día que debía pagar (con
 *    Stripe, la factura que reintenta Stripe). Lo que está en una remesa SEPA
 *    sin confirmar, lo que espera remesa con el mandato firmado y un cobro de
 *    Redsys sin respuesta se cuentan aparte (no son impago).
 *  - Extras aparte (pago a mano): un mes por cada mes vencido. En prueba o en
 *    solo lectura no se cobran.
 */
export function computeSubscriptionDue(
  input: SubscriptionDueInput,
  now: Date,
  pricing: PlatformPricing,
): SubscriptionDue {
  const cycle = effectiveCycle(input, input.plan);
  const periodMonths = cycleMonths(cycle);
  const method = input.billingMode;
  const charging = isCharging(input);

  // Lo que lleva una cuota: el cálculo único (`computeSubscriptionCharge`,
  // shared) con el plan al precio de esta suscripción, los trasteros de más y
  // los extras que van en el mismo cargo; el cupón solo descuenta el plan.
  const planInput = {
    name: input.plan.name,
    priceMonthly: Number(input.plan.priceMonthly) || 0,
    priceYearly: Number(input.plan.priceYearly) || 0,
    includedUnits: input.plan.includedUnits ?? null,
  };
  /**
   * Extras que van con la cuota. Los que se cobraban a mano y ya están pagados
   * hasta `prepaidUntil` no se vuelven a cobrar con la cuota de SEPA o Redsys
   * hasta esa fecha.
   */
  const withPlan: { a: DueAddonInput; prepaidUntil: Date | null }[] = [];
  for (const a of input.addons) {
    if (a.suspendedAt) continue;
    // Con la baja programada y algo que pagar aparte, va aparte (abajo).
    if (!a.isSystem && a.cancelAt && a.nextChargeAt && (method === 'sepa' || method === 'redsys')) {
      continue;
    }
    const goes =
      method === 'stripe'
        ? a.billingMode === 'stripe'
        : (method === 'sepa' || method === 'redsys' || a.isSystem) && a.billingMode !== 'stripe';
    if (!goes) continue;
    const prepaidUntil =
      (method === 'sepa' || method === 'redsys') && !a.isSystem && a.nextChargeAt
        ? a.nextChargeAt
        : null;
    withPlan.push({ a, prepaidUntil });
  }
  const owes = owesSubscription(input, now);
  /** Primera cuota sin pagar (desde ella empieza el cupón que aún no ha descontado). */
  const firstUnpaid = owes ? subscriptionDueDate(input) : input.currentPeriodEnd;
  const couponIn = input.coupon && Number(input.coupon.discountValue) > 0 ? input.coupon : null;
  const couponEnd = couponIn ? couponEndsAt(couponIn, firstUnpaid) : null;
  /** La cuota de esa fecha (sin los extras ya pagados hasta después; con o sin cupón). */
  const chargeAt = (date: Date | null, withCoupon = true) => {
    const items = withPlan.filter(
      (x) =>
        !(date && x.prepaidUntil && x.prepaidUntil.getTime() > date.getTime() + DAY_MS) &&
        // Dado de baja desde esa fecha: esa cuota ya no lo lleva.
        !(date && x.a.cancelAt && date.getTime() >= x.a.cancelAt.getTime() - DAY_MS / 2),
    );
    // Los trasteros de más van con el plan (y su cupón); el resto de extras de
    // la plataforma (el tramo de domiciliaciones SEPA), como un extra más.
    const unitsItem = items.find((x) => x.a.isSystem && x.a.extraUnits !== false);
    const units: ChargeExtraUnitsInput | null = unitsItem
      ? {
          quantity: unitsItem.a.quantity,
          unitPrice: Number(unitsItem.a.priceMonthly) || 0,
          name: unitsItem.a.name,
        }
      : null;
    const addons: ChargeLineAddonInput[] = [
      ...items.filter((x) => x.a.isSystem && x !== unitsItem),
      ...items.filter((x) => !x.a.isSystem),
    ].map((x) => ({
      id: x.a.id,
      name: x.a.name,
      unitPrice: Number(x.a.priceMonthly) || 0,
      quantity: x.a.quantity,
    }));
    return computeSubscriptionCharge({
      plan: planInput,
      cycle,
      extraUnits: units,
      addons,
      coupon:
        withCoupon && couponIn && date
          ? {
              code: couponIn.code,
              discountType: couponIn.discountType === 'fixed' ? 'fixed' : 'percentage',
              discountValue: Number(couponIn.discountValue),
              monthsLeft: couponMonthsLeftAt(date, couponEnd),
            }
          : null,
      pricing,
    });
  };
  const toLines = (c: ReturnType<typeof computeSubscriptionCharge>): DueLine[] =>
    c.lines.map((l) => ({
      label: l.label,
      amount: l.amount,
      kind: l.kind === 'addon' ? ('addon' as const) : ('plan' as const),
      name: l.name,
      quantity: l.quantity,
    }));
  const full = chargeAt(null, false);
  const periodLines = toLines(full);
  const periodGross = full.gross;
  const grossAt = (date: Date): number => chargeAt(date, false).gross;
  /** Descuento del cupón en la cuota que empieza en esa fecha. */
  const discountAt = (date: Date): number => (couponIn ? chargeAt(date).discount : 0);
  const firstMonthsLeft = couponIn ? couponMonthsLeftAt(firstUnpaid, couponEnd) : null;
  const coupon = couponIn && firstMonthsLeft !== 0 ? couponIn : null;

  // Fecha de la baja (si se va a ir).
  const cancelAt =
    input.tenant.cancelScheduledAt ??
    (input.cancelRequestedAt || input.cancelAtPeriodEnd ? input.currentPeriodEnd : null);

  // ---- cuota vencida
  let overdue: SubscriptionOverdue | null = null;
  if (owes && periodGross > 0) {
    const since = firstUnpaid;
    const chargedByStripe = method === 'stripe' && !!input.stripeSubscriptionId;
    const periods = periodsOwed(since, now, periodMonths, chargedByStripe);
    const sepaItems = input.sepa?.items ?? [];
    const pendingSepa = sepaItems.filter((i) => i.itemStatus === 'pending');
    /** La cuota de esa fecha va en un adeudo pendiente (que puede reunir varias). */
    const inPending = (date: Date): boolean =>
      pendingSepa.some((p) => {
        const n = Math.max(1, p.periods ?? 1);
        if (n === 1) return sameDay(p.periodCovered, date);
        const from = p.periodCovered.toISOString().slice(0, 10);
        const to = addMonthsUtc(p.periodCovered, n).toISOString().slice(0, 10);
        const d = date.toISOString().slice(0, 10);
        return d >= from && d < to;
      });
    // Con el mandato firmado, una cuota que la plataforma aún no ha presentado
    // al banco no es impago; las devueltas (y todo, si salió de las remesas
    // tras dos devoluciones) sí.
    const awaitingOk = method === 'sepa' && !!input.sepa?.mandateSigned && !input.sepa?.excluded;
    let impagoLeft = method === 'sepa' ? unresolvedBouncedPeriods(sepaItems) : 0;
    const installments: DueInstallment[] = [];
    for (let i = 0; i < periods; i++) {
      const date = addMonthsUtc(since, i * periodMonths);
      const gross = grossAt(date);
      const discount = discountAt(date);
      const inBank = method === 'sepa' && inPending(date);
      let awaitingRemittance = false;
      if (!inBank && awaitingOk) {
        if (impagoLeft > 0) impagoLeft--;
        else awaitingRemittance = true;
      }
      installments.push({
        date,
        amount: round2c(gross - discount),
        discount,
        inBank,
        awaitingRemittance,
      });
    }
    const amount = round2c(installments.reduce((s, x) => s + x.amount, 0));
    let collecting: DueCollecting = null;
    let notImpago = installments.filter((x) => x.inBank);
    if (notImpago.length > 0) collecting = 'sepa_bank';
    const awaiting = installments.filter((x) => x.awaitingRemittance);
    if (awaiting.length > 0) {
      if (!collecting) collecting = 'sepa_awaiting_remittance';
      notImpago = [...notImpago, ...awaiting];
    }
    const attempts = input.redsys?.attempts ?? [];
    const failedAttempts = attempts.filter((a) => a.status === 'failed').length;
    if (method === 'redsys' && input.redsys?.hasCard && !collecting) {
      const inFlight = attempts.filter(
        (a) => a.status === 'charging' || a.status === 'paid_unregistered',
      );
      if (inFlight.length > 0) {
        // Sin respuesta del banco (o cobrado sin registrar): no es impago. Pasadas
        // 48 h sin respuesta lo revisa el super admin («cobro sin respuesta»).
        const unanswered = attempts.some(
          (a) =>
            a.status === 'charging' &&
            now.getTime() - a.createdAt.getTime() >= REDSYS_UNANSWERED_AFTER_MS,
        );
        collecting = unanswered ? 'redsys_unanswered' : 'redsys_charging';
        notImpago = installments.slice(0, 1);
      } else if (failedAttempts < REDSYS_AUTO_CHARGE_MAX_ATTEMPTS) {
        // Aún le quedan intentos (o el cobro automático no ha pasado todavía).
        collecting = 'redsys_retrying';
      }
    }
    const notImpagoAmount = round2c(notImpago.reduce((s, x) => s + x.amount, 0));
    overdue = {
      since,
      days: Math.max(0, Math.floor((now.getTime() - since.getTime()) / DAY_MS)),
      periods,
      periodMonths,
      periodGross,
      periodAmount: installments[0]!.amount,
      installments,
      amount,
      pendingAmount: round2c(Math.max(0, amount - notImpagoAmount)),
      collecting,
      sepaBounced: method === 'sepa' && unresolvedBouncedPeriods(sepaItems) > 0,
      redsysAttempts: failedAttempts,
    };
  }

  // ---- próxima cuota
  let nextCharge: SubscriptionDue['nextCharge'] = null;
  if (charging && periodGross > 0) {
    const date = input.currentPeriodEnd;
    const goingAway = cancelAt != null && cancelAt.getTime() <= date.getTime();
    if (!goingAway) {
      // La cuota de esa fecha (el cupón se cuenta por fechas, no por índice).
      const c = chargeAt(date);
      const base = toLines(c);
      const lines =
        c.discount > 0
          ? [...base, { label: `Cupón ${c.couponLine!.name}`, amount: -c.discount }]
          : base;
      nextCharge = { date, lines, total: c.total };
    }
  }

  // ---- extras que se cobran aparte (pago a mano)
  // Un extra suspendido o cancelado con meses sin pagar conserva su deuda
  // (decisión 9): se congela el día de la suspensión y sigue en Cobros
  // pendientes y en el estado de cuenta hasta que se cobre o se condone. En
  // SEPA y Redsys los extras van en la cuota y solo salen aquí con esa deuda.
  const addons: AddonDue[] = [];
  const separately = method !== 'sepa' && method !== 'redsys';
  for (const a of input.addons) {
    if (a.isSystem || a.billingMode === 'stripe') continue;
    const frozenAt = a.suspendedAt;
    // En la cuota, con la baja programada, lo que debe aparte (ver `cancelAt`).
    const separateUntilCancel = !!(a.cancelAt && a.nextChargeAt);
    if (!separately && !frozenAt && !separateUntilCancel) continue;
    const monthly = amountToCharge(Number(a.priceMonthly) * a.quantity, pricing);
    let addonOverdue: AddonDue['overdue'] = null;
    if ((charging || frozenAt) && a.nextChargeAt && monthly > 0) {
      // Un extra contratado en la prueba no se cobra hasta que paga el plan.
      const trialEnd = input.tenant.trialEndedAt;
      const since =
        trialEnd && a.nextChargeAt.getTime() < trialEnd.getTime() ? trialEnd : a.nextChargeAt;
      // Con la baja programada no se cobra ningún mes que empiece desde la baja.
      const until =
        frozenAt ??
        (a.cancelAt && a.cancelAt.getTime() <= now.getTime()
          ? new Date(a.cancelAt.getTime() - 1)
          : now);
      if (since.getTime() <= until.getTime()) {
        const periods = periodsOwed(since, until, 1, false);
        addonOverdue = {
          since,
          days: Math.max(0, Math.floor((now.getTime() - since.getTime()) / DAY_MS)),
          periods,
          amount: round2c(monthly * periods),
        };
      }
    }
    if (frozenAt && !addonOverdue) continue;
    addons.push({
      id: a.id,
      name: a.name,
      monthly,
      nextChargeAt: a.nextChargeAt,
      overdue: addonOverdue,
      ...(frozenAt ? { frozen: true, cancelled: !!a.cancelledAt } : {}),
      ...(a.cancelAt ? { cancelAt: a.cancelAt } : {}),
    });
  }

  const pendingTotal = round2c(
    (overdue?.pendingAmount ?? 0) + addons.reduce((s, a) => s + (a.overdue?.amount ?? 0), 0),
  );
  // Las próximas cuotas, desde la primera sin pagar.
  const chargeSchedule: SubscriptionDue['chargeSchedule'] = [];
  if (periodGross > 0) {
    const first = overdue ? overdue.since : input.currentPeriodEnd;
    for (let i = 0; i < 24; i++) {
      const date = addMonthsUtc(first, i * periodMonths);
      const c = chargeAt(date);
      chargeSchedule.push({ date, gross: c.gross, discount: c.discount });
    }
  }
  return {
    cycle,
    periodMonths,
    charging,
    periodLines,
    periodGross,
    coupon: coupon
      ? {
          code: coupon.code,
          couponId: coupon.couponId,
          remainingPeriods:
            firstMonthsLeft == null ? null : Math.ceil(firstMonthsLeft / periodMonths),
          monthsLeft: firstMonthsLeft,
          endsAt: couponEnd,
          discountPerPeriod: discountAt(firstUnpaid),
        }
      : null,
    nextCharge,
    cancelAt,
    overdue,
    addons,
    pendingTotal,
    chargeSchedule,
  };
}

/**
 * Lo que se cobra por `count` cuotas seguidas desde la primera sin pagar (con
 * el cupón en las que le queden). Lo usan el pago con tarjeta (Redsys) y la
 * remesa SEPA para cobrar lo mismo que dice el panel.
 */
export function chargeForPeriods(
  due: SubscriptionDue,
  count: number,
): { gross: number; discount: number; total: number; couponPeriods: number } {
  const n = Math.max(1, Math.floor(count));
  const couponPeriods = due.coupon ? Math.min(n, due.coupon.remainingPeriods ?? n) : 0;
  const schedule = due.chargeSchedule ?? [];
  if (schedule.length >= n) {
    // Cuota a cuota: un extra pagado por adelantado no entra hasta su fecha.
    const take = schedule.slice(0, n);
    const gross = round2c(take.reduce((s, c) => s + c.gross, 0));
    const discount = round2c(take.reduce((s, c) => s + c.discount, 0));
    return { gross, discount, total: round2c(gross - discount), couponPeriods };
  }
  const gross = round2c(due.periodGross * n);
  const discount = due.coupon ? round2c(due.coupon.discountPerPeriod * couponPeriods) : 0;
  return { gross, discount, total: round2c(gross - discount), couponPeriods };
}
