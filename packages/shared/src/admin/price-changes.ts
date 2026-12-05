import { z } from 'zod';

import { addDaysYmd } from '../contracts/pre-opening';
import { TenantFeatures, type TenantFeature } from '../features';

// ============================================================================
// Cambios de precio del catálogo con fecha de entrada en vigor (mejora 5 de
// «Catálogo y precios», 2026-12-04) y el impacto de editar un plan.
//
// El precio de un plan va congelado en cada suscripción (decisión 6) y el de un
// extra en su fila: cambiar el catálogo solo vale para las altas. Para llevar
// el precio del catálogo también a quienes ya lo tienen, el super admin programa
// un cambio con fecha, al menos 30 días después (para avisar con tiempo y que
// el tenant pueda darse de baja antes si no está de acuerdo). Al programarlo se
// fija la lista de afectados y se les avisa por correo; una tarea diaria lo
// aplica ese día (también en Stripe).
// ============================================================================

/** Días mínimos entre programar un cambio de precio y su entrada en vigor. */
export const PRICE_CHANGE_MIN_DAYS = 30;

const YMD = /^\d{4}-\d{2}-\d{2}$/;

/** El primer día en que puede entrar en vigor un cambio programado hoy. */
export function earliestPriceChangeDate(todayYmd: string): string {
  return addDaysYmd(todayYmd, PRICE_CHANGE_MIN_DAYS);
}

/** ¿Es una fecha válida (existe) y respeta el preaviso mínimo? */
export function priceChangeDateProblem(date: string, todayYmd: string): string | null {
  if (!YMD.test(date) || addDaysYmd(date, 0) !== date) return 'La fecha no es válida.';
  if (date < earliestPriceChangeDate(todayYmd)) {
    return `El cambio tiene que entrar en vigor al menos ${PRICE_CHANGE_MIN_DAYS} días después de avisar: el ${earliestPriceChangeDate(todayYmd)} como pronto.`;
  }
  return null;
}

/**
 * Lo que aporta al mes sin IVA un precio de lista (como el MRR): el anual
 * entre 12, por la cantidad. Con «IVA incluido» se quita el IVA.
 */
export function listPriceMonthlyNet(args: {
  monthly: number;
  yearly?: number | null;
  cycle: 'monthly' | 'yearly';
  quantity?: number;
  includeVat: boolean;
  taxRate: number;
}): number {
  const per =
    args.cycle === 'yearly' && Number(args.yearly ?? 0) > 0
      ? Number(args.yearly) / 12
      : Number(args.monthly);
  const gross = per * (args.quantity ?? 1);
  const net = args.includeVat ? gross / (1 + args.taxRate / 100) : gross;
  return Math.round(net * 100) / 100;
}

/**
 * `plan` y `addon`: llevar el precio del catálogo a quien ya lo tiene.
 * `sepa_tiers`: empezar a aplicar los tramos de domiciliaciones SEPA a las
 * cuentas que ya tenían SEPA (su precio estaba congelado sin ellos).
 */
export const PriceChangeKindEnum = z.enum(['plan', 'addon', 'sepa_tiers']);
export type PriceChangeKind = z.infer<typeof PriceChangeKindEnum>;

/** Vista previa: a quién afectaría llevar el precio del catálogo a los actuales. */
export const PriceChangePreviewSchema = z.object({
  kind: PriceChangeKindEnum,
  itemId: z.string().uuid(),
});
export type PriceChangePreviewInput = z.infer<typeof PriceChangePreviewSchema>;

export const SchedulePriceChangeSchema = z.object({
  kind: PriceChangeKindEnum,
  itemId: z.string().uuid(),
  /** Día de entrada en vigor (`YYYY-MM-DD`, hora de España), ≥ hoy + 30. */
  effectiveDate: z.string().regex(YMD, 'Fecha no válida'),
  /** Cuentas de la vista previa que se dejan con su precio (p. ej. un precio pactado). */
  excludedTenantIds: z.array(z.string().uuid()).max(5000).default([]),
  /** Nota para el registro (no se envía al tenant). */
  note: z.string().trim().max(500).optional(),
});
export type SchedulePriceChangeInput = z.infer<typeof SchedulePriceChangeSchema>;

/** Una cuenta a la que se le aplicaría el precio nuevo. */
export interface PriceChangeTargetPreviewDto {
  tenantId: string;
  tenantName: string;
  tenantSlug: string;
  /** Fila del extra (cambio de un extra). */
  tenantAddonId: string | null;
  quantity: number;
  /** Precio que paga hoy (el congelado). */
  currentMonthly: number;
  currentYearly: number | null;
  newMonthly: number;
  newYearly: number | null;
  cycle: 'monthly' | 'yearly';
  billingMode: string;
  /** La cuota (o el extra) se cobra por Stripe: también se cambia allí. */
  viaStripe: boolean;
  /** Cuenta exenta: cambia el precio guardado pero no paga ni se le avisa. */
  exempt: boolean;
  /** Lo que aporta al mes sin IVA antes y después (sin cupones). */
  monthlyNetBefore: number;
  monthlyNetAfter: number;
}

export interface PriceChangePreviewDto {
  kind: PriceChangeKind;
  itemId: string;
  itemName: string;
  /** El precio del catálogo que se llevará a los actuales. */
  newPriceMonthly: number;
  newPriceYearly: number | null;
  pricesIncludeVat: boolean;
  /** Primer día posible (hoy + 30, hora de España). */
  earliestDate: string;
  targets: PriceChangeTargetPreviewDto[];
  /** Cuentas que ya pagan el precio del catálogo (no cambian). */
  alreadyAtPrice: number;
  stripeCount: number;
  exemptCount: number;
  /** Suma al mes sin IVA de los afectados, antes y después (sin cupones). */
  mrrBefore: number;
  mrrAfter: number;
  /** Cambio ya programado para este plan o extra (solo puede haber uno). */
  scheduled: PriceChangeDto | null;
}

export interface PriceChangeDto {
  id: string;
  kind: PriceChangeKind;
  itemId: string;
  itemName: string;
  newPriceMonthly: number;
  newPriceYearly: number | null;
  effectiveDate: string;
  status: 'scheduled' | 'applied' | 'cancelled';
  targetsCount: number;
  notices: { sent: number; noRecipients: number; failed: number; pending: number };
  result: { applied: number; skipped: number; stripeFailed: number };
  note: string | null;
  createdAt: string;
  notifiedAt: string | null;
  appliedAt: string | null;
  cancelledAt: string | null;
}

export interface PriceChangeTargetDto {
  id: string;
  tenantId: string;
  tenantName: string;
  oldPriceMonthly: number | null;
  oldPriceYearly: number | null;
  billingCycle: string | null;
  billingMode: string | null;
  viaStripe: boolean;
  noticeStatus: string;
  notifiedAt: string | null;
  status: string;
  skipReason: string | null;
  appliedAt: string | null;
  stripeStatus: string | null;
  stripeError: string | null;
}

export interface PriceChangeDetailDto extends PriceChangeDto {
  targets: PriceChangeTargetDto[];
}

/** Por qué no se aplicó a una cuenta (para la pantalla). */
export const PRICE_CHANGE_SKIP_LABELS: Record<string, string> = {
  plan_changed: 'Ya no está en este plan',
  addon_gone: 'Ya no tiene este extra',
  tenant_gone: 'Cuenta dada de baja o borrada',
};

/** Estado del aviso a una cuenta (para la pantalla). */
export const PRICE_CHANGE_NOTICE_LABELS: Record<string, string> = {
  pending: 'Por enviar',
  sent: 'Avisado',
  no_recipients: 'Sin a quién avisar',
  failed: 'No se pudo enviar',
  not_needed: 'Exenta (sin aviso)',
};

// ---------------------------------------------------------------------------
// Impacto de editar un plan (antes de guardar)
// ---------------------------------------------------------------------------

export const PlanImpactRequestSchema = z.object({
  tenantFeatures: z.array(z.enum(TenantFeatures)).optional(),
  maxUnits: z.number().int().nonnegative().nullable().optional(),
  maxFacilities: z.number().int().nonnegative().nullable().optional(),
  maxUsers: z.number().int().nonnegative().nullable().optional(),
});
export type PlanImpactRequestInput = z.infer<typeof PlanImpactRequestSchema>;

export interface PlanImpactTenantDto {
  id: string;
  name: string;
}

export interface PlanImpactDto {
  /** Cuentas en el plan (vivas). */
  tenants: number;
  /** Funciones que se quitan y las usan cuentas del plan (sin tenerlas aparte). */
  removedFeatures: {
    feature: TenantFeature;
    label: string;
    tenants: PlanImpactTenantDto[];
  }[];
  /** Funciones que se quitan y nadie usa (para decirlo). */
  removedUnused: { feature: TenantFeature; label: string }[];
  /** Extras que pasan a ir incluidos: se darán de baja a quien los paga. */
  addonsIncluded: {
    addonId: string;
    name: string;
    feature: TenantFeature | null;
    tenants: PlanImpactTenantDto[];
  }[];
  /** Límites que bajan y cuentas que quedarían por encima. */
  overLimits: {
    resource: 'units' | 'facilities' | 'users';
    label: string;
    limit: number;
    tenants: (PlanImpactTenantDto & { used: number; limit: number })[];
  }[];
}

/** Funciones que se quitan y se añaden al cambiar la lista de un plan. */
export function planFeatureDiff(
  before: readonly TenantFeature[],
  after: readonly TenantFeature[],
): { removed: TenantFeature[]; added: TenantFeature[] } {
  const a = new Set(after);
  const b = new Set(before);
  return {
    removed: before.filter((f) => !a.has(f)),
    added: after.filter((f) => !b.has(f)),
  };
}

// ---------------------------------------------------------------------------
// Cambio de plan en autoservicio sin Stripe (mejora 4)
// ---------------------------------------------------------------------------

export const SelfPlanChangePreviewSchema = z.object({
  planId: z.string().uuid(),
  billingCycle: z.enum(['monthly', 'yearly']).optional(),
});
export type SelfPlanChangePreviewInput = z.infer<typeof SelfPlanChangePreviewSchema>;

export interface SelfPlanChangeLineDto {
  label: string;
  amount: number;
}

export interface SelfPlanChangeChargeDto {
  planName: string;
  cycle: 'monthly' | 'yearly';
  lines: SelfPlanChangeLineDto[];
  /** Lo que se cobra por cuota (con el cupón; con IVA si los precios son «+IVA»). */
  total: number;
}

/**
 * Vista previa del cambio de plan del propio tenant. Sin Stripe el cambio es
 * inmediato (funciones y límites del plan nuevo desde ya) y el precio nuevo vale
 * desde la siguiente cuota: lo ya pagado no se recalcula ni se prorratea (la
 * deuda es una sola por suscripción; con cuotas pendientes hay que pagarlas
 * antes). En prueba cambia el plan de la prueba.
 */
export interface SelfPlanChangePreviewDto {
  planId: string;
  planName: string;
  /** Ciclo con el que quedaría (mensual si el plan no admite anual). */
  cycle: 'monthly' | 'yearly';
  /** Pidió anual y el plan (o su forma de pago) no lo admite. */
  cycleAdjusted: boolean;
  /** Cómo se cobraría: por Stripe (prorrateo de Stripe) o por la cuota única de la plataforma. */
  via: 'stripe' | 'manual' | 'sepa' | 'redsys';
  inTrial: boolean;
  /** Sin pagar todavía (solo lectura): el plan nuevo es el que pagará. */
  readOnly: boolean;
  /** Se puede cambiar; si no, `blocked` dice por qué. */
  allowed: boolean;
  blocked: { code: string; message: string } | null;
  current: SelfPlanChangeChargeDto;
  next: SelfPlanChangeChargeDto;
  /** Desde cuándo se cobra el precio nuevo (null en prueba, solo lectura o Stripe). */
  effectiveFrom: string | null;
  pricesIncludeVat: boolean;
  /** Funciones que gana y que pierde (nombres). */
  featuresGained: string[];
  featuresLost: string[];
  /** Extras que se darían de baja (el plan nuevo los incluye o no los admite). */
  removedAddons: string[];
  /** El cupón asignado deja de descontar con el plan nuevo. */
  couponLost: string | null;
  /**
   * Cuándo se aplica (decisión M6): `now` = ya (subir de plan, cambiar solo el
   * ciclo, en prueba o sin pagar); `scheduled` = al final del periodo pagado
   * (bajar de plan): hasta `appliesAt` conserva su plan y sus funciones.
   */
  timing: 'now' | 'scheduled';
  /** Día en que se aplica (YYYY-MM-DD) si es programado; null si es ya. */
  appliesAt: string | null;
}

/** Bajada de plan programada al final del periodo pagado (decisión M6). */
export interface ScheduledPlanChangeDto {
  planId: string;
  planName: string;
  cycle: 'monthly' | 'yearly';
  /** Cuándo se aplica (ISO). */
  appliesAt: string;
  requestedAt: string | null;
}

/**
 * Una bajada de plan: el plan nuevo es más barato al mes que el que paga, o
 * cuesta lo mismo y quita funciones. Subir (o quedarse igual sin perder nada)
 * se aplica ya; bajar, al final del periodo pagado (decisión M6).
 */
export function isPlanDowngrade(args: {
  currentMonthly: number;
  nextMonthly: number;
  featuresLost: number;
}): boolean {
  const cur = Math.round(args.currentMonthly * 100);
  const next = Math.round(args.nextMonthly * 100);
  return next < cur || (next === cur && args.featuresLost > 0);
}
